import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { BridgeConfig } from './config.js';
import type { DshBridge, PendingProposal } from './dsh-bridge.js';

export interface LoadedPluginModule {
  createPluginCore: (config: Record<string, unknown>) => Promise<PluginCoreLike>;
  initWorkspace: (root: string, options: Record<string, unknown>) => Promise<{
    workspace: ResolvedWorkspaceLike;
    createdDirectories: string[];
    createdFiles: string[];
    skippedFiles: string[];
  }>;
  resolveTokenManagementConfig: (config?: Record<string, unknown>) => Record<string, unknown>;
  hashApprovalConfig: (value: unknown) => string;
  loadEnvFile: (filePath: string) => Promise<Record<string, string>>;
  filterNonEmptyEnv: (env: Record<string, string>) => Record<string, string>;
  resolveEnvPaths: (values: Record<string, string>, baseDir: string) => Record<string, string>;
}

export interface ResolvedWorkspaceLike {
  id: string;
  root: string;
  config: Record<string, unknown>;
  agentsFile: string;
}

export interface PluginCoreLike {
  workspaces: {
    resolve: (workspaceId: string, refresh?: boolean) => Promise<ResolvedWorkspaceLike>;
    guard: (
      workspaceId: string,
      candidate: string,
      operation?: 'read' | 'write',
    ) => Promise<{ absolutePath: string; relativePath: string }>;
  };
  store: {
    upsertWorkspace: (workspaceId: string, root: string, config: unknown) => void;
    listRuns: (workspaceId: string, limit?: number) => Array<Record<string, unknown>>;
    getRun: (workspaceId: string, runId: string) => Record<string, unknown> | undefined;
    listEvents: (workspaceId: string, runId: string, afterEventId?: number) => Array<Record<string, unknown>>;
    getEvaluation: (
      workspaceId: string,
      runId: string,
      role: string,
    ) => { modelRole: string; goldenChecksum: string; metrics: Record<string, unknown> } | undefined;
    sumBudgetGrants: (workspaceId: string, runId: string) => number;
    sumActiveBudgetReservations: (workspaceId: string, runId: string) => number;
  };
  approvals: {
    grant: (
      binding: { workspaceId: string; runId: string; action: string; configHash: string },
      grantedBy: string,
      ttlMs?: number,
    ) => Record<string, unknown>;
    deny: (approvalId: string) => Record<string, unknown>;
  };
  runner: {
    run: (
      script: string,
      request: Record<string, unknown>,
      timeoutMs: number,
      signal?: AbortSignal,
      onEvent?: (ev: Record<string, unknown>) => void,
      options?: { environment?: Record<string, string>; executable?: string },
    ) => Promise<{ terminal: { type: string; data: Record<string, unknown> } }>;
  };
  orchestrator: {
    createRun: (workspaceId: string, options?: Record<string, unknown>) => Record<string, unknown>;
    callTool: (
      workspaceId: string,
      runId: string,
      agent: string,
      tool: string,
      input: Record<string, unknown>,
      approvalId?: string,
    ) => Promise<unknown>;
  };
  events: {
    emit: (type: string, identity: Record<string, unknown>, data: Record<string, unknown>) => unknown;
  };
  tokenManagement: {
    usage: {
      summarize: (workspaceId: string, runId?: string) => Record<string, unknown>;
    };
    budget: {
      approveBudgetIncrease: (
        workspaceId: string,
        runId: string,
        traceId: string,
        approvalId: string,
        extraTokens: number,
      ) => unknown;
    };
  };
  close: () => void;
}

export interface TriageCardItem {
  filename: string;
  relativePath: string;
  decision: 'KEPT' | 'BORDERLINE' | 'REJECTED';
  reason?: string;
  confidence?: number | null;
  source?: string;
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);

export async function loadPluginArtifacts(pluginDir: string): Promise<LoadedPluginModule> {
  const indexUrl = pathToFileURL(path.join(pluginDir, 'dist', 'src', 'index.js')).href;
  const gateUrl = pathToFileURL(path.join(pluginDir, 'dist', 'guardrails', 'approval_gate.js')).href;
  const envUrl = pathToFileURL(path.join(pluginDir, 'dist', 'src', 'env-file.js')).href;

  const [indexMod, gateMod, envMod] = await Promise.all([
    import(indexUrl),
    import(gateUrl),
    import(envUrl),
  ]);

  return {
    createPluginCore: indexMod.createPluginCore,
    initWorkspace: indexMod.initWorkspace,
    resolveTokenManagementConfig: indexMod.resolveTokenManagementConfig,
    hashApprovalConfig: gateMod.hashApprovalConfig,
    loadEnvFile: envMod.loadEnvFile,
    filterNonEmptyEnv: envMod.filterNonEmptyEnv,
    resolveEnvPaths: envMod.resolveEnvPaths,
  };
}

export async function listWorkspaceIds(workspaceRoot: string): Promise<string[]> {
  if (!existsSync(workspaceRoot)) return [];
  const entries = await readdir(workspaceRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

export async function readWorkspaceEnvStatus(
  ws: ResolvedWorkspaceLike,
  workspaceRoot: string,
  pluginMod: LoadedPluginModule,
): Promise<{ hasGeminiKey: boolean; hasRoboflowKey: boolean; hasDriveCreds: boolean }> {
  const rootEnv = await pluginMod
    .loadEnvFile(path.join(workspaceRoot, '.env'))
    .then(pluginMod.filterNonEmptyEnv)
    .catch(() => ({} as Record<string, string>));
  const wsEnv = await pluginMod
    .loadEnvFile(path.join(ws.root, '.env'))
    .then(pluginMod.filterNonEmptyEnv)
    .catch(() => ({} as Record<string, string>));
  const merged = { ...process.env, ...rootEnv, ...wsEnv };
  return {
    hasGeminiKey: Boolean(merged.GEMINI_API_KEY),
    hasRoboflowKey: Boolean(merged.ROBOFLOW_API_KEY),
    hasDriveCreds: Boolean(merged.GOOGLE_APPLICATION_CREDENTIALS),
  };
}

function queryStateTables(
  workspaceRoot: string,
  workspaceId: string,
): {
  approvals: Array<Record<string, unknown>>;
  manifestCount: number;
  manifestSourceIds: Set<string>;
} {
  const dbPath = path.join(workspaceRoot, '.mlops', 'state.sqlite');
  if (!existsSync(dbPath)) {
    return { approvals: [], manifestCount: 0, manifestSourceIds: new Set() };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout=5000;');
  try {
    const approvals = db
      .prepare(
        'SELECT approval_id, workspace_id, run_id, action, config_hash, granted_by, created_at, expires_at, consumed_at, denied_at FROM approvals WHERE workspace_id=? ORDER BY created_at DESC LIMIT 30',
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    const manifests = db
      .prepare('SELECT source_id FROM manifests WHERE workspace_id=?')
      .all(workspaceId) as Array<{ source_id?: string }>;
    return {
      approvals: approvals.map((row) => ({
        approvalId: String(row.approval_id),
        workspaceId: String(row.workspace_id),
        runId: String(row.run_id),
        action: String(row.action),
        configHash: String(row.config_hash),
        grantedBy: String(row.granted_by),
        createdAt: String(row.created_at),
        expiresAt: String(row.expires_at),
        ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
        ...(row.denied_at ? { deniedAt: String(row.denied_at) } : {}),
      })),
      manifestCount: manifests.length,
      manifestSourceIds: new Set(
        manifests.map((m) => String(m.source_id ?? '')).filter(Boolean),
      ),
    };
  } finally {
    db.close();
  }
}

export function getKnownManifestKeys(workspaceRoot: string, workspaceId: string): {
  sourceIds: Set<string>;
  sha256s: Set<string>;
} {
  const dbPath = path.join(workspaceRoot, '.mlops', 'state.sqlite');
  if (!existsSync(dbPath)) {
    return { sourceIds: new Set(), sha256s: new Set() };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout=5000;');
  try {
    const rows = db
      .prepare('SELECT source_id, sha256 FROM manifests WHERE workspace_id=?')
      .all(workspaceId) as Array<{ source_id?: string; sha256?: string }>;
    return {
      sourceIds: new Set(rows.map((r) => String(r.source_id ?? '')).filter(Boolean)),
      sha256s: new Set(rows.map((r) => String(r.sha256 ?? '')).filter(Boolean)),
    };
  } finally {
    db.close();
  }
}

async function scanTriageDirectories(
  wsRoot: string,
  events: Array<Record<string, unknown>>,
): Promise<TriageCardItem[]> {
  const metadataByFile = new Map<
    string,
    { decision?: 'KEPT' | 'BORDERLINE' | 'REJECTED'; reason?: string; confidence?: number | null; source?: string }
  >();

  for (const ev of events) {
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.type === 'TRIAGE_RESULT' || ev.type === 'VISION_CACHE_HIT') {
      const target = String(data.routedPath ?? data.imagePath ?? '');
      if (target) {
        metadataByFile.set(path.basename(target), {
          decision: data.decision as 'KEPT' | 'BORDERLINE' | 'REJECTED',
          reason: typeof data.reason === 'string' ? data.reason : undefined,
          confidence: typeof data.confidence === 'number' ? data.confidence : null,
          source: typeof data.source === 'string' ? data.source : undefined,
        });
      }
    }
    if (ev.type === 'TOOL_RESULT' && data.tool === 'vision_triage') {
      const results = Array.isArray(data.results)
        ? (data.results as Array<Record<string, unknown>>)
        : [data];
      for (const item of results) {
        const target = String(item.routedPath ?? item.imagePath ?? '');
        if (!target) continue;
        metadataByFile.set(path.basename(target), {
          decision: item.decision as 'KEPT' | 'BORDERLINE' | 'REJECTED',
          reason: typeof item.reason === 'string' ? item.reason : undefined,
          confidence: typeof item.confidence === 'number' ? item.confidence : null,
          source: typeof item.source === 'string' ? item.source : undefined,
        });
      }
    }
  }

  const buckets: Array<{ dir: string; decision: 'KEPT' | 'BORDERLINE' | 'REJECTED' }> = [
    { dir: 'images/processed', decision: 'KEPT' },
    { dir: 'images/borderline', decision: 'BORDERLINE' },
    { dir: 'images/rejected', decision: 'REJECTED' },
  ];

  const items: TriageCardItem[] = [];
  for (const bucket of buckets) {
    const absDir = path.join(wsRoot, bucket.dir);
    if (!existsSync(absDir)) continue;
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      const meta = metadataByFile.get(entry.name);
      items.push({
        filename: entry.name,
        relativePath: `${bucket.dir}/${entry.name}`,
        decision: bucket.decision,
        ...(meta?.reason ? { reason: meta.reason } : {}),
        ...(meta?.confidence !== undefined ? { confidence: meta.confidence } : {}),
        ...(meta?.source ? { source: meta.source } : {}),
      });
    }
  }
  return items;
}

export async function buildWorkspaceSnapshot(
  config: BridgeConfig,
  pluginMod: LoadedPluginModule,
  core: PluginCoreLike,
  ws: ResolvedWorkspaceLike,
  dshBridge: DshBridge,
  requestedRunId?: string,
) {
  const runs = core.store.listRuns(ws.id, 50);
  const activeRun =
    (requestedRunId
      ? runs.find((r) => String(r.runId) === requestedRunId)
      : undefined) ??
    runs[0] ??
    null;

  const activeRunId = activeRun ? String(activeRun.runId) : '';
  const allEvents = activeRunId ? core.store.listEvents(ws.id, activeRunId, 0) : [];
  const events = allEvents.slice(-250);

  const agentsMd = await readFile(ws.agentsFile, 'utf8').catch(() => '');
  const envStatus = await readWorkspaceEnvStatus(ws, config.workspaceRoot, pluginMod);
  const tables = queryStateTables(config.workspaceRoot, ws.id);
  const triageItems = await scanTriageDirectories(ws.root, allEvents);

  const baseline = activeRunId ? core.store.getEvaluation(ws.id, activeRunId, 'baseline') : undefined;
  const candidate = activeRunId ? core.store.getEvaluation(ws.id, activeRunId, 'candidate') : undefined;
  const compareEvent = [...allEvents]
    .reverse()
    .find((ev) => ev.type === 'TOOL_RESULT' && (ev.data as Record<string, unknown>)?.tool === 'compare_models');
  const reportEvent = [...allEvents]
    .reverse()
    .find((ev) => ev.type === 'TOOL_RESULT' && (ev.data as Record<string, unknown>)?.tool === 'generate_report');

  const buildStartTrainingProposal = async (): Promise<Record<string, unknown>> => {
    const lastAudit = [...allEvents]
      .reverse()
      .find((ev) => ev.type === 'TOOL_RESULT' && (ev.data as Record<string, unknown>)?.tool === 'audit_dataset');
    const lastExport = [...allEvents]
      .reverse()
      .find((ev) => ev.type === 'TOOL_RESULT' && (ev.data as Record<string, unknown>)?.tool === 'export_yolo');
    const lastHardware = [...allEvents]
      .reverse()
      .find((ev) => ev.type === 'TOOL_RESULT' && (ev.data as Record<string, unknown>)?.tool === 'probe_hardware');

    const auditData = (lastAudit?.data ?? {}) as Record<string, any>;
    const exportData = (lastExport?.data ?? {}) as Record<string, any>;
    const hwData = (lastHardware?.data ?? {}) as Record<string, any>;
    const hwSummary = (hwData.summary ?? hwData) as Record<string, any>;
    const hwProposed = (hwSummary.proposedConfig ?? {}) as Record<string, any>;

    const rawDataset = String(auditData.dataYaml ?? exportData.dataYaml ?? exportData.datasetPath ?? '');
    let datasetPath = rawDataset;
    if (rawDataset && path.isAbsolute(rawDataset)) {
      datasetPath = path.relative(ws.root, rawDataset).replace(/\\/g, '/');
    }
    if (!datasetPath) {
      // Fallback: pick latest datasets/v*/data.yaml on disk
      const datasetsDir = path.join(ws.root, 'datasets');
      if (existsSync(datasetsDir)) {
        const dirs = (await readdir(datasetsDir, { withFileTypes: true }).catch(() => []))
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const dir of dirs) {
          if (existsSync(path.join(datasetsDir, dir, 'data.yaml'))) {
            datasetPath = `datasets/${dir}/data.yaml`;
            break;
          }
        }
      }
    }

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
        const ptFiles = (await readdir(uploadedDir).catch(() => [])).filter((f) => f.endsWith('.pt'));
        if (ptFiles[0]) foundModel = `models/uploaded/${ptFiles[0]}`;
      }
    }
    if (foundModel) localModelPath = foundModel;

    return {
      datasetPath: datasetPath || 'datasets/v1/data.yaml',
      config: {
        modelPath: localModelPath,
        imgsz: Number(hwProposed.imgsz ?? 640),
        batch: Number(hwProposed.batch ?? 8),
        epochs: Number(hwProposed.epochs ?? 5),
        workers: Number(hwProposed.workers ?? 0),
        device: hwProposed.device ?? (hwSummary.cudaAvailable ? 0 : 'cpu'),
      },
      attempt: 0,
    };
  };

  const proposal = dshBridge.getLatestProposal(ws.id);
  const pendingApprovals: PendingProposal[] = [];
  if (proposal && Object.keys(proposal.proposed ?? {}).length > 0) {
    pendingApprovals.push(proposal);
  } else {
    // Fallback if APPROVAL_REQUIRED arrived in SQLite without captured args
    const lastApprovalReq = [...allEvents].reverse().find((ev) => ev.type === 'APPROVAL_REQUIRED');
    if (lastApprovalReq) {
      const reqData = (lastApprovalReq.data ?? {}) as Record<string, unknown>;
      const tool = String(reqData.tool ?? '');
      const hasApprovedAfter = allEvents.some(
        (ev) =>
          Number(ev.eventId ?? 0) > Number(lastApprovalReq.eventId ?? 0) &&
          ev.type === 'TOOL_RESULT' &&
          (ev.data as Record<string, unknown>)?.tool === tool,
      );
      if (!hasApprovedAfter && tool === 'start_training') {
        const proposed = await buildStartTrainingProposal();
        pendingApprovals.push({
          id: `sqlite_${lastApprovalReq.eventId ?? Date.now()}`,
          workspaceId: ws.id,
          runId: activeRunId,
          tool,
          action: 'start-training',
          proposed,
          configHash: pluginMod.hashApprovalConfig(proposed),
          createdAt: String(lastApprovalReq.timestamp ?? new Date().toISOString()),
          source: 'manual_form',
        });
      }
    }
  }

  // Fallback when run is in WAITING_TRAIN_APPROVAL without an APPROVAL_REQUIRED event yet
  if (
    pendingApprovals.length === 0 &&
    activeRunId &&
    String(activeRun?.stage ?? '') === 'WAITING_TRAIN_APPROVAL'
  ) {
    const proposed = await buildStartTrainingProposal();
    pendingApprovals.push({
      id: `stage_wait_${activeRunId}`,
      workspaceId: ws.id,
      runId: activeRunId,
      tool: 'start_training',
      action: 'start-training',
      proposed,
      configHash: pluginMod.hashApprovalConfig(proposed),
      createdAt: String(activeRun?.updatedAt ?? new Date().toISOString()),
      source: 'manual_form',
    });
  }

  const productionModelAbs = path.join(ws.root, 'models', 'production', 'best.pt');
  const hasProductionModel = existsSync(productionModelAbs);
  const uploadedDirAbs = path.join(ws.root, 'models', 'uploaded');
  const uploadedModels = existsSync(uploadedDirAbs)
    ? (await readdir(uploadedDirAbs).catch(() => []))
        .filter((f) => f.toLowerCase().endsWith('.pt'))
        .sort()
        .map((f) => `models/uploaded/${f}`)
    : [];

  return {
    workspace: {
      id: ws.id,
      root: ws.root,
      config: {
        ...ws.config,
        tokenManagement: pluginMod.resolveTokenManagementConfig(ws.config),
      },
      agentsMd,
      envStatus,
      manifestCount: tables.manifestCount,
    },
    models: {
      hasProductionModel,
      productionModelPath: hasProductionModel ? 'models/production/best.pt' : null,
      uploadedModels,
    },
    activeRun,
    runs,
    events,
    pendingApprovals,
    approvalsHistory: tables.approvals,
    triageItems,
    evaluations: {
      ...(baseline ? { baseline } : {}),
      ...(candidate ? { candidate } : {}),
      ...(compareEvent ? { comparison: compareEvent.data } : {}),
      ...(reportEvent ? { reportPaths: reportEvent.data } : {}),
    },
    tokenStats: {
      summary: core.tokenManagement.usage.summarize(ws.id, activeRunId || undefined),
      extraBudgetGrants: activeRunId ? core.store.sumBudgetGrants(ws.id, activeRunId) : 0,
      activeReservations: activeRunId ? core.store.sumActiveBudgetReservations(ws.id, activeRunId) : 0,
    },
    dshSession: {
      busy: dshBridge.isBusy(ws.id),
      sessionId: await dshBridge.getSessionId(ws.id),
      mode: config.dshAgentMode,
    },
  };
}
