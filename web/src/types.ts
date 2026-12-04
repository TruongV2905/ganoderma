export interface HealthResponse {
  ok: boolean;
  workspaceRoot: string;
  pluginDir: string;
  dsh: {
    mode: 'single' | 'multi';
    verified: boolean;
    verifyError: string | null;
    command: string;
    patchPath: string;
    pluginDir: string;
    workspaceRoot: string;
  };
}

export interface EnvStatus {
  hasGeminiKey: boolean;
  hasRoboflowKey: boolean;
  hasDriveCreds: boolean;
}

export interface WorkspaceConfig {
  workspaceId?: string;
  domain?: string;
  classes?: string[];
  mode?: 'cloud' | 'local';
  automation?: { enabled?: boolean };
  drive?: { folderId?: string };
  roboflow?: { workspaceId?: string; projectId?: string };
  training?: {
    allowCpu?: boolean;
    maxEpochs?: number;
    maxBatch?: number;
    maxImageSize?: number;
    maxRetries?: number;
  };
  evaluation?: {
    minMap50?: number;
    minRecallByClass?: Record<string, number>;
  };
  minSamplesPerClass?: number;
  negativeImagesAllowed?: boolean;
  tokenManagement?: {
    enabled?: boolean;
    mode?: 'observe' | 'enforce';
    vision?: {
      localQualityGate?: 'enabled' | 'shadow' | 'disabled';
      local_quality_gate?: 'enabled' | 'shadow' | 'disabled';
      cacheEnabled?: boolean;
      cache_enabled?: boolean;
      uncertainAction?: 'vision_or_manual_review' | 'manual_review';
      uncertain_action?: 'vision_or_manual_review' | 'manual_review';
      maxInferenceDim?: number;
      max_inference_dim?: number;
      inferenceJpegQuality?: number;
      inference_jpeg_quality?: number;
    };
    [key: string]: unknown;
  };
}

export interface WorkspaceSummary {
  id: string;
  workspacePath: string;
  config: WorkspaceConfig;
  agentsMd?: string;
  envStatus?: EnvStatus;
  dshBusy?: boolean;
}

export interface RunRecord {
  runId: string;
  workspaceId?: string;
  stage?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface TriageItem {
  filename: string;
  relativePath: string;
  decision: 'KEPT' | 'BORDERLINE' | 'REJECTED';
  reason?: string;
  confidence?: number | null;
  source?: string;
}

export interface PendingApproval {
  id?: string;
  approvalId?: string;
  workspaceId: string;
  runId: string;
  tool: string;
  action: 'dataset-version' | 'start-training' | 'retry-training' | 'budget-increase' | string;
  proposed: Record<string, unknown>;
  configHash: string;
  createdAt: string;
  source: 'dsh_tool_call' | 'manual_form' | string;
}

export interface EvaluationMetrics {
  modelRole?: string;
  goldenChecksum?: string;
  metrics?: Record<string, any>;
}

export interface WorkspaceSnapshot {
  workspace: {
    id: string;
    root: string;
    config: WorkspaceConfig;
    agentsMd: string;
    envStatus: EnvStatus;
    manifestCount: number;
  };
  models?: {
    hasProductionModel: boolean;
    productionModelPath: string | null;
    uploadedModels: string[];
  };
  activeRun: RunRecord | null;
  runs: RunRecord[];
  events: Array<Record<string, unknown>>;
  pendingApprovals: PendingApproval[];
  approvalsHistory: Array<Record<string, unknown>>;
  triageItems: TriageItem[];
  evaluations: {
    baseline?: EvaluationMetrics;
    candidate?: EvaluationMetrics;
    comparison?: Record<string, any>;
    reportPaths?: Record<string, any>;
  };
  tokenStats?: {
    summary?: Record<string, any>;
    extraBudgetGrants?: number;
    activeReservations?: number;
  };
  dshSession: {
    busy: boolean;
    sessionId: string | null;
    mode: string;
  };
}

export interface ConsoleEntry {
  id: string;
  time: string;
  kind: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'event' | 'error' | 'system';
  title: string;
  body: string;
}

export interface TokenBreakdownBucket {
  requests: number;
  actualTokens: number;
  estimatedTokens: number;
  unknownRequests: number;
}

export interface RunStatsResponse {
  scope: 'run' | 'workspace';
  runCount: number;
  runs?: Array<{
    runId: string;
    stage?: string;
    status?: string;
    attempts?: number;
  }>;
  tokenUsage?: {
    totalRequests: number;
    actualRequests: number;
    estimatedRequests: number;
    coveragePct: number;
    actualInputTokens: number;
    actualOutputTokens: number;
    actualCachedInputTokens: number;
    actualReasoningTokens: number;
    actualTotalTokens: number;
    estimatedTotalTokens: number;
    byAgent?: Record<string, TokenBreakdownBucket>;
    byProvider?: Record<string, TokenBreakdownBucket>;
    byModel?: Record<string, TokenBreakdownBucket>;
  };
  budget?: {
    mode: string;
    softLimit: number;
    hardLimit: number;
    extraBudgetGrants: number;
    effectiveHardLimit: number;
    activeReservations: number;
    usedTokens: number;
    remainingTokens: number;
    utilizationPct: number;
    status: 'OK' | 'WARNING' | 'EXCEEDED' | string;
  };
  optimization?: {
    llmSkippedCount: number;
    visionCacheHits: number;
    localGateSkips: number;
    deterministicSkips: number;
    cachedInputTokens: number;
    llmAvoidanceRatePct: number;
  };
}

