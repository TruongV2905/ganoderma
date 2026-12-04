import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, readdir, readFile, writeFile, stat, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { loadBridgeConfig } from './config.js';
import { DshBridge, type ApprovalAction, type DshStreamEvent } from './dsh-bridge.js';
import {
  buildWorkspaceSnapshot,
  getKnownManifestKeys,
  listWorkspaceIds,
  loadPluginArtifacts,
  readWorkspaceEnvStatus,
  type LoadedPluginModule,
  type PluginCoreLike,
} from './snapshot-builder.js';
import { SqliteEventTailer, type PluginEventEnvelope } from './sqlite-tailer.js';

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function unwrapTool(raw: unknown): Record<string, any> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, any>;
  if (
    obj.terminal &&
    typeof obj.terminal === 'object' &&
    obj.terminal.data &&
    typeof obj.terminal.data === 'object'
  ) {
    return obj.terminal.data;
  }
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) return obj.data;
  if (obj.summary && typeof obj.summary === 'object' && !Array.isArray(obj.summary)) return obj.summary;
  return obj;
}

function setCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

async function readBodyBuffer(req: IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Request payload exceeds 64MB limit');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readBodyBuffer(req, 16 * 1024 * 1024);
  if (buf.length === 0) return {};
  return JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
}

async function parseUploadedFiles(
  req: IncomingMessage,
): Promise<Array<{ name: string; bytes: Buffer }>> {
  const contentType = req.headers['content-type'] ?? '';
  if (contentType.includes('multipart/form-data')) {
    const raw = await readBodyBuffer(req);
    const request = new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: new Uint8Array(raw),
    });
    const form = await request.formData();
    const out: Array<{ name: string; bytes: Buffer }> = [];
    for (const value of form.values()) {
      if (typeof value === 'object' && value !== null && 'arrayBuffer' in value) {
        const file = value as File;
        out.push({
          name: path.basename(file.name || `upload_${Date.now()}.jpg`),
          bytes: Buffer.from(await file.arrayBuffer()),
        });
      }
    }
    return out;
  }

  const body = await readJsonBody(req);
  const files = Array.isArray(body.files)
    ? (body.files as Array<{ name?: string; contentBase64?: string }>)
    : [];
  return files
    .filter((f) => typeof f.contentBase64 === 'string')
    .map((f, idx) => ({
      name: path.basename(f.name || `upload_${Date.now()}_${idx}.jpg`),
      bytes: Buffer.from(
        f.contentBase64!.replace(/^data:[^;]+;base64,/, ''),
        'base64',
      ),
    }));
}

async function precheckDriveNewFiles(
  pluginMod: LoadedPluginModule,
  core: PluginCoreLike,
  workspaceRoot: string,
  ws: { id: string; root: string; config: Record<string, unknown> },
): Promise<{ totalListed: number; freshFiles: Array<Record<string, unknown>>; duplicates: number }> {
  const drive = (ws.config.drive ?? {}) as { folderId?: string };
  if (!drive.folderId) {
    throw new Error('Workspace config.yaml does not specify drive.folderId');
  }

  const rootEnv = await pluginMod
    .loadEnvFile(path.join(workspaceRoot, '.env'))
    .then(pluginMod.filterNonEmptyEnv)
    .then((env) => pluginMod.resolveEnvPaths(env, workspaceRoot))
    .catch(() => ({} as Record<string, string>));
  const wsEnv = await pluginMod
    .loadEnvFile(path.join(ws.root, '.env'))
    .then(pluginMod.filterNonEmptyEnv)
    .then((env) => pluginMod.resolveEnvPaths(env, ws.root))
    .catch(() => ({} as Record<string, string>));
  const mergedEnv = { ...rootEnv, ...wsEnv };

  const res = await core.runner.run(
    'tools/drive_manager.py',
    {
      schemaVersion: '1.0',
      type: 'TOOL_REQUEST',
      tool: 'drive_list',
      workspaceId: ws.id,
      runId: 'precheck',
      traceId: `precheck_${Date.now()}`,
      timestamp: new Date().toISOString(),
      data: {
        action: 'list',
        workspaceRoot: ws.root,
        workspaceConfig: ws.config,
        folderId: drive.folderId,
      },
    },
    60_000,
    undefined,
    undefined,
    {
      environment: mergedEnv,
      ...(mergedEnv.PYTHON_EXECUTABLE ? { executable: mergedEnv.PYTHON_EXECUTABLE } : {}),
    },
  );

  if (res.terminal.type === 'TOOL_ERROR') {
    const details = res.terminal.data.details as { error?: string } | undefined;
    const detailMsg = details?.error ? ` (${details.error})` : '';
    throw new Error(`${String(res.terminal.data.message ?? 'Drive list pre-check failed')}${detailMsg}`);
  }

  const listed = Array.isArray(res.terminal.data.files)
    ? (res.terminal.data.files as Array<Record<string, unknown>>)
    : [];
  const known = getKnownManifestKeys(workspaceRoot, ws.id);
  const freshFiles = listed.filter((item) => {
    const fileId = String(item.fileId ?? '');
    return fileId && !known.sourceIds.has(fileId);
  });
  return {
    totalListed: listed.length,
    freshFiles,
    duplicates: listed.length - freshFiles.length,
  };
}

async function main() {
  const config = loadBridgeConfig();
  await mkdir(config.workspaceRoot, { recursive: true });
  const pluginMod = await loadPluginArtifacts(config.pluginDir);

  const dshBridge = new DshBridge(config, pluginMod.hashApprovalConfig);
  await dshBridge.initialize();

  const core = await pluginMod.createPluginCore({
    workspaceRoot: config.workspaceRoot,
    pluginRoot: config.pluginDir,
    runtimeAgentRole: 'all',
    lockAgentRole: false,
    ...(config.pythonExecutable ? { pythonExecutable: config.pythonExecutable } : {}),
  });

  const initialIds = await listWorkspaceIds(config.workspaceRoot);
  for (const id of initialIds) {
    try {
      const ws = await core.workspaces.resolve(id, true);
      core.store.upsertWorkspace(ws.id, ws.root, ws.config);
    } catch {
      // Skip invalid workspace folder
    }
  }

  const tailer = new SqliteEventTailer(config.workspaceRoot, 400);
  tailer.start();

  const sseClients = new Set<{ res: ServerResponse; workspaceId?: string }>();
  const broadcastSse = (eventName: string, workspaceId: string | undefined, data: unknown) => {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (client.workspaceId && workspaceId && client.workspaceId !== workspaceId) continue;
      client.res.write(payload);
    }
  };

  tailer.subscribe((event: PluginEventEnvelope) => {
    broadcastSse(event.type, event.workspaceId, event);
    if (event.type === 'APPROVAL_REQUIRED') {
      const proposal = dshBridge.getLatestProposal(event.workspaceId);
      if (proposal) {
        broadcastSse('APPROVAL_PENDING', event.workspaceId, proposal);
      }
    }
  });

  dshBridge.subscribe((streamEvent: DshStreamEvent) => {
    broadcastSse('DSH_STREAM', streamEvent.workspaceId, streamEvent);
  });

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      client.res.write(': heartbeat\n\n');
    }
  }, 15_000);
  heartbeat.unref();

  let drivePollTimer: NodeJS.Timeout | undefined;
  if (config.drivePollEnabled) {
    drivePollTimer = setInterval(async () => {
      const ids = await listWorkspaceIds(config.workspaceRoot);
      for (const id of ids) {
        if (dshBridge.isBusy(id)) continue;
        try {
          const ws = await core.workspaces.resolve(id, true);
          const auto = (ws.config.automation ?? {}) as { enabled?: boolean };
          if (ws.config.mode !== 'cloud' || auto.enabled !== true) continue;
          const check = await precheckDriveNewFiles(pluginMod, core, config.workspaceRoot, ws);
          if (check.freshFiles.length > 0 && !dshBridge.isBusy(id)) {
            const driveFolderId = String(((ws.config.drive ?? {}) as { folderId?: string }).folderId ?? '');
            const previewList = check.freshFiles
              .slice(0, 50)
              .map((f) => `${String(f.fileId)} (${String(f.name ?? 'image')})`)
              .join(', ');
            const prompt = `Phát hiện ${check.freshFiles.length} ảnh mới trên Drive (folderId="${driveFolderId}") trong workspace "${ws.id}": [${previewList}]. Hãy dùng batch mode (drive_download với fileIds[]/destinations[] vào images/incoming/, process_images vào images/processed/, vision_triage) theo AGENTS.md, sau đó tóm tắt kết quả KEPT/BORDERLINE/REJECTED.`;
            void dshBridge.run(ws.id, ws.root, prompt).catch(() => {});
          }
        } catch {
          // Non-fatal background poll error
        }
      }
    }, config.drivePollMs);
    drivePollTimer.unref();
  }

  const server = createServer(async (req, res) => {
    const host = req.headers.host?.split(':')[0];
    const origin = req.headers.origin;
    if (
      !['localhost', '127.0.0.1'].includes(host ?? '') ||
      (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
    ) {
      return sendJson(res, 403, { error: 'Local dashboard access required' });
    }
    if (origin && origin !== `http://${req.headers.host}`) return sendJson(res, 403, {error:'Same-origin dashboard required'});
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://localhost:${config.port}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        return sendJson(res, 200, { service: 'MLOps Backend', frontend: 'http://127.0.0.1:5173', health: '/api/health' });
      }
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          dsh: dshBridge.status(),
          workspaceRoot: config.workspaceRoot,
          pluginDir: config.pluginDir,
        });
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        const workspaceId = url.searchParams.get('workspaceId') ?? undefined;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(
          `event: CONNECTED\ndata: ${JSON.stringify({ workspaceId, workspaceRoot: config.workspaceRoot })}\n\n`,
        );
        const entry = { res, ...(workspaceId ? { workspaceId } : {}) };
        sseClients.add(entry);
        req.on('close', () => sseClients.delete(entry));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/workspaces') {
        const ids = await listWorkspaceIds(config.workspaceRoot);
        const workspaces = [];
        for (const id of ids) {
          try {
            const ws = await core.workspaces.resolve(id, true);
            const agentsMd = await readFile(ws.agentsFile, 'utf8').catch(() => '');
            const envStatus = await readWorkspaceEnvStatus(ws, config.workspaceRoot, pluginMod);
            workspaces.push({
              id: ws.id,
              workspacePath: ws.root,
              config: {
                ...ws.config,
                tokenManagement: pluginMod.resolveTokenManagementConfig(ws.config),
              },
              agentsMd,
              envStatus,
              dshBusy: dshBridge.isBusy(ws.id),
            });
          } catch {
            // Skip invalid workspace directory
          }
        }
        return sendJson(res, 200, {
          workspaceRoot: config.workspaceRoot,
          dsh: dshBridge.status(),
          workspaces,
        });
      }

      if (req.method === 'POST' && pathname === '/api/workspaces') {
        const body = await readJsonBody(req);
        if (typeof body.workspaceId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(body.workspaceId) || !Array.isArray(body.classes) || !body.classes.length || typeof body.domain !== 'string' || !body.domain.trim()) return sendJson(res, 400, {error: 'Workspace ID, domain and classes are required'});
        if (await stat(path.join(config.workspaceRoot, body.workspaceId, 'config.yaml')).then(()=>true).catch(()=>false)) return sendJson(res, 409, {error:'Workspace already exists'});
        const result = await pluginMod.initWorkspace(config.workspaceRoot, {
          workspaceId: body.workspaceId,
          domain: body.domain,
          classes: body.classes,
          mode: body.mode ?? 'local',
          automationEnabled: body.automationEnabled ?? false,
          driveFolderId: body.driveFolderId,
          roboflowWorkspaceId: body.roboflowWorkspaceId,
          roboflowProjectId: body.roboflowProjectId,
          allowCpu: body.allowCpu ?? true,
          maxEpochs: body.maxEpochs ?? 5,
          maxBatch: body.maxBatch ?? 16,
          minMap50: body.minMap50 ?? 0.5,
          minRecallByClass: body.minRecallByClass ?? {},
          pollingIntervalSeconds: body.pollingIntervalSeconds ?? 30,
        });
        if (typeof body.agentsMd === 'string' && body.agentsMd.trim().length > 0) {
          await writeFile(result.workspace.agentsFile, body.agentsMd, 'utf8');
        }
        core.store.upsertWorkspace(
          result.workspace.id,
          result.workspace.root,
          result.workspace.config,
        );
        return sendJson(res, 201, {
          workspace: result.workspace,
          createdDirectories: result.createdDirectories,
        });
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/);
      if (req.method === 'POST' && approvalMatch) {
        const rawApprovalId = decodeURIComponent(approvalMatch[1]!);
        const body = await readJsonBody(req);
        const decision = body.decision === 'deny' ? 'deny' : 'approve';
        const workspaceId = String(body.workspaceId ?? '');
        const runId = String(body.runId ?? '');
        const action = String(body.action ?? '') as ApprovalAction;
        if (!workspaceId || !runId || !action) {
          return sendJson(res, 400, { error: 'workspaceId, runId, and action are required' });
        }

        const ws = await core.workspaces.resolve(workspaceId, true);
        if (decision === 'deny') {
          if (rawApprovalId !== 'pending' && rawApprovalId !== 'new' && !rawApprovalId.startsWith('pending_') && !rawApprovalId.startsWith('sqlite_')) {
            try {
              core.approvals.deny(rawApprovalId);
            } catch {
              // Approval ID not persisted yet; notify DSH turn of user denial
            }
          }
          dshBridge.clearProposal(workspaceId);
          const prompt = `Người dùng đã TỪ CHỐI yêu cầu phê duyệt action=${action} cho runId=${runId}. Hãy ghi nhận quyết định, dừng thao tác nhạy cảm đó và hỏi người dùng hoặc đề xuất phương án khác.`;
          void dshBridge.run(ws.id, ws.root, prompt, { runId }).catch(() => {});
          return sendJson(res, 200, { decision: 'denied', workspaceId, runId, action });
        }

        const cachedProposal = dshBridge.getLatestProposal(workspaceId);
        const proposed = (body.proposed && typeof body.proposed === 'object'
          ? body.proposed
          : cachedProposal?.proposed) as Record<string, unknown> | undefined;
        if (!proposed || Object.keys(proposed).length === 0) {
          return sendJson(res, 400, {
            error: 'proposed config JSON is required to compute configHash for ApprovalGate.grant()',
          });
        }

        const configHash = pluginMod.hashApprovalConfig(proposed);
        const record = core.approvals.grant(
          { workspaceId, runId, action, configHash },
          'web-command-center-user',
          15 * 60_000,
        );
        dshBridge.clearProposal(workspaceId);

        if (action === 'budget-increase' && typeof proposed.extraTokens === 'number') {
          core.tokenManagement.budget.approveBudgetIncrease(
            workspaceId,
            runId,
            `ui_${runId}`,
            String(record.approvalId),
            proposed.extraTokens,
          );
        }

        if (action === 'start-training' || action === 'retry-training') {
          // Execute start_training directly via plugin orchestrator with the granted approvalId (0 LLM wait!)
          try {
            const rawTrain = await core.orchestrator.callTool(
              ws.id,
              runId,
              'trainer-agent',
              'start_training',
              proposed,
              String(record.approvalId),
            );
            const trainResult = unwrapTool(rawTrain);
            return sendJson(res, 200, {
              decision: 'approved',
              record,
              configHash,
              trainResult,
            });
          } catch (trainErr) {
            const errMsg = trainErr instanceof Error ? trainErr.message : String(trainErr);
            return sendJson(res, 500, {
              error: `Training failed: ${errMsg}`,
              decision: 'approved',
              record,
              configHash,
            });
          }
        }

        const prompt = [
          `Người dùng đã PHÊ DUYỆT action="${action}" cho runId="${runId}" với approvalId="${String(record.approvalId)}" (configHash="${configHash}").`,
          `Hãy tiếp tục thực thi ngay bằng đúng payload JSON đã duyệt dưới đây (không sửa bất kỳ trường nào trong input):`,
          '```json',
          JSON.stringify(proposed, null, 2),
          '```',
        ].join('\n');

        void dshBridge.run(ws.id, ws.root, prompt, { runId }).catch(() => {});
        return sendJson(res, 200, { decision: 'approved', record, configHash });
      }

      const wsMatch = pathname.match(/^\/api\/workspaces\/([^/]+)(?:\/(.*))?$/);
      if (wsMatch) {
        const workspaceId = decodeURIComponent(wsMatch[1]!);
        const subRoute = wsMatch[2] ?? '';

        if (req.method === 'GET' && subRoute === 'snapshot') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          const runId = url.searchParams.get('runId') ?? undefined;
          const snapshot = await buildWorkspaceSnapshot(
            config,
            pluginMod,
            core,
            ws,
            dshBridge,
            runId,
          );
          return sendJson(res, 200, snapshot);
        }

        if (req.method === 'GET' && subRoute === 'stats') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          const scopeParam = url.searchParams.get('scope') === 'workspace' ? 'workspace' : 'run';
          const requestedRunId = url.searchParams.get('runId') ?? undefined;
          const runs = core.store.listRuns(ws.id, 20);
          const activeRun =
            (requestedRunId ? runs.find((r) => String(r.runId) === requestedRunId) : undefined) ??
            runs[0];
          const runId = activeRun ? String(activeRun.runId) : '';

          // Strictly read-only computation (never call core.orchestrator.callTool on poll,
          // which would write a TOOL_RESULT event to SQLite every 8 seconds and spam SSE).
          const tm = pluginMod.resolveTokenManagementConfig(ws.config) as Record<string, any>;
          const summary = core.tokenManagement.usage.summarize(
            ws.id,
            scopeParam === 'run' && runId ? runId : undefined,
          ) as Record<string, any>;

          const targetRunIds =
            scopeParam === 'workspace'
              ? runs.map((r) => String(r.runId))
              : runId
                ? [runId]
                : [];

          let visionCacheHits = 0;
          let localGateSkips = 0;
          let deterministicSkips = 0;
          let llmSkippedCount = 0;

          for (const rid of targetRunIds) {
            const evs = core.store.listEvents(ws.id, rid, 0);
            for (const ev of evs) {
              const type = String(ev.type ?? '');
              const d = (ev.data ?? {}) as Record<string, any>;
              if (type === 'VISION_CACHE_HIT') {
                visionCacheHits++;
                llmSkippedCount++;
              } else if (type === 'TRIAGE_RESULT' && d.llmSkipped === true) {
                localGateSkips++;
                llmSkippedCount++;
              } else if (type === 'TOOL_RESULT' && d.tool === 'vision_triage') {
                const skipped = Number(d.llmSkippedCount ?? 0);
                if (skipped > 0 && localGateSkips === 0) {
                  localGateSkips += skipped;
                  llmSkippedCount += skipped;
                }
              } else if (type === 'DETERMINISTIC_ROUTE_SKIP' || d.deterministicSkip === true) {
                deterministicSkips++;
                llmSkippedCount++;
              }
            }
          }

          const totalRequests = Number(summary?.totalRequests ?? 0);
          const totalAttempts = totalRequests + llmSkippedCount;
          const llmAvoidanceRatePct =
            totalAttempts > 0 ? Math.round((llmSkippedCount / totalAttempts) * 10000) / 100 : 0;

          const softLimit = Number(tm?.run?.softLimit ?? 20000);
          const hardLimit = Number(tm?.run?.hardLimit ?? 30000);
          const extraBudgetGrants = runId ? core.store.sumBudgetGrants(ws.id, runId) : 0;
          const activeReservations = runId ? core.store.sumActiveBudgetReservations(ws.id, runId) : 0;
          const effectiveHardLimit = hardLimit + extraBudgetGrants;
          const usedTokens =
            Number(summary?.actualTotalTokens ?? 0) + Number(summary?.estimatedTotalTokens ?? 0);
          const utilizationPct =
            effectiveHardLimit > 0 ? Math.round((usedTokens / effectiveHardLimit) * 10000) / 100 : 0;
          const status =
            usedTokens >= effectiveHardLimit
              ? 'EXCEEDED'
              : usedTokens >= softLimit
                ? 'WARNING'
                : 'OK';

          return sendJson(res, 200, {
            scope: scopeParam,
            runCount: runs.length,
            runs: runs.slice(0, 20),
            tokenUsage: {
              totalRequests,
              actualRequests: Number(summary?.actualRequests ?? 0),
              estimatedRequests: Number(summary?.estimatedRequests ?? 0),
              coveragePct: Number(summary?.coveragePct ?? 0),
              actualInputTokens: Number(summary?.actualInputTokens ?? 0),
              actualOutputTokens: Number(summary?.actualOutputTokens ?? 0),
              actualCachedInputTokens: Number(summary?.actualCachedInputTokens ?? 0),
              actualReasoningTokens: Number(summary?.actualReasoningTokens ?? 0),
              actualTotalTokens: Number(summary?.actualTotalTokens ?? 0),
              estimatedTotalTokens: Number(summary?.estimatedTotalTokens ?? 0),
              byAgent: summary?.byAgent ?? {},
              byProvider: summary?.byProvider ?? {},
              byModel: summary?.byModel ?? {},
            },
            budget: {
              mode: String(tm?.mode ?? 'observe'),
              softLimit,
              hardLimit,
              extraBudgetGrants,
              effectiveHardLimit,
              activeReservations,
              usedTokens,
              remainingTokens: Math.max(0, effectiveHardLimit - usedTokens),
              utilizationPct,
              status,
            },
            optimization: {
              llmSkippedCount,
              visionCacheHits,
              localGateSkips,
              deterministicSkips,
              cachedInputTokens: Number(summary?.actualCachedInputTokens ?? 0),
              llmAvoidanceRatePct,
            },
          });
        }

        if (req.method === 'GET' && subRoute === 'image') {
          const rel = url.searchParams.get('path') ?? '';
          const guarded = await core.workspaces.guard(workspaceId, rel, 'read');
          const ext = path.extname(guarded.absolutePath).toLowerCase();
          if (!MIME_BY_EXT[ext]) return sendJson(res, 400, {error:'Image files only'});
          const bytes = await readFile(guarded.absolutePath);
          res.writeHead(200, { 'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream' });
          res.end(bytes);
          return;
        }

        if (req.method === 'GET' && subRoute === 'artifact') {
          const rel = url.searchParams.get('path') ?? '';
          const guarded = await core.workspaces.guard(workspaceId, rel, 'read');
          const ext = path.extname(guarded.absolutePath).toLowerCase();
          if (ext !== '.json' && ext !== '.md') {
            return sendJson(res, 400, { error: 'Only .json and .md report artifacts are supported' });
          }
          const bytes = await readFile(guarded.absolutePath);
          const mime = ext === '.json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8';
          const filename = path.basename(guarded.absolutePath);
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Disposition': `attachment; filename="${filename}"`,
          });
          res.end(bytes);
          return;
        }

        if (req.method === 'PATCH' && subRoute === 'config') {
          const body = await readJsonBody(req);
          const ws = await core.workspaces.resolve(workspaceId, true);
          const configPath = path.join(ws.root, 'config.yaml');
          const parsed = parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;

          if (body.mode === 'cloud' || body.mode === 'local') parsed.mode = body.mode;
          if (Array.isArray(body.classes)) {
            const cleanClasses = body.classes
              .map((item) => (typeof item === 'string' ? item.trim() : ''))
              .filter(Boolean);
            if (cleanClasses.length > 0) parsed.classes = cleanClasses;
          }
          if (typeof body.minSamplesPerClass === 'number' && Number.isFinite(body.minSamplesPerClass) && body.minSamplesPerClass >= 0) {
            parsed.minSamplesPerClass = Math.floor(body.minSamplesPerClass);
          }
          if (typeof body.negativeImagesAllowed === 'boolean') {
            parsed.negativeImagesAllowed = body.negativeImagesAllowed;
          }
          if (body.training && typeof body.training === 'object') {
            const trInput = body.training as Record<string, unknown>;
            const tr = { ...((parsed.training as Record<string, unknown>) ?? {}) };
            if (typeof trInput.allowCpu === 'boolean') tr.allowCpu = trInput.allowCpu;
            if (typeof trInput.maxEpochs === 'number' && Number.isFinite(trInput.maxEpochs) && trInput.maxEpochs >= 1) {
              tr.maxEpochs = Math.floor(trInput.maxEpochs);
            }
            if (typeof trInput.maxBatch === 'number' && Number.isFinite(trInput.maxBatch) && trInput.maxBatch >= 1) {
              tr.maxBatch = Math.floor(trInput.maxBatch);
            }
            if (typeof trInput.maxImageSize === 'number' && Number.isFinite(trInput.maxImageSize) && trInput.maxImageSize >= 64) {
              tr.maxImageSize = Math.floor(trInput.maxImageSize);
            }
            parsed.training = tr;
          }
          if (typeof body.automationEnabled === 'boolean') {
            parsed.automation = {
              ...((parsed.automation as Record<string, unknown>) ?? {}),
              enabled: body.automationEnabled,
            };
          }
          if (typeof body.driveFolderId === 'string') {
            parsed.drive = body.driveFolderId.trim()
              ? { folderId: body.driveFolderId.trim() }
              : undefined;
          }
          if (
            typeof body.roboflowWorkspaceId === 'string' ||
            typeof body.roboflowProjectId === 'string'
          ) {
            const rf = { ...((parsed.roboflow as Record<string, unknown>) ?? {}) };
            if (typeof body.roboflowWorkspaceId === 'string') {
              rf.workspaceId = body.roboflowWorkspaceId.trim();
            }
            if (typeof body.roboflowProjectId === 'string') {
              rf.projectId = body.roboflowProjectId.trim();
            }
            parsed.roboflow = rf;
          }
          if (body.tokenManagement && typeof body.tokenManagement === 'object') {
            const incomingTm = body.tokenManagement as Record<string, unknown>;
            const existingTm = ((parsed.token_management ?? parsed.tokenManagement) as Record<string, unknown>) ?? {};
            const mergedTm: Record<string, unknown> = {
              ...existingTm,
              ...incomingTm,
            };
            if (incomingTm.vision && typeof incomingTm.vision === 'object') {
              mergedTm.vision = {
                ...((existingTm.vision as Record<string, unknown>) ?? {}),
                ...(incomingTm.vision as Record<string, unknown>),
              };
            }
            delete parsed.tokenManagement;
            parsed.token_management = mergedTm;
          }

          await writeFile(configPath, stringify(parsed), 'utf8');
          if (typeof body.agentsMd === 'string') {
            await writeFile(ws.agentsFile, body.agentsMd, 'utf8');
          }
          const updated = await core.workspaces.resolve(workspaceId, true);
          core.store.upsertWorkspace(updated.id, updated.root, updated.config);
          return sendJson(res, 200, { config: updated.config });
        }

        if (req.method === 'POST' && subRoute === 'upload') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          const files = await parseUploadedFiles(req);
          if (files.length === 0) {
            return sendJson(res, 400, { error: 'No image files provided' });
          }

          const uploadDirRel = 'images/incoming/upload';
          const uploadDirAbs = path.join(ws.root, uploadDirRel);
          await mkdir(uploadDirAbs, { recursive: true });

          const known = getKnownManifestKeys(config.workspaceRoot, ws.id);
          const savedPaths: string[] = [];
          const skippedDuplicates: string[] = [];

          for (const file of files) {
            const sha = createHash('sha256').update(file.bytes).digest('hex');
            if (known.sha256s.has(sha)) {
              skippedDuplicates.push(file.name);
              continue;
            }
            const safeName = `${Date.now()}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
            const relPath = `${uploadDirRel}/${safeName}`;
            const guarded = await core.workspaces.guard(ws.id, relPath, 'write');
            await writeFile(guarded.absolutePath, file.bytes);
            savedPaths.push(relPath);
          }

          if (savedPaths.length === 0) {
            return sendJson(res, 200, {
              uploaded: 0,
              skippedDuplicates,
              dispatchedToDsh: false,
            });
          }

          const prompt = `Người dùng vừa tải lên ${savedPaths.length} ảnh mới tại ${uploadDirRel}/ (${savedPaths.join(', ')}). Hãy tạo run nếu chưa có run đang mở, dùng scan_images, process_images (batch) và vision_triage (batch) theo AGENTS.md, rồi tóm tắt kết quả KEPT/BORDERLINE/REJECTED.`;
          void dshBridge.run(ws.id, ws.root, prompt).catch(() => {});

          return sendJson(res, 202, {
            uploaded: savedPaths.length,
            savedPaths,
            skippedDuplicates,
            dispatchedToDsh: true,
          });
        }

        if (req.method === 'POST' && subRoute === 'upload-model') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          const contentType = req.headers['content-type'] ?? '';
          if (!contentType.includes('multipart/form-data')) {
            return sendJson(res, 400, { error: 'multipart/form-data required for model upload' });
          }
          const raw = await readBodyBuffer(req, 512 * 1024 * 1024);
          const request = new Request('http://localhost/upload-model', {
            method: 'POST',
            headers: { 'content-type': contentType },
            body: new Uint8Array(raw),
          });
          const form = await request.formData();
          let uploadedFile: File | null = null;
          for (const value of form.values()) {
            if (typeof value === 'object' && value !== null && 'arrayBuffer' in value) {
              uploadedFile = value as File;
              break;
            }
          }
          if (!uploadedFile) {
            return sendJson(res, 400, { error: 'No .pt model file provided' });
          }
          const origName = path.basename(uploadedFile.name || 'model.pt');
          if (!origName.toLowerCase().endsWith('.pt')) {
            return sendJson(res, 400, { error: 'Only .pt model files are supported' });
          }
          const safeName = origName.replace(/[^a-zA-Z0-9._-]/g, '_');
          const relPath = `models/uploaded/${safeName}`;
          const guarded = await core.workspaces.guard(ws.id, relPath, 'write');
          await mkdir(path.dirname(guarded.absolutePath), { recursive: true });
          const bytes = Buffer.from(await uploadedFile.arrayBuffer());
          await writeFile(guarded.absolutePath, bytes);
          return sendJson(res, 201, {
            uploaded: true,
            filename: safeName,
            relativePath: relPath,
            sizeBytes: bytes.length,
          });
        }

        if (req.method === 'POST' && subRoute === 'bootstrap') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          const body = await readJsonBody(req);
          if (body.confirm !== true) return sendJson(res, 400, {error:'Explicit consent required'});
          if (dshBridge.isBusy(ws.id)) return sendJson(res, 409, {error:'DSH is busy'});
          const profile = body.profile === 'core' ? 'core' : 'full';
          const result = await dshBridge.run(ws.id, ws.root, `Call mlops_onboarding_status, then bootstrap_python_env with confirm:true and profile:${profile}. User explicitly approved dependency installation. Reuse existing environment. Report actual tool result; do not train.`);
          return sendJson(res, 200, {status:'CHECK_TOOL_RESULT', ...result});
        }
        if (req.method === 'POST' && subRoute === 'sync-drive') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          if (dshBridge.isBusy(ws.id)) return sendJson(res, 409, { error: 'DSH is busy' });

          // Ensure an active run exists
          const existingRuns = core.store.listRuns(ws.id, 10);
          const activeRun = existingRuns[0] ?? core.orchestrator.createRun(ws.id);
          const runId = String(activeRun.runId);

          // 1. Precheck Google Drive & download new files directly via data-agent (0 LLM wait!)
          const check = await precheckDriveNewFiles(pluginMod, core, config.workspaceRoot, ws);
          const files = check.freshFiles.filter(
            (f) =>
              String(f.mimeType ?? '').startsWith('image/') ||
              /\.(jpg|jpeg|png|webp|bmp|heic|heif)$/i.test(String(f.name ?? '')),
          );
          const jobs = files.map((f) => ({
            fileId: String(f.fileId),
            destination:
              'images/incoming/' +
              createHash('sha256').update(String(f.fileId)).digest('hex').slice(0, 20) +
              '_' +
              String(f.name ?? 'image.jpg').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100),
          }));
          const pending = [] as typeof jobs;
          for (const job of jobs) {
            const dest = await core.workspaces.guard(ws.id, job.destination, 'write');
            if (!(await stat(dest.absolutePath).then((s) => s.isFile() && s.size > 0).catch(() => false))) {
              pending.push(job);
            }
            if (pending.length === 50) break;
          }
          const alreadyOnDisk = jobs.length - pending.length;
          const totalDuplicates = check.duplicates + alreadyOnDisk;

          let downloaded = 0;
          if (pending.length > 0) {
            await core.orchestrator.callTool(ws.id, runId, 'data-agent', 'drive_download', {
              fileIds: pending.map((j) => j.fileId),
              destinations: pending.map((j) => j.destination),
            });
            for (const job of pending) {
              const dest = await core.workspaces.guard(ws.id, job.destination, 'write');
              if (await stat(dest.absolutePath).then((s) => s.isFile() && s.size > 0).catch(() => false)) {
                downloaded++;
              }
            }
          }

          // 2. scan_images -> 3. process_images -> 4. vision_triage -> 5. roboflow_upload
          const scanResult = await core.orchestrator
            .callTool(ws.id, runId, 'data-agent', 'scan_images', { source: 'images/incoming' })
            .then(unwrapTool)
            .catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));

          const processResult = await core.orchestrator
            .callTool(ws.id, runId, 'data-agent', 'process_images', {
              sourceDir: 'images/incoming',
              destinationDir: 'images/processed',
            })
            .then(unwrapTool)
            .catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));

          const domain = String((ws.config as Record<string, unknown>).domain ?? ws.id);
          const triageResult = await core.orchestrator
            .callTool(ws.id, runId, 'data-agent', 'vision_triage', {
              sourceDir: 'images/processed',
              provider: 'auto',
              context: { domain },
            })
            .then(unwrapTool)
            .catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));

          const roboflowResult = await core.orchestrator
            .callTool(ws.id, runId, 'data-agent', 'roboflow_upload', {
              sourceDir: 'images/processed',
              batchId: runId,
            })
            .then(unwrapTool)
            .catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));

          return sendJson(res, 200, {
            status: downloaded > 0 ? 'SYNCED' : 'NO_NEW_FILES',
            runId,
            totalListed: check.totalListed,
            downloaded,
            duplicates: totalDuplicates,
            manifestDuplicates: check.duplicates,
            alreadyOnDisk,
            scan: scanResult,
            process: processResult,
            triage: triageResult,
            roboflow: roboflowResult,
          });
        }

        if (req.method === 'POST' && subRoute === 'prepare-train') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
          const existingRuns = core.store.listRuns(ws.id, 10);
          const requestedRunId = typeof body.runId === 'string' && body.runId ? body.runId : undefined;
          const activeRun =
            (requestedRunId ? existingRuns.find((r) => String(r.runId) === requestedRunId) : undefined) ??
            existingRuns[0] ??
            core.orchestrator.createRun(ws.id);
          const runId = String(activeRun.runId);

          // 1. export_yolo (latest) - gracefully reuse existing datasets/v* if VERSION_IMMUTABLE
          let exportResult: Record<string, unknown> = {};
          let datasetPath = '';
          try {
            const resExport = unwrapTool(
              await core.orchestrator.callTool(ws.id, runId, 'trainer-agent', 'export_yolo', {}),
            );
            exportResult = resExport;
            datasetPath = String(resExport.dataYaml ?? resExport.datasetPath ?? '');
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            exportResult = { skipped: true, reason: msg };
          }

          if (datasetPath && path.isAbsolute(datasetPath)) {
            datasetPath = path.relative(ws.root, datasetPath).replace(/\\/g, '/');
          }
          if (!datasetPath) {
            const datasetsDir = path.join(ws.root, 'datasets');
            if (existsSync(datasetsDir)) {
              const dirs = (await readdir(datasetsDir, { withFileTypes: true }).catch(() => []))
                .filter((d) => d.isDirectory())
                .map((d) => d.name)
                .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
              for (const dir of dirs) {
                if (existsSync(path.join(datasetsDir, dir, 'data.yaml'))) {
                  datasetPath = `datasets/${dir}`;
                  break;
                }
              }
            }
          }
          if (!datasetPath) {
            return sendJson(res, 400, {
              error: 'Không tìm thấy dataset YOLO nào. Hãy tạo Dataset Version mới trên Roboflow trước.',
              exportResult,
            });
          }

          // 2. audit_dataset
          const auditResult = unwrapTool(
            await core.orchestrator.callTool(ws.id, runId, 'trainer-agent', 'audit_dataset', {
              datasetPath,
            }),
          );

          // 3. probe_hardware
          const hardwareResult = unwrapTool(
            await core.orchestrator.callTool(ws.id, runId, 'trainer-agent', 'probe_hardware', {}),
          );

          const auditPassed = Boolean(auditResult?.passed);
          if (!auditPassed) {
            return sendJson(res, 200, {
              status: 'AUDIT_FAILED',
              runId,
              datasetPath,
              exportResult,
              audit: auditResult,
              hardware: hardwareResult,
            });
          }

          // 4. Advance stage cleanly to WAITING_TRAIN_APPROVAL via orchestrator.transition()
          const stageChain = [
            'PREPROCESSING',
            'TRIAGING',
            'WAITING_ANNOTATION',
            'EXPORTING',
            'AUDITING',
            'WAITING_TRAIN_APPROVAL',
          ];
          const curStage = String(core.store.getRun(ws.id, runId)?.stage ?? '');
          if (curStage !== 'WAITING_TRAIN_APPROVAL' && curStage !== 'TRAINING') {
            for (const nextStage of stageChain) {
              const nowStage = String(core.store.getRun(ws.id, runId)?.stage ?? '');
              if (nowStage === 'WAITING_TRAIN_APPROVAL') break;
              try {
                (core.orchestrator as any).transition(
                  ws.id,
                  runId,
                  nextStage,
                  `Prepare train for ${datasetPath}`,
                );
              } catch {
                // Skip stages already passed or non-adjacent
              }
            }
          }

          // Build ready-to-approve start_training proposal for immediate UI modal
          const hwProposed = ((hardwareResult.proposedConfig ?? {}) as Record<string, any>);
          const dataYamlPath = datasetPath.endsWith('data.yaml')
            ? datasetPath
            : `${datasetPath.replace(/\/+$/, '')}/data.yaml`;

          let localModelPath =
            typeof hwProposed.modelPath === 'string' && hwProposed.modelPath
              ? hwProposed.modelPath
              : 'models/yolo11n.pt';
          const candidateModels = [
            localModelPath,
            'models/yolo11n.pt',
            'models/pretrained/yolo11n.pt',
            'models/production/best.pt',
            'models/uploaded/best.pt',
          ];
          let foundModel = candidateModels.find((rel) => existsSync(path.join(ws.root, rel)));
          if (!foundModel) {
            const uploadedDir = path.join(ws.root, 'models', 'uploaded');
            if (existsSync(uploadedDir)) {
              const ptFiles = (await readdir(uploadedDir).catch(() => [])).filter((f) =>
                f.endsWith('.pt'),
              );
              if (ptFiles[0]) foundModel = `models/uploaded/${ptFiles[0]}`;
            }
          }
          if (foundModel) localModelPath = foundModel;

          const proposed: Record<string, unknown> = {
            datasetPath: dataYamlPath,
            config: {
              modelPath: localModelPath,
              imgsz: Number(hwProposed.imgsz ?? 640),
              batch: Number(hwProposed.batch ?? 8),
              epochs: Number(hwProposed.epochs ?? 5),
              workers: Number(hwProposed.workers ?? 0),
              device: hwProposed.device ?? (hardwareResult.cudaAvailable ? 0 : 'cpu'),
            },
            attempt: 0,
          };

          const proposal = {
            id: `stage_wait_${runId}`,
            workspaceId: ws.id,
            runId,
            tool: 'start_training',
            action: 'start-training',
            proposed,
            configHash: pluginMod.hashApprovalConfig(proposed),
            createdAt: new Date().toISOString(),
            source: 'manual_form',
          };

          return sendJson(res, 200, {
            status: 'READY_FOR_APPROVAL',
            runId,
            stage: String(core.store.getRun(ws.id, runId)?.stage ?? 'WAITING_TRAIN_APPROVAL'),
            datasetPath: dataYamlPath,
            exportResult,
            audit: auditResult,
            hardware: hardwareResult,
            proposal,
          });
        }

        if (req.method === 'POST' && subRoute === 'evaluate') {
          const ws = await core.workspaces.resolve(workspaceId, true);
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
          const existingRuns = core.store.listRuns(ws.id, 10);
          const requestedRunId = typeof body.runId === 'string' && body.runId ? body.runId : undefined;
          const activeRun =
            (requestedRunId ? existingRuns.find((r) => String(r.runId) === requestedRunId) : undefined) ??
            existingRuns[0] ??
            core.orchestrator.createRun(ws.id);
          const runId = String(activeRun.runId);

          const allEvents = core.store.listEvents(ws.id, runId, 0);
          const lastTrain = [...allEvents]
            .reverse()
            .find((ev) => ev.type === 'TOOL_RESULT' && (ev.data as Record<string, unknown>)?.tool === 'start_training');
          let trainedPath = String(((lastTrain?.data ?? {}) as Record<string, unknown>).candidatePath ?? '');
          if (trainedPath && path.isAbsolute(trainedPath)) {
            trainedPath = path.relative(ws.root, trainedPath).replace(/\\/g, '/');
          }
          if (!trainedPath) {
            const fallbackTrained = `runs/${runId}/attempt-0/weights/best.pt`;
            if (existsSync(path.join(ws.root, fallbackTrained))) {
              trainedPath = fallbackTrained;
            }
          }

          const uploadedModelPath =
            typeof body.uploadedModelPath === 'string' && body.uploadedModelPath.trim()
              ? body.uploadedModelPath.trim()
              : '';

          let baselineModelPath = '';
          let candidateModelPath = '';
          if (uploadedModelPath) {
            // Branch B: baseline = newly trained model, candidate = uploaded .pt
            baselineModelPath = trainedPath || 'models/production/best.pt';
            candidateModelPath = uploadedModelPath;
          } else {
            // Branch A: baseline = models/production/best.pt, candidate = newly trained model
            baselineModelPath = 'models/production/best.pt';
            candidateModelPath = trainedPath;
          }

          if (!baselineModelPath || !candidateModelPath) {
            return sendJson(res, 400, {
              error: 'Cần đủ 2 model (model mới train + models/production/best.pt hoặc file .pt tải lên) để so sánh.',
            });
          }

          const goldenDataYaml =
            typeof body.goldenDataYaml === 'string' && body.goldenDataYaml.trim()
              ? body.goldenDataYaml.trim()
              : 'golden_test_set/data.yaml';

          const evalRes = unwrapTool(
            await core.orchestrator.callTool(ws.id, runId, 'evaluator-agent', 'eval_golden_set', {
              modelRole: 'both',
              baselineModelPath,
              candidateModelPath,
              goldenDataYaml,
              config: { imgsz: 640, batch: 8, workers: 0 },
            }),
          );

          const comparisonRes = unwrapTool(
            await core.orchestrator.callTool(ws.id, runId, 'evaluator-agent', 'compare_models', {
              baseline: {},
              candidate: {},
            }),
          );

          const reportRes = unwrapTool(
            await core.orchestrator.callTool(ws.id, runId, 'evaluator-agent', 'generate_report', {
              comparison: comparisonRes,
              evaluation: evalRes.candidate ?? evalRes,
              destinationDir: 'artifacts',
            }),
          );

          return sendJson(res, 200, {
            status: 'EVALUATED',
            runId,
            baselineModelPath,
            candidateModelPath,
            evaluation: evalRes,
            comparison: comparisonRes,
            report: reportRes,
          });
        }

        if (req.method === 'POST' && subRoute === 'chat') {
          const body = await readJsonBody(req);
          const message = typeof body.message === 'string' ? body.message.trim() : '';
          const runId = typeof body.runId === 'string' && body.runId ? body.runId : undefined;
          if (!message) {
            return sendJson(res, 400, { error: 'message is required' });
          }
          const ws = await core.workspaces.resolve(workspaceId, true);

          if (runId) {
            try {
              const run = core.store.getRun(ws.id, runId);
              if (run) {
                core.events.emit('SESSION_LOG', run, { user: true, message });
              }
            } catch {
              // Ignore if run is not yet created
            }
          }

          const result = await dshBridge.run(ws.id, ws.root, message, {
            ...(runId ? { runId } : {}),
          });
          return sendJson(res, 200, result);
        }

        if (req.method === 'POST' && subRoute === 'stop') {
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
          const runId = typeof body.runId === 'string' ? body.runId : undefined;
          const abortedDsh = dshBridge.abortActiveTurn(workspaceId);
          let stopResult: unknown = null;
          if (runId) {
            try {
              stopResult = await core.orchestrator.callTool(
                workspaceId,
                runId,
                'trainer-agent',
                'stop_training',
                {},
              );
            } catch {
              // No active training process or run not in training stage
            }
          }
          return sendJson(res, 200, { abortedDsh, stopResult });
        }
      }

      return sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return sendJson(res, 500, { error: message });
    }
  });

  server.listen(config.port, '127.0.0.1', () => {
    console.log(
      `[ThinBridge] Listening on http://127.0.0.1:${config.port} (DSH mode=${config.dshAgentMode}, workspaceRoot=${config.workspaceRoot})`,
    );
  });

  const shutdown = () => {
    if (drivePollTimer) clearInterval(drivePollTimer);
    clearInterval(heartbeat);
    tailer.stop();
    dshBridge.close();
    core.close();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('[ThinBridge] Fatal startup error:', error);
  process.exit(1);
});
