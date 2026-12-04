import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parse, stringify } from 'yaml';
import type { BridgeConfig, DshAgentMode } from './config.js';

export type ApprovalAction =
  | 'dataset-version'
  | 'start-training'
  | 'retry-training'
  | 'budget-increase';

export interface PendingProposal {
  id: string;
  workspaceId: string;
  runId: string;
  tool: string;
  action: ApprovalAction;
  proposed: Record<string, unknown>;
  configHash: string;
  createdAt: string;
  source: 'dsh_tool_call' | 'manual_form';
}

export interface DshStreamEvent {
  type: 'DSH_STREAM';
  workspaceId: string;
  runId?: string;
  kind: 'turn_start' | 'text_delta' | 'tool_call' | 'tool_result' | 'turn_end' | 'error';
  sessionId?: string;
  delta?: string;
  tool?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  text?: string;
  error?: string;
  timestamp: string;
}

export interface DshTurnResult {
  sessionId: string;
  text: string;
}

export type HashConfigFn = (value: unknown) => string;

const DISABLED_HOST_TOOLS = [
  'tool-plugin-manager',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-working-directory',
  'tool-jobs',
  'tool-web',
  'tool-workflow',
];

const MODEL_PATCH_IDS = new Set([
  'agent-default-model',
  'llm-pi-ai',
  'llm-deepseek',
  'llm-deepseek-account',
]);

export class DshBridge {
  private readonly patchPath: string;
  private readonly modelPatchPath: string;
  private readonly sessionsDir: string;
  private readonly command: string;
  private readonly prefixArgs: string[];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly active = new Map<string, ChildProcess>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(event: DshStreamEvent) => void>();
  private readonly lastProposals = new Map<string, PendingProposal>();
  private readonly callIdToTool = new Map<string, string>();
  private verified = false;
  private verifyError: string | null = null;

  constructor(
    private readonly config: BridgeConfig,
    private readonly hashConfig: HashConfigFn,
  ) {
    this.patchPath = path.join(config.runtimeHome, 'dashboard.yml');
    this.modelPatchPath = path.join(config.runtimeHome, 'model.yml');
    this.sessionsDir = path.join(config.runtimeHome, 'sessions');

    const useDesktopHost = process.platform === 'win32' && !config.dshExecutable;
    const installDir = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness');
    this.command = config.dshExecutable
      ?? (useDesktopHost ? path.join(installDir, 'DeepSeek Harness.exe') : 'dsh');
    this.prefixArgs = useDesktopHost
      ? [
          '--expose-internals',
          path.join(
            installDir,
            'resources',
            'app.asar',
            'dsh',
            'node_modules',
            '@deepseek-ai',
            'dsh-desktop-host',
            'lib',
            'cli.js',
          ),
        ]
      : [];

    this.baseEnv = {
      ...process.env,
      DSH_HOME: config.runtimeHome,
      MLOPS_WORKSPACE_ROOT: config.workspaceRoot,
      ...(config.pythonExecutable ? { PYTHON_EXECUTABLE: config.pythonExecutable } : {}),
      ...(useDesktopHost ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    };
  }

  subscribe(listener: (event: DshStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: Omit<DshStreamEvent, 'type' | 'timestamp'>): void {
    const full: DshStreamEvent = {
      type: 'DSH_STREAM',
      timestamp: new Date().toISOString(),
      ...event,
    };
    for (const listener of this.listeners) {
      listener(full);
    }
  }

  async initialize(): Promise<void> {
    const pluginEntry = path.join(this.config.pluginDir, 'dist', 'src', 'index.js');
    await access(pluginEntry);
    await mkdir(this.config.runtimeHome, { recursive: true });
    await mkdir(this.sessionsDir, { recursive: true });

    const patchEntries = await this.buildDashboardPatch(pluginEntry);
    await writeFile(this.patchPath, stringify(patchEntries), 'utf8');
    await this.syncDesktopModelPatch();

    try {
      await this.probeCli();
      this.verified = true;
      this.verifyError = null;
    } catch (error) {
      this.verified = false;
      this.verifyError = error instanceof Error ? error.message : String(error);
    }
  }

  private async buildDashboardPatch(pluginEntry: string): Promise<unknown[]> {
    const pluginUrl = pathToFileURL(pluginEntry).href;
    const disabledRows = DISABLED_HOST_TOOLS.map((id) => ({ id, disabled: true }));

    if (this.config.dshAgentMode === 'single') {
      const personaText = await this.buildSingleModePersona();
      return [
        ...disabledRows,
        { id: 'tool-subagent', disabled: true },
        {
          id: 'system-prompt',
          config: { personaPrefix: personaText },
        },
        {
          insert: [
            {
              id: 'mlops',
              name: pluginUrl,
              config: {
                workspaceRoot: this.config.workspaceRoot,
                pluginRoot: this.config.pluginDir,
                runtimeAgentRole: 'all',
                lockAgentRole: false,
                ...(this.config.pythonExecutable
                  ? { pythonExecutable: this.config.pythonExecutable }
                  : {}),
              },
            },
          ],
        },
      ];
    }

    const roles = ['data-agent', 'trainer-agent', 'evaluator-agent'] as const;
    const rolePresets = await Promise.all(
      roles.map(async (role) => ({
        id: role,
        name: '@deepseek-ai/dsh-agent-preset',
        config: {
          id: role,
          plugins: [
            {
              id: 'persona',
              name: '@deepseek-ai/dsh-persona',
              config: {
                prefix: await readFile(
                  path.join(this.config.pluginDir, 'agents', role, 'AGENT.md'),
                  'utf8',
                ),
              },
            },
            {
              id: 'mlops',
              name: pluginUrl,
              config: {
                workspaceRoot: this.config.workspaceRoot,
                pluginRoot: this.config.pluginDir,
                runtimeAgentRole: role,
                lockAgentRole: true,
                ...(this.config.pythonExecutable
                  ? { pythonExecutable: this.config.pythonExecutable }
                  : {}),
              },
            },
          ],
        },
      })),
    );

    const leadPersona = [
      'You are the MLOps Harness Lead Coordinator.',
      'Delegate data tasks to `data-agent`, training tasks to `trainer-agent`, and evaluation tasks to `evaluator-agent` via `subagent`.',
      'Never invent pipeline results or bypass approval gates.',
      'When an approval-gated tool (`generate_version`, `start_training`) is blocked with APPROVAL_REQUIRED, stop and explain the exact proposed JSON payload clearly to the user so they can approve it in the Command Center UI.',
    ].join('\n');

    return [
      ...disabledRows,
      {
        id: 'system-prompt',
        config: { personaPrefix: leadPersona },
      },
      {
        id: 'tool-subagent',
        config: {
          provider: 'spawn',
          toolName: 'subagent',
          allowedAgentPresets: [...roles],
        },
      },
      {
        insert: [...rolePresets],
      },
    ];
  }

  private async buildSingleModePersona(): Promise<string> {
    const agentsMd = await readFile(
      path.join(this.config.pluginDir, 'AGENTS.md'),
      'utf8',
    ).catch(() => '');
    return [
      agentsMd,
      '',
      '## Command Center Thin-Bridge Contract',
      '- Use only the registered `mlops-pipeline` tools for all workspace, data, training, and evaluation operations.',
      '- When processing multiple images, always prefer batch mode (`drive_download` with `fileIds[]`/`destinations[]`, `process_images` and `vision_triage` with `sourceDir`/`imagePaths[]`).',
      '- Never fabricate `approvalId`. If `generate_version` or `start_training` is blocked by `APPROVAL_REQUIRED`, stop, summarize the exact proposed JSON parameters, and wait for the user to click Duyệt in the UI.',
      '- Answer concisely in Vietnamese unless the user uses another language.',
    ].join('\n');
  }

  private async syncDesktopModelPatch(): Promise<void> {
    const desktopPatchPath = path.join(this.config.desktopProfileDir, 'cordis.patch.yml');
    const raw = await readFile(desktopPatchPath, 'utf8').catch(() => '');
    const rows = raw ? (parse(raw) as Array<{ id?: string; name?: string; config?: unknown }>) : [];
    const modelRows = Array.isArray(rows)
      ? rows
          .filter((row) => row.id && MODEL_PATCH_IDS.has(row.id))
          .map((row) => ({
            id: row.id,
            ...(row.name ? { name: row.name } : {}),
            config: row.config,
          }))
      : [];

    const hasCreds = await access(this.config.desktopCredentialsPath)
      .then(() => true)
      .catch(() => false);

    const entries: unknown[] = [
      ...modelRows,
      ...(hasCreds
        ? [
            {
              id: 'credentials',
              disabled: false,
              config: { path: this.config.desktopCredentialsPath },
            },
          ]
        : []),
    ];

    await writeFile(this.modelPatchPath, stringify(entries), 'utf8');
  }

  private async probeCli(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        this.command,
        [...this.prefixArgs, 'headless', '--patch', this.patchPath, '--help'],
        {
          cwd: this.config.runtimeHome,
          env: this.baseEnv,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
          timeout: 25_000,
        },
      );
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `DSH headless probe exited with code ${code}`));
      });
    });
  }

  status(): {
    mode: DshAgentMode;
    verified: boolean;
    verifyError: string | null;
    command: string;
    patchPath: string;
    pluginDir: string;
    workspaceRoot: string;
  } {
    return {
      mode: this.config.dshAgentMode,
      verified: this.verified,
      verifyError: this.verifyError,
      command: this.command,
      patchPath: this.patchPath,
      pluginDir: this.config.pluginDir,
      workspaceRoot: this.config.workspaceRoot,
    };
  }

  isBusy(workspaceId: string): boolean {
    return this.active.has(workspaceId) || this.queues.has(workspaceId);
  }

  async getSessionId(workspaceId: string): Promise<string | null> {
    const file = this.sessionFile(workspaceId);
    const val = await readFile(file, 'utf8').catch(() => '');
    return val.trim() || null;
  }

  getLatestProposal(workspaceId: string): PendingProposal | undefined {
    return this.lastProposals.get(workspaceId);
  }

  clearProposal(workspaceId: string): void {
    this.lastProposals.delete(workspaceId);
  }

  private sessionFile(workspaceId: string): string {
    return path.join(this.sessionsDir, `${createHash("sha256").update(this.config.workspaceRoot + "\0" + workspaceId).digest("hex")}.session`);
  }

  async run(
    workspaceId: string,
    workspacePath: string,
    prompt: string,
    options?: { runId?: string },
  ): Promise<DshTurnResult> {
    const prev = this.queues.get(workspaceId);
    const turn = (async () => {
      if (prev) await prev.catch(() => {});
      return this.executeTurn(workspaceId, workspacePath, prompt, options?.runId);
    })();
    this.queues.set(workspaceId, turn);
    try {
      return await turn;
    } finally {
      if (this.queues.get(workspaceId) === turn) {
        this.queues.delete(workspaceId);
      }
    }
  }

  abortActiveTurn(workspaceId: string): boolean {
    const child = this.active.get(workspaceId);
    if (!child) return false;
    child.kill();
    return true;
  }

  close(): void {
    for (const child of this.active.values()) {
      child.kill();
    }
    this.active.clear();
  }

  private async executeTurn(
    workspaceId: string,
    workspacePath: string,
    prompt: string,
    runId?: string,
  ): Promise<DshTurnResult> {
    await this.syncDesktopModelPatch();
    const previousSessionId = (await this.getSessionId(workspaceId)) ?? '';
    const args = [
      ...this.prefixArgs,
      'headless',
      '--patch',
      this.patchPath,
      '--patch',
      this.modelPatchPath,
      '--json',
      ...(previousSessionId ? ['--session-id', previousSessionId] : []),
      '-',
    ];

    const child = spawn(this.command, args, {
      cwd: workspacePath,
      env: this.baseEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.active.set(workspaceId, child);
    this.emit({
      workspaceId,
      ...(runId ? { runId } : {}),
      kind: 'turn_start',
      ...(previousSessionId ? { sessionId: previousSessionId } : {}),
    });

    let sessionId = previousSessionId;
    let finalText = '';
    let finalReasonError: string | undefined;
    let stderrTail = '';

    try {
      const rl = createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const evType = typeof parsed.type === 'string' ? parsed.type : '';
        if (evType === 'session' && typeof parsed.sessionId === 'string') {
          sessionId = parsed.sessionId;
          return;
        }
        if (evType === 'final') {
          finalText = typeof parsed.text === 'string' ? parsed.text : '';
          const reason = parsed.reason as { kind?: string; error?: { message?: string } } | undefined;
          if (reason?.kind === 'error') {
            finalReasonError = reason.error?.message ?? 'DSH turn failed';
          }
          return;
        }
        this.handleParsedDshLine(workspaceId, runId, parsed);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4_000);
      });

      const exitPromise = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });

      child.stdin.on('error', () => {});
      const wsConfigHint = await this.readWorkspaceConfigHint(workspacePath);
      const framedPrompt = [
        `Workspace: ${workspaceId}.`,
        ...(runId ? [`Active runId: ${runId}.`] : []),
        ...(wsConfigHint ? [wsConfigHint] : []),
        prompt,
      ].join('\n');
      child.stdin.end(framedPrompt);

      const exitCode = await exitPromise;
      if (sessionId && sessionId !== previousSessionId) {
        await writeFile(this.sessionFile(workspaceId), sessionId, 'utf8');
      }

      if (exitCode !== 0 || finalReasonError) {
        const msg = finalReasonError || stderrTail.trim() || `DSH exited with code ${exitCode}`;
        this.emit({
          workspaceId,
          ...(runId ? { runId } : {}),
          kind: 'error',
          error: msg,
        });
        throw new Error(msg);
      }

      this.emit({
        workspaceId,
        ...(runId ? { runId } : {}),
        kind: 'turn_end',
        sessionId,
        text: finalText,
      });

      return { sessionId, text: finalText };
    } finally {
      this.active.delete(workspaceId);
    }
  }

  private async readWorkspaceConfigHint(workspacePath: string): Promise<string | null> {
    const raw = await readFile(path.join(workspacePath, 'config.yaml'), 'utf8').catch(() => '');
    if (!raw) return null;
    try {
      const cfg = parse(raw) as Record<string, unknown>;
      const drive = (cfg.drive ?? {}) as { folderId?: string };
      const roboflow = (cfg.roboflow ?? {}) as { workspaceId?: string; projectId?: string };
      const classes = Array.isArray(cfg.classes) ? cfg.classes.join(', ') : '';
      const parts = [
        `mode=${String(cfg.mode ?? 'local')}`,
        ...(classes ? [`classes=[${classes}]`] : []),
        ...(drive.folderId ? [`drive.folderId=${drive.folderId}`] : []),
        ...(roboflow.workspaceId ? [`roboflow.workspaceId=${roboflow.workspaceId}`] : []),
        ...(roboflow.projectId ? [`roboflow.projectId=${roboflow.projectId}`] : []),
      ];
      return `Workspace config: ${parts.join(', ')}.`;
    } catch {
      return null;
    }
  }

  private handleParsedDshLine(
    workspaceId: string,
    runId: string | undefined,
    raw: Record<string, unknown>,
  ): void {
    const inner = (raw.event && typeof raw.event === 'object'
      ? raw.event
      : raw) as Record<string, unknown>;
    const type = typeof inner.type === 'string' ? inner.type : '';

    // Stream text deltas across DSH JSONL event shapes
    const delta =
      typeof inner.delta === 'string'
        ? inner.delta
        : typeof inner.textDelta === 'string'
          ? inner.textDelta
          : (type === 'text' || type === 'assistant') && typeof inner.text === 'string'
            ? inner.text
            : undefined;
    if (delta) {
      this.emit({
        workspaceId,
        ...(runId ? { runId } : {}),
        kind: 'text_delta',
        delta,
      });
    }

    // Capture tool call invocations & approval-gated inputs
    const callId = typeof inner.callId === 'string' ? inner.callId : undefined;
    const rawToolName =
      typeof inner.toolName === 'string'
        ? inner.toolName
        : typeof inner.tool === 'string'
          ? inner.tool
          : typeof inner.name === 'string' && type.includes('tool')
            ? inner.name
            : undefined;

    const toolArgs = (inner.args ?? inner.input ?? inner.arguments) as
      | Record<string, unknown>
      | undefined;

    if (rawToolName && toolArgs && typeof toolArgs === 'object' && !type.includes('result')) {
      if (callId) this.callIdToTool.set(callId, rawToolName);
      this.emit({
        workspaceId,
        ...(runId ? { runId } : {}),
        kind: 'tool_call',
        tool: rawToolName,
        args: toolArgs,
      });
      this.captureProposalIfGated(workspaceId, runId, rawToolName, toolArgs);
    }

    if (type.includes('tool_result') || type.includes('tool.result')) {
      const resolvedTool = rawToolName ?? (callId ? this.callIdToTool.get(callId) : undefined);
      if (callId) this.callIdToTool.delete(callId);
      if (resolvedTool) {
        this.emit({
          workspaceId,
          ...(runId ? { runId } : {}),
          kind: 'tool_result',
          tool: resolvedTool,
          result: inner.result ?? inner.output,
        });
      }
    }
  }

  private captureProposalIfGated(
    workspaceId: string,
    fallbackRunId: string | undefined,
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): void {
    if (toolName !== 'generate_version' && toolName !== 'start_training') return;
    if (typeof rawArgs.approvalId === 'string' && rawArgs.approvalId.length > 0) return;

    const { workspaceId: _ws, runId: argRunId, approvalId: _app, ...proposed } = rawArgs;
    const targetRunId = typeof argRunId === 'string' && argRunId ? argRunId : (fallbackRunId ?? '');
    const action: ApprovalAction =
      toolName === 'generate_version'
        ? 'dataset-version'
        : Number(proposed.attempt) > 0
          ? 'retry-training'
          : 'start-training';

    const configHash = this.hashConfig(proposed);
    this.lastProposals.set(workspaceId, {
      id: `pending_${workspaceId}_${Date.now()}`,
      workspaceId,
      runId: targetRunId,
      tool: toolName,
      action,
      proposed,
      configHash,
      createdAt: new Date().toISOString(),
      source: 'dsh_tool_call',
    });
  }
}
