import {
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  type FormEvent,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import {
  Layers,
  Plus,
  Settings2,
  RefreshCw,
  Square,
  CloudDownload,
  ImagePlus,
  ExternalLink,
  Cpu,
  Play,
  Scale,
  Upload,
  ShieldAlert,
  CheckCircle2,
  AlertCircle,
  Images,
  BarChart3,
  MessageSquareText,
  Send,
  Trash2,
  X,
  ArrowRight,
  Zap,
  FileCheck2,
  History,
  Code2,
  Loader2,
  FolderOpen,
  Check,
  Clock,
  Gauge,
  Coins,
  TrendingDown,
  Download,
} from 'lucide-react';
import { api, workspaceRoute, workspaceImageUrl, workspaceArtifactUrl } from './api';
import { FLOW_PROMPTS } from './tools';
import type {
  HealthResponse,
  WorkspaceSummary,
  WorkspaceSnapshot,
  ConsoleEntry,
  TriageItem,
  PendingApproval,
  RunStatsResponse,
} from './types';

const pretty = (v: unknown) => JSON.stringify(v, null, 2);
const nowTime = () => new Date().toLocaleTimeString('vi-VN', { hour12: false });
const uid = () => `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

function formatPct(v: unknown, digits = 1): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}

function toRelativeArtifactPath(rawPath: unknown): string | null {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const normalized = rawPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/artifacts/');
  if (idx >= 0) return normalized.slice(idx + 1);
  if (normalized.startsWith('artifacts/')) return normalized;
  return null;
}

function extractMetric(obj: Record<string, any> | undefined, keys: string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) return obj[k];
  }
  return undefined;
}

const SYNC_DONE_STAGES = new Set([
  'UPLOADED_ROBOFLOW',
  'ANNOTATED',
  'DATASET_READY',
  'WAITING_TRAIN_APPROVAL',
  'TRAINING',
  'TRAINED',
  'EVALUATING',
  'COMPLETED',
]);

const TRAIN_DONE_STAGES = new Set(['TRAINED', 'EVALUATING', 'COMPLETED']);

export default function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [workspaceId, setWorkspaceId] = useState('');
  const [selectedRunId, setSelectedRunId] = useState('');
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [runStats, setRunStats] = useState<RunStatsResponse | null>(null);
  const [statsScope, setStatsScope] = useState<'run' | 'workspace'>('run');

  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState<{
    kind: 'success' | 'error' | 'info' | 'warning';
    text: string;
  } | null>(null);

  // Track skipped duplicate images (from Sync Drive, Local Upload, or scan_images/roboflow_upload)
  const [duplicateSummary, setDuplicateSummary] = useState<{
    count: number;
    source: string;
    files?: string[];
  } | null>(null);

  // Branch B uploaded .pt model path (models/uploaded/<file>.pt)
  const [uploadedModelPath, setUploadedModelPath] = useState('');

  // Modals (single-screen, zero page tabs, zero native browser confirm())
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [lightboxItem, setLightboxItem] = useState<TriageItem | null>(null);
  const [trainConfirmModal, setTrainConfirmModal] = useState<{
    approval: PendingApproval;
    gpuSummary?: string;
    datasetPath?: string;
  } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    tone?: 'emerald' | 'amber' | 'danger';
    onConfirm: () => void;
  } | null>(null);

  // Activity feed & live streaming
  const [feed, setFeed] = useState<ConsoleEntry[]>([]);
  const [streamBuffer, setStreamBuffer] = useState('');
  const [chatInput, setChatInput] = useState('');
  const [showRawLogs, setShowRawLogs] = useState(false);

  // Triage filter
  const [triageFilter, setTriageFilter] = useState<'ALL' | 'KEPT' | 'BORDERLINE' | 'REJECTED'>('ALL');

  // Editable approval JSON drafts
  const [approvalDrafts, setApprovalDrafts] = useState<Record<string, string>>({});

  const currentWsRef = useRef(workspaceId);
  currentWsRef.current = workspaceId;
  const currentRunRef = useRef(selectedRunId);
  currentRunRef.current = selectedRunId;
  const statsScopeRef = useRef(statsScope);
  statsScopeRef.current = statsScope;
  const runningRef = useRef(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const appendFeed = useCallback((kind: ConsoleEntry['kind'], title: string, body: string) => {
    setFeed((prev) =>
      [...prev, { id: uid(), time: nowTime(), kind, title, body }].slice(-180),
    );
  }, []);

  const refreshStats = useCallback(
    async (targetWs: string, scope: 'run' | 'workspace', targetRun?: string) => {
      if (!targetWs) return;
      const params = new URLSearchParams({ scope });
      if (targetRun) params.set('runId', targetRun);
      const statsData = await api<RunStatsResponse>(
        workspaceRoute(targetWs, `stats?${params.toString()}`),
      );
      if (currentWsRef.current === targetWs) {
        setRunStats(statsData);
      }
    },
    [],
  );

  const refreshSnapshot = useCallback(
    async (targetWs: string, targetRun?: string) => {
      if (!targetWs) return;
      const qs = targetRun ? `?runId=${encodeURIComponent(targetRun)}` : '';
      const data = await api<WorkspaceSnapshot>(workspaceRoute(targetWs, `snapshot${qs}`));
      if (currentWsRef.current === targetWs) {
        setSnapshot(data);
        const resolvedRun = targetRun || String(data.activeRun?.runId ?? '');
        if (!targetRun && data.activeRun?.runId) {
          setSelectedRunId((prev) => prev || String(data.activeRun?.runId ?? ''));
        }
        refreshStats(targetWs, statsScopeRef.current, resolvedRun || undefined).catch(() => {});
      }
    },
    [refreshStats],
  );

  const loadAll = useCallback(async (preferredWs?: string) => {
    const [h, wsRes] = await Promise.all([
      api<HealthResponse>('/api/health'),
      api<{ workspaces: WorkspaceSummary[] }>('/api/workspaces'),
    ]);
    setHealth(h);
    setWorkspaces(wsRes.workspaces);
    const nextWs = wsRes.workspaces.some((w) => w.id === (preferredWs ?? currentWsRef.current))
      ? (preferredWs ?? currentWsRef.current)
      : (wsRes.workspaces[0]?.id ?? '');
    setWorkspaceId(nextWs);
  }, []);

  useEffect(() => {
    loadAll().catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      setNotice({ kind: 'error', text: `Không thể kết nối Backend: ${msg}` });
      appendFeed('error', 'Lỗi kết nối Backend', msg);
    });
  }, [loadAll, appendFeed]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [feed, streamBuffer]);

  useEffect(() => {
    const list = snapshot?.pendingApprovals ?? [];
    if (!list.length) return;
    setApprovalDrafts((prev) => {
      const next = { ...prev };
      for (const a of list) {
        const key = a.id ?? a.approvalId ?? 'pending';
        if (!(key in next)) {
          next[key] = pretty(a.proposed ?? {});
        }
      }
      return next;
    });
  }, [snapshot?.pendingApprovals]);

  // Auto-select existing models/uploaded/*.pt when workspace has no models/production/best.pt
  useEffect(() => {
    if (!snapshot?.models) return;
    if (!snapshot.models.hasProductionModel && !uploadedModelPath && snapshot.models.uploadedModels.length > 0) {
      setUploadedModelPath(snapshot.models.uploadedModels[0]!);
    }
  }, [snapshot?.models, uploadedModelPath]);

  // SSE subscription & polling
  useEffect(() => {
    setSnapshot(null);
    setRunStats(null);
    setSelectedRunId('');
    setConnected(false);
    setStreamBuffer('');
    setUploadedModelPath('');
    setDuplicateSummary(null);
    if (!workspaceId) return;

    const es = new EventSource(`/api/events?workspaceId=${encodeURIComponent(workspaceId)}`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);

    es.addEventListener('CONNECTED', () => setConnected(true));

    es.addEventListener('DSH_STREAM', (e) => {
      try {
        const ev = JSON.parse((e as MessageEvent).data);
        if (ev.kind === 'turn_start') {
          setStreamBuffer('');
        } else if (ev.kind === 'text_delta' && typeof ev.delta === 'string') {
          setStreamBuffer((prev) => prev + ev.delta);
        } else if (ev.kind === 'tool_call') {
          appendFeed(
            'tool_call',
            `Đang gọi ${ev.tool ?? 'tool'}`,
            ev.args ? pretty(ev.args) : '{}',
          );
        } else if (ev.kind === 'tool_result') {
          appendFeed(
            'tool_result',
            `Kết quả ${ev.tool ?? 'tool'}`,
            typeof ev.result === 'string' ? ev.result : pretty(ev.result),
          );
          refreshSnapshot(workspaceId, currentRunRef.current || undefined).catch(() => {});
        } else if (ev.kind === 'turn_end') {
          setStreamBuffer('');
          if (typeof ev.text === 'string' && ev.text.trim()) {
            appendFeed('assistant', 'DSH Agent', ev.text.trim());
          }
          refreshSnapshot(workspaceId, currentRunRef.current || undefined).catch(() => {});
        } else if (ev.kind === 'error') {
          setStreamBuffer('');
          appendFeed('error', 'DSH Error', String(ev.error ?? 'Unknown error'));
        }
      } catch {
        appendFeed('event', 'DSH_STREAM', (e as MessageEvent).data);
      }
    });

    const otherEvents = [
      'TOOL_ERROR',
      'APPROVAL_PENDING',
      'APPROVAL_REQUIRED',
      'RUN_STAGE_CHANGED',
    ];
    for (const evName of otherEvents) {
      es.addEventListener(evName, (e) => {
        const raw = (e as MessageEvent).data;
        let formatted = raw;
        try {
          const parsed = JSON.parse(raw);
          const payload = parsed?.data ?? parsed;
          if (payload?.tool === 'query_run_stats') return;
          formatted = pretty(payload);
        } catch {
          // keep raw
        }
        appendFeed(evName === 'TOOL_ERROR' ? 'error' : 'event', evName, formatted);
        refreshSnapshot(workspaceId, currentRunRef.current || undefined).catch(() => {});
      });
    }

    // Refresh snapshot silently on TOOL_RESULT / TRIAGE_RESULT without spamming raw JSON cards
    for (const silentEv of ['TOOL_RESULT', 'TRIAGE_RESULT', 'SESSION_LOG']) {
      es.addEventListener(silentEv, () => {
        refreshSnapshot(workspaceId, currentRunRef.current || undefined).catch(() => {});
      });
    }

    const tick = () => {
      refreshSnapshot(workspaceId, currentRunRef.current || undefined).catch(() => {});
    };
    tick();
    const timer = setInterval(tick, 8000);

    return () => {
      es.close();
      clearInterval(timer);
    };
  }, [workspaceId, refreshSnapshot, appendFeed]);

  const executeTask = useCallback(
    async (actionKey: string, label: string, fn: () => Promise<unknown>) => {
      if (runningRef.current) return;
      runningRef.current = true;
      setBusy(true);
      setBusyAction(actionKey);
      setNotice(null);
      try {
        const res = await fn();
        await refreshSnapshot(currentWsRef.current, currentRunRef.current || undefined);
        return res;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setNotice({ kind: 'error', text: `${label}: ${msg}` });
        appendFeed('error', `Lỗi · ${label}`, msg);
        return undefined;
      } finally {
        runningRef.current = false;
        setBusy(false);
        setBusyAction(null);
      }
    },
    [appendFeed, refreshSnapshot],
  );

  const postWs = useCallback(
    (sub: string, body: unknown = {}) => api(workspaceRoute(workspaceId, sub), 'POST', body),
    [workspaceId],
  );

  // Derived workspace info
  const activeWs = workspaces.find((w) => w.id === workspaceId);
  const cfg = snapshot?.workspace?.config ?? activeWs?.config ?? {};
  const visionCfg = cfg.tokenManagement?.vision ?? {};
  const localGateVal = visionCfg.localQualityGate ?? visionCfg.local_quality_gate ?? 'shadow';
  const uncertainVal =
    visionCfg.uncertainAction ?? visionCfg.uncertain_action ?? 'vision_or_manual_review';
  const cacheEnabledVal = visionCfg.cacheEnabled ?? visionCfg.cache_enabled ?? true;
  const maxDimVal = visionCfg.maxInferenceDim ?? visionCfg.max_inference_dim ?? 1024;
  const jpegQualityVal =
    visionCfg.inferenceJpegQuality ?? visionCfg.inference_jpeg_quality ?? 85;

  const env = snapshot?.workspace?.envStatus ?? activeWs?.envStatus;
  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const triageItems = snapshot?.triageItems ?? [];
  const isDshBusy = busy || Boolean(snapshot?.dshSession?.busy);
  const currentStage = String(snapshot?.activeRun?.stage ?? 'CHƯA CÓ RUN');

  const roboflowUrl =
    cfg.roboflow?.workspaceId && cfg.roboflow?.projectId
      ? `https://app.roboflow.com/${encodeURIComponent(cfg.roboflow.workspaceId)}/${encodeURIComponent(cfg.roboflow.projectId)}`
      : null;

  const triageCounts = useMemo(() => {
    let kept = 0;
    let borderline = 0;
    let rejected = 0;
    for (const item of triageItems) {
      if (item.decision === 'KEPT') kept++;
      else if (item.decision === 'BORDERLINE') borderline++;
      else if (item.decision === 'REJECTED') rejected++;
    }
    return { total: triageItems.length, kept, borderline, rejected };
  }, [triageItems]);

  const filteredTriage = useMemo(() => {
    if (triageFilter === 'ALL') return triageItems;
    return triageItems.filter((i) => i.decision === triageFilter);
  }, [triageItems, triageFilter]);

  const baselineMetrics = snapshot?.evaluations?.baseline?.metrics;
  const candidateMetrics = snapshot?.evaluations?.candidate?.metrics;
  const comparison = snapshot?.evaluations?.comparison;
  const reportPaths = snapshot?.evaluations?.reportPaths;

  // Derive real stage completion states strictly from verified snapshot evidence (no false positives)
  const stageStates = useMemo(() => {
    const events = snapshot?.events ?? [];
    const hasVerifiedRoboflowUpload = events.some((ev) => {
      if (ev.type !== 'TOOL_RESULT') return false;
      const d = (ev.data ?? {}) as Record<string, any>;
      if (d.tool !== 'roboflow_upload') return false;
      const uploaded = Number(
        d.uploadedCount ??
          d.uploaded ??
          d.successCount ??
          (Array.isArray(d.uploadedPaths) ? d.uploadedPaths.length : 0) ??
          0,
      );
      return uploaded > 0;
    });
    const hasTrainingCompleted = events.some((ev) => {
      if (ev.type !== 'TOOL_RESULT') return false;
      const d = (ev.data ?? {}) as Record<string, any>;
      return (
        d.tool === 'start_training' &&
        (d.status === 'COMPLETED' || Boolean(d.candidatePath))
      );
    });
    const hasEvalDone =
      Boolean(comparison) || (Boolean(baselineMetrics) && Boolean(candidateMetrics));

    const hasRealImages = triageCounts.kept > 0 || triageCounts.total > 0;
    const syncDone =
      hasVerifiedRoboflowUpload || (SYNC_DONE_STAGES.has(currentStage) && hasRealImages);
    const trainDone =
      hasTrainingCompleted || TRAIN_DONE_STAGES.has(currentStage) || Boolean(candidateMetrics);

    const syncState: 'running' | 'done' | 'idle' =
      busyAction === 'sync-drive' || busyAction === 'upload-images'
        ? 'running'
        : syncDone
          ? 'done'
          : 'idle';

    const trainState: 'running' | 'waiting' | 'done' | 'idle' =
      busyAction === 'train-ai' || (currentStage === 'TRAINING' && !trainDone)
        ? 'running'
        : trainDone
          ? 'done'
          : pendingApprovals.length > 0 || currentStage === 'WAITING_TRAIN_APPROVAL'
            ? 'waiting'
            : 'idle';

    const evalState: 'running' | 'done' | 'idle' =
      busyAction === 'compare' || (currentStage === 'EVALUATING' && !hasEvalDone)
        ? 'running'
        : hasEvalDone
          ? 'done'
          : 'idle';

    return { sync: syncState, train: trainState, evaluate: evalState };
  }, [
    snapshot?.events,
    currentStage,
    busyAction,
    pendingApprovals.length,
    comparison,
    baselineMetrics,
    candidateMetrics,
    triageCounts.kept,
    triageCounts.total,
  ]);

  // Also derive skipped duplicates from latest scan_images / roboflow_upload tool results in snapshot
  const eventDuplicates = useMemo(() => {
    const events = snapshot?.events ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (!ev || ev.type !== 'TOOL_RESULT') continue;
      const d = (ev.data ?? {}) as Record<string, any>;
      if (d.tool === 'scan_images' || d.tool === 'roboflow_upload') {
        const dupCount = Number(
          d.duplicateCount ??
            d.duplicatesCount ??
            d.skippedCount ??
            (Array.isArray(d.duplicates) ? d.duplicates.length : 0) ??
            0,
        );
        if (dupCount > 0) {
          return {
            count: dupCount,
            source: d.tool === 'scan_images' ? 'Quét ảnh (SHA-256)' : 'Roboflow',
            files: undefined as string[] | undefined,
          };
        }
      }
    }
    return null;
  }, [snapshot?.events]);

  const activeDuplicateInfo = duplicateSummary ?? eventDuplicates;
  const isTrainingStage = isDshBusy || stageStates.train === 'running';

  const visibleFeed = useMemo(() => {
    if (showRawLogs) return feed;
    return feed.filter(
      (item) => item.kind !== 'tool_call' && item.kind !== 'tool_result',
    );
  }, [feed, showRawLogs]);

  // --- MAIN WORKFLOW HANDLERS ---

  const handleSyncDrive = () => {
    if (!workspaceId) return;
    appendFeed(
      'user',
      'Bước 1 · Sync Drive → Roboflow (Tốc độ cao)',
      'Chạy trực tiếp: drive_download → scan_images → process_images → vision_triage → roboflow_upload.',
    );
    void executeTask('sync-drive', 'Sync Drive', async () => {
      const res = await postWs('sync-drive');
      const downloaded = Number(res?.downloaded ?? 0);
      const duplicates = Number(res?.duplicates ?? 0);
      const kept = Number(res?.triage?.keptCount ?? 0);
      const border = Number(res?.triage?.borderlineCount ?? 0);
      const rej = Number(res?.triage?.rejectedCount ?? 0);
      const rfUploaded = Number(
        res?.roboflow?.uploadedCount ??
          res?.roboflow?.uploaded ??
          res?.roboflow?.successCount ??
          0,
      );

      if (duplicates > 0) {
        setDuplicateSummary({ count: duplicates, source: 'Google Drive' });
      } else {
        setDuplicateSummary(null);
      }

      const dupText = duplicates > 0 ? ` · Bỏ qua ${duplicates} ảnh trùng` : '';
      const summaryLines = [
        `• Drive: tải ${downloaded} ảnh mới (tổng ${res?.totalListed ?? 0} file trên Drive${dupText})`,
        `• Vision Triage: ${kept} Đạt chuẩn / ${border} Xem lại / ${rej} Loại bỏ`,
        `• Roboflow Upload: ${rfUploaded} ảnh đẩy lên thành công`,
      ].join('\n');
      appendFeed('assistant', 'Data Agent · Hoàn tất Sync Drive', summaryLines);

      setNotice({
        kind: downloaded === 0 && duplicates > 0 ? 'warning' : 'success',
        text:
          downloaded === 0 && duplicates > 0
            ? `Đã bỏ qua ${duplicates} ảnh bị trùng trên Google Drive (không có ảnh mới).`
            : `Hoàn thành Bước 1! Đã tải ${downloaded} ảnh mới${dupText}, giữ lại ${kept} ảnh đạt chuẩn và đẩy lên Roboflow (${rfUploaded} ảnh). Hãy lên Roboflow vẽ bbox + tạo Version mới rồi bấm "Train AI".`,
      });
      return res;
    });
  };

  const handleUploadImages = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !workspaceId) return;
    const form = new FormData();
    for (let i = 0; i < files.length; i++) form.append('files', files[i]!);
    const count = files.length;
    e.target.value = '';
    appendFeed('user', 'Upload ảnh Local', `Tải lên ${count} ảnh vào images/incoming/upload/`);
    void executeTask('upload-images', `Upload ${count} ảnh`, async () => {
      const res = await postWs('upload', form);
      const uploaded = Number(res?.uploaded ?? 0);
      const skipped: string[] = Array.isArray(res?.skippedDuplicates)
        ? res.skippedDuplicates.map(String)
        : [];
      if (skipped.length > 0) {
        setDuplicateSummary({ count: skipped.length, source: 'Upload Local', files: skipped });
        appendFeed(
          'system',
          `Bỏ qua ${skipped.length} ảnh bị trùng (SHA-256)`,
          skipped.join(', '),
        );
      } else {
        setDuplicateSummary(null);
      }

      if (uploaded === 0 && skipped.length > 0) {
        const preview = skipped.slice(0, 4).join(', ') + (skipped.length > 4 ? '...' : '');
        setNotice({
          kind: 'warning',
          text: `Toàn bộ ${skipped.length} ảnh tải lên đều bị trùng nên đã bỏ qua: ${preview}`,
        });
      } else if (skipped.length > 0) {
        const preview = skipped.slice(0, 3).join(', ') + (skipped.length > 3 ? '...' : '');
        setNotice({
          kind: 'warning',
          text: `Đã tải lên ${uploaded} ảnh mới và bỏ qua ${skipped.length} ảnh bị trùng (${preview}). Đang gửi ảnh mới sang DSH xử lý.`,
        });
      } else {
        setNotice({
          kind: 'info',
          text: `Đã tải lên ${uploaded} ảnh local và gửi sang DSH xử lý (scan → process → triage).`,
        });
      }
      return res;
    });
  };

  const handleTrainAi = () => {
    if (!workspaceId) return;
    appendFeed(
      'user',
      'Bước 2 · Train AI (Tốc độ cao)',
      'Chạy trực tiếp: export_yolo(latest) → audit_dataset → probe_hardware.',
    );
    void executeTask('train-ai', 'Train AI', async () => {
      const res = await postWs('prepare-train', {
        ...(snapshot?.activeRun?.runId ? { runId: snapshot.activeRun.runId } : {}),
      });
      const hw = res?.hardware?.summary ?? res?.hardware ?? {};
      const gpuName = hw?.gpus?.[0]?.name ?? 'CPU';
      const vramMb = hw?.gpus?.[0]?.vramMb ?? 0;

      if (res?.status === 'AUDIT_FAILED') {
        const findings = Array.isArray(res?.audit?.findings)
          ? res.audit.findings.map((f: any) => `- [${f.severity}] ${f.code}: ${f.message}`).join('\n')
          : 'Dataset chưa đạt kiểm toán.';
        appendFeed('error', 'Trainer Agent · Audit Dataset Fail', findings);
        setNotice({
          kind: 'error',
          text: `Dataset ${res?.datasetPath ?? ''} chưa đạt chuẩn audit. Xem chi tiết trong Nhật ký.`,
        });
        return res;
      }

      const gpuText = `${hw?.status ?? 'READY'} (${gpuName}${vramMb ? `, ${vramMb} MB VRAM` : ''})`;
      appendFeed(
        'assistant',
        'Trainer Agent · Sẵn sàng phê duyệt Train',
        [
          `• Dataset: ${res?.datasetPath ?? '—'} (audit passed: true)`,
          `• Phần cứng: ${gpuText}`,
          '• Đang mở hộp thoại Xác nhận Train...',
        ].join('\n'),
      );
      if (res?.proposal) {
        const key = res.proposal.id ?? 'pending';
        setApprovalDrafts((prev) => ({ ...prev, [key]: pretty(res.proposal.proposed ?? {}) }));
        setTrainConfirmModal({
          approval: res.proposal,
          gpuSummary: gpuText,
          datasetPath: String(res.datasetPath ?? ''),
        });
      }
      setNotice({
        kind: 'success',
        text: `Dataset ${res?.datasetPath ?? ''} đạt chuẩn & phần cứng sẵn sàng (${gpuName}). Xác nhận trong hộp thoại để bắt đầu train!`,
      });
      return res;
    });
  };

  const handleBootstrapCuda = () => {
    if (!workspaceId) return;
    setConfirmDialog({
      title: 'Cài đặt PyTorch CUDA cho NVIDIA GPU',
      message:
        'Hệ thống sẽ chạy bootstrap_python_env(profile="gpu", force=true) để cài cặp PyTorch/Torchvision hỗ trợ CUDA. Quá trình có thể mất vài phút.',
      confirmLabel: 'Xác nhận cài CUDA',
      tone: 'amber',
      onConfirm: () => {
        appendFeed(
          'user',
          'Cài đặt CUDA GPU',
          'bootstrap_python_env({ confirm: true, profile: "gpu", force: true })',
        );
        void executeTask('cuda', 'Cài đặt CUDA GPU', () =>
          postWs('chat', {
            message: FLOW_PROMPTS.bootstrapCudaGpu(),
            ...(snapshot?.activeRun?.runId ? { runId: snapshot.activeRun.runId } : {}),
          }),
        );
      },
    });
  };

  const handleStop = () => {
    if (!workspaceId) return;
    postWs('stop', { runId: snapshot?.activeRun?.runId })
      .then((res) => {
        appendFeed('system', 'Đã gửi lệnh Dừng Train / DSH', pretty(res));
        setNotice({ kind: 'info', text: 'Đã gửi tín hiệu dừng tiến trình hiện tại.' });
        refreshSnapshot(workspaceId, currentRunRef.current || undefined).catch(() => {});
      })
      .catch((e) => {
        appendFeed('error', 'Lỗi khi dừng', e instanceof Error ? e.message : String(e));
      });
  };

  const handleUploadModelPt = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !workspaceId) return;
    const form = new FormData();
    form.append('model', file);
    e.target.value = '';
    appendFeed(
      'user',
      'Tải lên model .pt (Nhánh B)',
      `Đang lưu ${file.name} vào models/uploaded/...`,
    );
    void executeTask('upload-model', 'Upload model .pt', async () => {
      const res = await postWs('upload-model', form);
      if (res?.relativePath) {
        setUploadedModelPath(String(res.relativePath));
        setNotice({
          kind: 'success',
          text: `Đã lưu model tại ${res.relativePath}. Bấm "So sánh lại" để đánh giá trên Golden Test Set.`,
        });
      }
      return res;
    });
  };

  const handleCompareModels = () => {
    if (!workspaceId) return;
    const isBranchB = Boolean(uploadedModelPath.trim());
    appendFeed(
      'user',
      isBranchB
        ? 'Bước 3 · So sánh lại (Nhánh B · Tốc độ cao)'
        : 'Bước 3 · Đánh giá Golden Set (Nhánh A · Tốc độ cao)',
      isBranchB
        ? `Chạy trực tiếp: eval_golden_set(both) → compare_models → generate_report với ${uploadedModelPath.trim()}`
        : 'Chạy trực tiếp: eval_golden_set(both) → compare_models → generate_report với models/production/best.pt',
    );
    void executeTask('compare', 'So sánh Model', async () => {
      const res = await postWs('evaluate', {
        ...(snapshot?.activeRun?.runId ? { runId: snapshot.activeRun.runId } : {}),
        ...(isBranchB ? { uploadedModelPath: uploadedModelPath.trim() } : {}),
      });
      const rec = String(res?.comparison?.recommendation ?? 'DONE');
      appendFeed(
        'assistant',
        'Evaluator Agent · Hoàn tất so sánh Golden Set',
        [
          `• Baseline (Cũ): ${res?.baselineModelPath ?? '—'}`,
          `• Candidate (Mới): ${res?.candidateModelPath ?? '—'}`,
          `• Khuyến nghị: ${rec}`,
        ].join('\n'),
      );
      setNotice({
        kind: 'success',
        text: `Hoàn tất so sánh Golden Test Set! Khuyến nghị: ${rec}. Xem chi tiết ở Bảng kết quả bên dưới.`,
      });
      return res;
    });
  };

  const handleApprovalDecision = (approval: PendingApproval, decision: 'approve' | 'deny') => {
    const key = approval.id ?? approval.approvalId ?? 'pending';
    let proposedObj = approval.proposed;
    if (decision === 'approve') {
      const draft = approvalDrafts[key];
      if (draft && draft.trim()) {
        try {
          proposedObj = JSON.parse(draft);
        } catch (err) {
          setNotice({
            kind: 'error',
            text: `JSON cấu hình phê duyệt không hợp lệ: ${(err as Error).message}`,
          });
          return;
        }
      }
    }
    const label =
      decision === 'approve'
        ? approval.action === 'retry-training'
          ? 'Xác nhận Retry Train'
          : 'Xác nhận Train'
        : 'Từ chối yêu cầu';

    setTrainConfirmModal(null);
    appendFeed('user', `${label} · ${approval.action}`, pretty(proposedObj));
    void executeTask('approval', label, async () => {
      const res = await api(`/api/approvals/${encodeURIComponent(key)}/decision`, 'POST', {
        workspaceId,
        runId: approval.runId,
        action: approval.action,
        proposed: proposedObj,
        decision,
      });
      if (decision === 'approve' && res?.trainResult) {
        const tr = res.trainResult;
        appendFeed(
          'assistant',
          'Trainer Agent · Huấn luyện YOLO hoàn tất',
          [
            `• Trạng thái: ${tr.status ?? 'COMPLETED'}`,
            `• Model mới: ${tr.candidatePath ?? '—'}`,
            '• Sẵn sàng sang Bước 03 để so sánh trên Golden Test Set.',
          ].join('\n'),
        );
        setNotice({
          kind: 'success',
          text: 'Huấn luyện YOLO hoàn tất! Chuyển sang Bước 03 để so sánh trên Golden Test Set.',
        });
      }
      return res;
    });
  };

  const handleSendChat = (e?: FormEvent) => {
    e?.preventDefault();
    const text = chatInput.trim();
    if (!text || !workspaceId || busy) return;
    setChatInput('');
    appendFeed('user', 'Bạn', text);
    void executeTask('chat', 'DSH Chat', () =>
      postWs('chat', {
        message: text,
        ...(snapshot?.activeRun?.runId ? { runId: snapshot.activeRun.runId } : {}),
      }),
    );
  };

  const handleChatKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendChat();
    }
  };

  const handleCreateWorkspace = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget));
    const targetId = String(form.workspaceId).trim();
    void executeTask('create-ws', `Tạo Workspace ${targetId}`, async () => {
      const created = await api('/api/workspaces', 'POST', {
        workspaceId: targetId,
        domain: String(form.domain).trim(),
        classes: String(form.classes)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        mode: form.mode === 'local' ? 'local' : 'cloud',
        driveFolderId: String(form.driveFolderId ?? '').trim() || undefined,
        roboflowWorkspaceId: String(form.roboflowWorkspaceId ?? '').trim() || undefined,
        roboflowProjectId: String(form.roboflowProjectId ?? '').trim() || undefined,
        automationEnabled: false,
      });
      await loadAll(targetId);
      setShowCreateModal(false);
      if (form.setup) {
        const profile = form.profile === 'core' ? 'core' : 'full';
        const boot = await api(workspaceRoute(targetId, 'bootstrap'), 'POST', {
          confirm: true,
          profile,
        });
        setNotice({
          kind: 'success',
          text: `Đã tạo workspace "${targetId}" và khởi tạo môi trường Python (${profile}).`,
        });
        return { created, bootstrap: boot };
      }
      setNotice({ kind: 'success', text: `Đã tạo workspace "${targetId}" thành công.` });
      return created;
    });
  };

  const handleSaveConfig = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const classesList = String(fd.get('classes') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const payload = {
      mode: fd.get('mode') === 'local' ? 'local' : 'cloud',
      automationEnabled: fd.get('automationEnabled') === 'on',
      driveFolderId: String(fd.get('driveFolderId') ?? ''),
      roboflowWorkspaceId: String(fd.get('roboflowWorkspaceId') ?? ''),
      roboflowProjectId: String(fd.get('roboflowProjectId') ?? ''),
      ...(classesList.length > 0 ? { classes: classesList } : {}),
      minSamplesPerClass: Math.max(0, Number(fd.get('minSamplesPerClass') ?? 10) || 0),
      negativeImagesAllowed: fd.get('negativeImagesAllowed') === 'on',
      training: {
        allowCpu: fd.get('allowCpu') === 'on',
        maxEpochs: Math.max(1, Number(fd.get('maxEpochs') ?? 5) || 5),
        maxBatch: Math.max(1, Number(fd.get('maxBatch') ?? 16) || 16),
        maxImageSize: Math.max(64, Number(fd.get('maxImageSize') ?? 640) || 640),
      },
      tokenManagement: {
        enabled: true,
        vision: {
          local_quality_gate: String(fd.get('localQualityGate') ?? 'enabled'),
          uncertain_action: String(fd.get('uncertainAction') ?? 'vision_or_manual_review'),
          cache_enabled: fd.get('cacheEnabled') === 'on',
          max_inference_dim: Math.max(128, Number(fd.get('maxInferenceDim') ?? 512) || 512),
          inference_jpeg_quality: Math.min(
            100,
            Math.max(30, Number(fd.get('inferenceJpegQuality') ?? 70) || 70),
          ),
        },
      },
      agentsMd: String(fd.get('agentsMd') ?? ''),
    };

    void executeTask('save-config', 'Lưu cấu hình', async () => {
      const res = await api(workspaceRoute(workspaceId, 'config'), 'PATCH', payload);
      setShowConfigModal(false);
      await loadAll(workspaceId);
      setNotice({
        kind: 'success',
        text: 'Đã lưu config.yaml thành công! Cấu hình mới có hiệu lực ngay, không cần khởi động lại.',
      });
      return res;
    });
  };

  return (
    <div className="studio-shell">
      {/* Hidden file pickers */}
      <input
        ref={imageInputRef}
        type="file"
        multiple
        accept="image/*"
        style={{ display: 'none' }}
        onChange={handleUploadImages}
      />
      <input
        ref={modelInputRef}
        type="file"
        accept=".pt"
        style={{ display: 'none' }}
        onChange={handleUploadModelPt}
      />

      {/* BLOCK 0: TOP STUDIO HEADER */}
      <header className="studio-header">
        <div className="header-left">
          <div className="brand-block">
            <div className="brand-badge">
              <Layers size={18} strokeWidth={2.2} />
            </div>
            <div>
              <div className="brand-name">MLOps Studio</div>
              <div className="brand-tag">Vision Pipeline · Single-Screen</div>
            </div>
          </div>

          <div className="header-sep" />

          <div className="control-pair">
            <span className="field-tag">Workspace</span>
            <select
              className="studio-select"
              disabled={busy}
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
            >
              <option value="">Chọn workspace...</option>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.id} ({w.config?.mode ?? 'local'})
                </option>
              ))}
            </select>
            <button
              className="btn btn-outline btn-sm"
              disabled={busy}
              onClick={() => setShowCreateModal(true)}
            >
              <Plus size={14} /> Tạo mới
            </button>
          </div>

          {workspaceId && (
            <div className="control-pair">
              <span className="field-tag">Run</span>
              <select
                className="studio-select select-run"
                value={selectedRunId || snapshot?.activeRun?.runId || ''}
                onChange={(e) => {
                  const nextRun = e.target.value;
                  setSelectedRunId(nextRun);
                  refreshSnapshot(workspaceId, nextRun || undefined).catch(() => {});
                }}
              >
                {!snapshot?.runs?.length && <option value="">Tự tạo khi chạy</option>}
                {(snapshot?.runs ?? []).map((r) => (
                  <option key={r.runId} value={r.runId}>
                    {r.runId} · {r.stage ?? 'ACTIVE'}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="header-right">
          {env && (
            <div className="cred-group" title="Trạng thái khóa kết nối từ .env">
              <span className={`cred-chip ${env.hasDriveCreds ? 'is-ok' : 'is-miss'}`}>
                {env.hasDriveCreds ? <CheckCircle2 size={12} /> : <AlertCircle size={12} />} Drive
              </span>
              <span className={`cred-chip ${env.hasGeminiKey ? 'is-ok' : 'is-miss'}`}>
                {env.hasGeminiKey ? <CheckCircle2 size={12} /> : <AlertCircle size={12} />} Gemini
              </span>
              <span className={`cred-chip ${env.hasRoboflowKey ? 'is-ok' : 'is-miss'}`}>
                {env.hasRoboflowKey ? <CheckCircle2 size={12} /> : <AlertCircle size={12} />}{' '}
                Roboflow
              </span>
            </div>
          )}

          <span className={`status-chip ${health?.dsh?.verified ? 'ok' : 'warn'}`}>
            <span className="dot" />
            {health?.dsh?.verified ? 'DSH Sẵn sàng' : 'DSH Chưa kết nối'}
          </span>

          <span className={`status-chip ${connected ? 'live' : 'off'}`}>
            {connected ? 'Live' : 'Offline'}
          </span>

          {workspaceId && (
            <>
              <button
                className="btn btn-outline btn-sm"
                onClick={() => setShowConfigModal(true)}
                title="Cấu hình config.yaml (Tốc độ Triage, Training, Drive, Roboflow, AGENTS.md)"
              >
                <Settings2 size={14} /> Cấu hình
              </button>
              <button
                className="btn btn-outline btn-icon-only"
                disabled={busy}
                onClick={() => void executeTask('refresh', 'Làm mới', () => loadAll(workspaceId))}
                title="Làm mới dữ liệu"
              >
                <RefreshCw size={14} className={busyAction === 'refresh' ? 'spin' : ''} />
              </button>
              {isTrainingStage && (
                <button className="btn btn-danger btn-sm" onClick={handleStop}>
                  <Square size={13} fill="currentColor" /> Dừng Train
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {/* MAIN BENTO CANVAS */}
      <main className="studio-canvas">
        {/* CONTEXTUAL NOTICE BANNER */}
        {notice && (
          <div className={`notice-strip notice-${notice.kind}`}>
            <div className="notice-content">
              {notice.kind === 'error' || notice.kind === 'warning' ? (
                <AlertCircle size={17} />
              ) : (
                <CheckCircle2 size={17} />
              )}
              <span>{notice.text}</span>
            </div>
            <div className="notice-actions">
              {notice.kind === 'success' && roboflowUrl && (
                <a
                  className="btn btn-outline btn-sm"
                  href={roboflowUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  <ExternalLink size={13} /> Mở Roboflow Web
                </a>
              )}
              <button className="icon-close" onClick={() => setNotice(null)}>
                <X size={15} />
              </button>
            </div>
          </div>
        )}

        {!workspaceId ? (
          <section className="welcome-block">
            <div className="welcome-icon">
              <FolderOpen size={30} strokeWidth={1.8} />
            </div>
            <h1>Bắt đầu với MLOps Studio</h1>
            <p>
              Tạo workspace đầu tiên để kết nối Google Drive, lọc ảnh AI, đẩy lên Roboflow, huấn
              luyện YOLO có kiểm duyệt phần cứng và so sánh trên Golden Test Set.
            </p>
            <button className="btn btn-emerald" onClick={() => setShowCreateModal(true)}>
              <Plus size={16} /> Tạo Workspace đầu tiên
            </button>
          </section>
        ) : (
          <>
            {/* PIPELINE PROGRESS TRACKER BAR */}
            <section className="progress-tracker" aria-label="Tiến độ pipeline">
              <div className={`tracker-step ts-${stageStates.sync}`}>
                <div className="tracker-circle">
                  {stageStates.sync === 'done' ? (
                    <Check size={15} strokeWidth={3} />
                  ) : stageStates.sync === 'running' ? (
                    <Loader2 size={15} className="spin" />
                  ) : (
                    '1'
                  )}
                </div>
                <div>
                  <div className="tracker-title">Dữ liệu &amp; Roboflow</div>
                  <div className="tracker-sub">
                    {stageStates.sync === 'done'
                      ? 'Đã đẩy lên Roboflow'
                      : stageStates.sync === 'running'
                        ? 'Đang đồng bộ & lọc ảnh...'
                        : 'Chờ Sync Drive'}
                  </div>
                </div>
              </div>

              <div className={`tracker-line ${stageStates.sync === 'done' ? 'line-done' : ''}`} />

              <div className={`tracker-step ts-${stageStates.train}`}>
                <div className="tracker-circle">
                  {stageStates.train === 'done' ? (
                    <Check size={15} strokeWidth={3} />
                  ) : stageStates.train === 'running' ? (
                    <Loader2 size={15} className="spin" />
                  ) : stageStates.train === 'waiting' ? (
                    <Clock size={14} />
                  ) : (
                    '2'
                  )}
                </div>
                <div>
                  <div className="tracker-title">Huấn luyện YOLO</div>
                  <div className="tracker-sub">
                    {stageStates.train === 'done'
                      ? 'Đã train xong best.pt'
                      : stageStates.train === 'waiting'
                        ? 'Chờ bấm Xác nhận Train'
                        : stageStates.train === 'running'
                          ? 'Đang kiểm tra / training...'
                          : stageStates.sync === 'done'
                            ? 'Sẵn sàng Train AI'
                            : 'Chưa chạy'}
                  </div>
                </div>
              </div>

              <div className={`tracker-line ${stageStates.train === 'done' ? 'line-done' : ''}`} />

              <div className={`tracker-step ts-${stageStates.evaluate}`}>
                <div className="tracker-circle">
                  {stageStates.evaluate === 'done' ? (
                    <Check size={15} strokeWidth={3} />
                  ) : stageStates.evaluate === 'running' ? (
                    <Loader2 size={15} className="spin" />
                  ) : (
                    '3'
                  )}
                </div>
                <div>
                  <div className="tracker-title">Đánh giá &amp; So sánh</div>
                  <div className="tracker-sub">
                    {stageStates.evaluate === 'done'
                      ? comparison?.recommendation
                        ? `Xong · ${String(comparison.recommendation)}`
                        : 'Đã hoàn thành đánh giá'
                      : stageStates.evaluate === 'running'
                        ? 'Đang chấm Golden Set...'
                        : stageStates.train === 'done'
                          ? 'Sẵn sàng So sánh'
                          : 'Chưa đánh giá'}
                  </div>
                </div>
              </div>
            </section>

            {/* ROW 1: 3 DISTINCT PIPELINE ACTION BLOCKS WITH COMPLETION STATES */}
            <section className="workflow-row">
              {/* BLOCK 1: SYNC DRIVE -> ROBOFLOW */}
              <article
                className={`bento-block ${
                  stageStates.sync === 'done'
                    ? 'block-done'
                    : stageStates.sync === 'running'
                      ? 'block-running'
                      : ''
                }`}
              >
                <div
                  className={`block-band ${
                    stageStates.sync === 'done' ? 'band-done' : 'band-mint'
                  }`}
                >
                  <div className="band-title">
                    <span
                      className={`step-pill ${
                        stageStates.sync === 'done' ? 'pill-done' : 'pill-mint'
                      }`}
                    >
                      {stageStates.sync === 'done' ? <Check size={12} strokeWidth={3} /> : '01'}
                    </span>
                    <CloudDownload size={17} />
                    <span>Dữ liệu &amp; Roboflow</span>
                  </div>
                  {stageStates.sync === 'done' ? (
                    <span className="done-badge">
                      <CheckCircle2 size={12} /> Hoàn thành
                    </span>
                  ) : stageStates.sync === 'running' ? (
                    <span className="running-chip">
                      <Loader2 size={12} className="spin" /> Đang chạy
                    </span>
                  ) : (
                    <span className="band-meta">
                      {snapshot?.workspace?.manifestCount ?? 0} ảnh manifest
                    </span>
                  )}
                </div>

                <div className="block-body">
                  {stageStates.sync === 'done' && (
                    <div className="done-callout">
                      <CheckCircle2 size={15} />
                      <span>
                        Đã đồng bộ &amp; đẩy ảnh lên Roboflow. Vẽ bbox + tạo Version mới rồi bấm{' '}
                        <strong>Train AI</strong> ở Bước 02.
                      </span>
                    </div>
                  )}

                  {activeDuplicateInfo && activeDuplicateInfo.count > 0 && (
                    <div
                      className="dup-callout"
                      title={
                        activeDuplicateInfo.files?.length
                          ? `Ảnh trùng: ${activeDuplicateInfo.files.join(', ')}`
                          : undefined
                      }
                    >
                      <AlertCircle size={15} />
                      <span>
                        Đã bỏ qua <strong>{activeDuplicateInfo.count} ảnh bị trùng</strong> (
                        {activeDuplicateInfo.source})
                        {activeDuplicateInfo.files?.length
                          ? `: ${activeDuplicateInfo.files.slice(0, 3).join(', ')}${
                              activeDuplicateInfo.files.length > 3 ? '...' : ''
                            }`
                          : '.'}
                      </span>
                    </div>
                  )}

                  <div className="flow-trail">
                    <span>Drive</span>
                    <ArrowRight size={12} />
                    <span>Triage ({localGateVal === 'enabled' ? 'Nhanh' : localGateVal})</span>
                    <ArrowRight size={12} />
                    <span>Roboflow</span>
                  </div>

                  <div className="mini-stats">
                    <div className="mini-stat stat-kept">
                      <span className="stat-num">{triageCounts.kept}</span>
                      <span className="stat-lbl">Đạt chuẩn</span>
                    </div>
                    <div className="mini-stat stat-border">
                      <span className="stat-num">{triageCounts.borderline}</span>
                      <span className="stat-lbl">Cần xem lại</span>
                    </div>
                    <div className="mini-stat stat-rej">
                      <span className="stat-num">{triageCounts.rejected}</span>
                      <span className="stat-lbl">Loại bỏ</span>
                    </div>
                  </div>

                  <div className="block-actions">
                    <button
                      className="btn btn-emerald btn-full"
                      disabled={busy}
                      onClick={handleSyncDrive}
                    >
                      {busyAction === 'sync-drive' ? (
                        <Loader2 size={16} className="spin" />
                      ) : (
                        <CloudDownload size={16} />
                      )}
                      {stageStates.sync === 'done'
                        ? 'Sync Drive lại (cập nhật ảnh mới)'
                        : 'Sync Drive → Roboflow'}
                    </button>
                    <div className="secondary-row">
                      <button
                        className="btn btn-outline btn-sm"
                        disabled={busy}
                        onClick={() => imageInputRef.current?.click()}
                      >
                        <ImagePlus size={14} /> Upload ảnh Local
                      </button>
                      {roboflowUrl ? (
                        <a
                          className="btn btn-outline btn-sm"
                          href={roboflowUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <ExternalLink size={14} /> Mở Roboflow
                        </a>
                      ) : (
                        <button
                          className="btn btn-outline btn-sm"
                          onClick={() => setShowConfigModal(true)}
                        >
                          <Settings2 size={14} /> Gắn Roboflow
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </article>

              {/* BLOCK 2: TRAIN AI */}
              <article
                className={`bento-block ${
                  stageStates.train === 'done'
                    ? 'block-done'
                    : stageStates.train === 'waiting'
                      ? 'block-waiting'
                      : stageStates.train === 'running'
                        ? 'block-running'
                        : stageStates.sync === 'done'
                          ? 'block-next'
                          : ''
                }`}
              >
                <div
                  className={`block-band ${
                    stageStates.train === 'done' ? 'band-done' : 'band-peach'
                  }`}
                >
                  <div className="band-title">
                    <span
                      className={`step-pill ${
                        stageStates.train === 'done' ? 'pill-done' : 'pill-peach'
                      }`}
                    >
                      {stageStates.train === 'done' ? <Check size={12} strokeWidth={3} /> : '02'}
                    </span>
                    <Cpu size={17} />
                    <span>Huấn luyện AI (YOLO)</span>
                  </div>
                  {stageStates.train === 'done' ? (
                    <span className="done-badge">
                      <CheckCircle2 size={12} /> Đã train xong
                    </span>
                  ) : stageStates.train === 'waiting' ? (
                    <span className="waiting-badge">
                      <Clock size={12} /> Chờ xác nhận
                    </span>
                  ) : stageStates.train === 'running' ? (
                    <span className="running-chip">
                      <Loader2 size={12} className="spin" /> Đang chạy
                    </span>
                  ) : stageStates.sync === 'done' ? (
                    <span className="next-badge">Bước tiếp theo</span>
                  ) : (
                    <span className="stage-tag">{currentStage}</span>
                  )}
                </div>

                <div className="block-body">
                  {stageStates.train === 'done' && (
                    <div className="done-callout">
                      <CheckCircle2 size={15} />
                      <span>
                        Huấn luyện hoàn tất và đã lưu <code>best.pt</code>. Chuyển sang Bước 03 để
                        đánh giá &amp; so sánh model.
                      </span>
                    </div>
                  )}

                  <div className="flow-trail">
                    <span>Export Latest</span>
                    <ArrowRight size={12} />
                    <span>Audit</span>
                    <ArrowRight size={12} />
                    <span>Hardware</span>
                    <ArrowRight size={12} />
                    <span>Train</span>
                  </div>

                  <div className="spec-grid">
                    <div className="spec-item">
                      <span className="spec-k">Giới hạn Epochs</span>
                      <span className="spec-v">{cfg.training?.maxEpochs ?? 5}</span>
                    </div>
                    <div className="spec-item">
                      <span className="spec-k">Max Batch / Img</span>
                      <span className="spec-v">
                        {cfg.training?.maxBatch ?? 16} · {cfg.training?.maxImageSize ?? 640}px
                      </span>
                    </div>
                    <div className="spec-item">
                      <span className="spec-k">Classes</span>
                      <span className="spec-v">{cfg.classes?.length ?? 0} nhãn</span>
                    </div>
                    <div className="spec-item">
                      <span className="spec-k">Self-Heal OOM</span>
                      <span className="spec-v">Tối đa {cfg.training?.maxRetries ?? 2} lần</span>
                    </div>
                  </div>

                  <div className="block-actions">
                    {pendingApprovals.length > 0 ? (
                      <>
                        <details className="inline-approval-json">
                          <summary>
                            <ShieldAlert size={13} /> Xem / sửa JSON cấu hình duyệt
                          </summary>
                          <textarea
                            className="code-editor"
                            rows={5}
                            spellCheck={false}
                            value={
                              approvalDrafts[
                                pendingApprovals[0]!.id ??
                                  pendingApprovals[0]!.approvalId ??
                                  'pending'
                              ] ?? pretty(pendingApprovals[0]!.proposed ?? {})
                            }
                            onChange={(e) => {
                              const k =
                                pendingApprovals[0]!.id ??
                                pendingApprovals[0]!.approvalId ??
                                'pending';
                              setApprovalDrafts((prev) => ({ ...prev, [k]: e.target.value }));
                            }}
                          />
                        </details>
                        <div className="secondary-row">
                          <button
                            className="btn btn-amber"
                            style={{ flex: 2 }}
                            disabled={busy}
                            onClick={() =>
                              setTrainConfirmModal({
                                approval: pendingApprovals[0]!,
                                datasetPath: String(
                                  pendingApprovals[0]!.proposed?.datasetPath ?? '',
                                ),
                              })
                            }
                          >
                            <CheckCircle2 size={15} />
                            {pendingApprovals[0]!.action === 'retry-training'
                              ? 'Xác nhận Retry Train'
                              : 'Xác nhận Train ngay'}
                          </button>
                          <button
                            className="btn btn-outline btn-sm"
                            style={{ flex: 1 }}
                            disabled={busy}
                            onClick={() =>
                              setConfirmDialog({
                                title: 'Từ chối yêu cầu Train?',
                                message: `Bạn chắc chắn muốn từ chối "${pendingApprovals[0]!.action}" cho run ${pendingApprovals[0]!.runId}?`,
                                confirmLabel: 'Từ chối',
                                tone: 'danger',
                                onConfirm: () =>
                                  handleApprovalDecision(pendingApprovals[0]!, 'deny'),
                              })
                            }
                          >
                            <X size={14} /> Từ chối
                          </button>
                        </div>
                      </>
                    ) : (
                      <button
                        className={`btn ${stageStates.train === 'done' ? 'btn-emerald' : 'btn-tangerine'} btn-full`}
                        disabled={busy}
                        onClick={handleTrainAi}
                      >
                        {busyAction === 'train-ai' ? (
                          <Loader2 size={16} className="spin" />
                        ) : (
                          <Play size={15} fill="currentColor" />
                        )}
                        {stageStates.train === 'done' ? 'Train lại phiên bản mới' : 'Train AI'}
                      </button>
                    )}
                    <div className="secondary-row">
                      <button
                        className="btn btn-outline btn-sm"
                        disabled={busy}
                        onClick={handleBootstrapCuda}
                        title="Dùng khi probe_hardware báo TORCH_CPU_ONLY"
                      >
                        <Zap size={14} /> Cài CUDA GPU
                      </button>
                      {isTrainingStage && (
                        <button className="btn btn-danger btn-sm" onClick={handleStop}>
                          <Square size={12} fill="currentColor" /> Dừng Train
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </article>

              {/* BLOCK 3: MODEL EVALUATION & COMPARISON */}
              <article
                className={`bento-block ${
                  stageStates.evaluate === 'done'
                    ? 'block-done'
                    : stageStates.evaluate === 'running'
                      ? 'block-running'
                      : stageStates.train === 'done'
                        ? 'block-next'
                        : ''
                }`}
              >
                <div
                  className={`block-band ${
                    stageStates.evaluate === 'done' ? 'band-done' : 'band-sky'
                  }`}
                >
                  <div className="band-title">
                    <span
                      className={`step-pill ${
                        stageStates.evaluate === 'done' ? 'pill-done' : 'pill-sky'
                      }`}
                    >
                      {stageStates.evaluate === 'done' ? (
                        <Check size={12} strokeWidth={3} />
                      ) : (
                        '03'
                      )}
                    </span>
                    <Scale size={17} />
                    <span>So sánh Golden Set</span>
                  </div>
                  {stageStates.evaluate === 'done' ? (
                    <span className="done-badge">
                      <CheckCircle2 size={12} /> Hoàn thành
                    </span>
                  ) : stageStates.evaluate === 'running' ? (
                    <span className="running-chip">
                      <Loader2 size={12} className="spin" /> Đang chấm
                    </span>
                  ) : stageStates.train === 'done' ? (
                    <span className="next-badge">Bước tiếp theo</span>
                  ) : (
                    <span className="band-meta">Nhánh A / Nhánh B</span>
                  )}
                </div>

                <div className="block-body">
                  {stageStates.evaluate === 'done' && (
                    <div className="done-callout">
                      <CheckCircle2 size={15} />
                      <span>
                        Đã chấm xong Golden Test Set
                        {comparison?.recommendation
                          ? ` · Khuyến nghị: ${String(comparison.recommendation)}`
                          : ' · Xem bảng kết quả bên dưới.'}
                      </span>
                    </div>
                  )}

                  <p className="helper-copy">
                    Đã có <code>models/production/best.pt</code> sẽ tự so sánh sau train. Nếu chưa
                    có model cũ, tải lên 1 file <code>.pt</code> để đối chiếu:
                  </p>

                  <div className="upload-pt-box">
                    <div className="upload-pt-info">
                      <FileCheck2 size={15} />
                      <span className="mono-truncate">
                        {uploadedModelPath || 'Chưa chọn file .pt (dùng Nhánh A)'}
                      </span>
                    </div>
                    {uploadedModelPath && (
                      <button
                        className="icon-close"
                        title="Bỏ chọn file .pt"
                        onClick={() => setUploadedModelPath('')}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>

                  <div className="block-actions">
                    <button
                      className={`btn ${stageStates.evaluate === 'done' ? 'btn-emerald' : 'btn-cobalt'} btn-full`}
                      disabled={busy}
                      onClick={handleCompareModels}
                    >
                      {busyAction === 'compare' ? (
                        <Loader2 size={16} className="spin" />
                      ) : (
                        <Scale size={15} />
                      )}
                      {uploadedModelPath ? 'So sánh lại (Nhánh B)' : 'So sánh Model (Nhánh A)'}
                    </button>
                    <div className="secondary-row">
                      <button
                        className="btn btn-outline btn-sm btn-full"
                        disabled={busy}
                        onClick={() => modelInputRef.current?.click()}
                      >
                        <Upload size={14} /> Tải lên file model .pt
                      </button>
                    </div>
                  </div>
                </div>
              </article>
            </section>

            {/* ROW 2: TOKEN, BUDGET & OPTIMIZATION WIDGET (query_run_stats) */}
            <section className="bento-block">
              <div className="block-band band-lilac">
                <div className="band-title">
                  <Coins size={17} />
                  <span>Thống kê Token, Budget &amp; Mức Tối Ưu</span>
                </div>
                <div className="band-right">
                  <div className="scope-switch" role="group" aria-label="Phạm vi thống kê">
                    <button
                      type="button"
                      className={`scope-btn ${statsScope === 'run' ? 'active' : ''}`}
                      onClick={() => {
                        setStatsScope('run');
                        refreshStats(
                          workspaceId,
                          'run',
                          selectedRunId || snapshot?.activeRun?.runId || undefined,
                        ).catch(() => {});
                      }}
                    >
                      Run hiện tại
                    </button>
                    <button
                      type="button"
                      className={`scope-btn ${statsScope === 'workspace' ? 'active' : ''}`}
                      onClick={() => {
                        setStatsScope('workspace');
                        refreshStats(workspaceId, 'workspace').catch(() => {});
                      }}
                    >
                      Toàn Workspace
                    </button>
                  </div>
                </div>
              </div>

              <div className="block-body token-grid">
                {/* 1. BUDGET PROGRESS BAR */}
                <div className="token-card">
                  <div className="token-card-head">
                    <span className="field-tag">Ngân sách Token ({runStats?.budget?.mode ?? 'observe'})</span>
                    <span
                      className={`budget-badge bb-${String(runStats?.budget?.status ?? 'OK').toLowerCase()}`}
                    >
                      {runStats?.budget?.status ?? 'OK'}
                    </span>
                  </div>
                  <div className="budget-nums">
                    <strong className="mono">
                      {(runStats?.budget?.usedTokens ?? 0).toLocaleString()}
                    </strong>
                    <span className="budget-slash">
                      / {(runStats?.budget?.effectiveHardLimit ?? 30000).toLocaleString()} tokens
                    </span>
                    <span className="budget-pct mono">
                      {(runStats?.budget?.utilizationPct ?? 0).toFixed(1)}%
                    </span>
                  </div>
                  <div className="budget-bar-track">
                    <div
                      className={`budget-bar-fill fill-${String(runStats?.budget?.status ?? 'OK').toLowerCase()}`}
                      style={{
                        width: `${Math.min(100, Math.max(0, runStats?.budget?.utilizationPct ?? 0))}%`,
                      }}
                    />
                  </div>
                  <div className="budget-foot">
                    <span>
                      Còn lại:{' '}
                      <strong className="mono">
                        {(runStats?.budget?.remainingTokens ?? 30000).toLocaleString()}
                      </strong>
                    </span>
                    <span>
                      In: <strong className="mono">{(runStats?.tokenUsage?.actualInputTokens ?? 0).toLocaleString()}</strong> · Out:{' '}
                      <strong className="mono">{(runStats?.tokenUsage?.actualOutputTokens ?? 0).toLocaleString()}</strong>
                    </span>
                  </div>
                </div>

                {/* 2. OPTIMIZATION & AVOIDANCE RATE */}
                <div className="token-card token-card-opt">
                  <div className="token-card-head">
                    <span className="field-tag">Mức tối ưu tiết kiệm LLM</span>
                    <TrendingDown size={15} className="opt-icon" />
                  </div>
                  <div className="opt-hero">
                    <span className="opt-pct mono">
                      {(runStats?.optimization?.llmAvoidanceRatePct ?? 0).toFixed(1)}%
                    </span>
                    <span className="opt-desc">
                      tỷ lệ bước/ảnh tránh gọi LLM ({runStats?.optimization?.llmSkippedCount ?? 0} lượt bỏ qua)
                    </span>
                  </div>
                  <div className="opt-pills">
                    <div className="opt-pill">
                      <span className="opt-k">Cache ảnh</span>
                      <span className="opt-v">{runStats?.optimization?.visionCacheHits ?? 0}</span>
                    </div>
                    <div className="opt-pill">
                      <span className="opt-k">Lọc cục bộ</span>
                      <span className="opt-v">{runStats?.optimization?.localGateSkips ?? 0}</span>
                    </div>
                    <div className="opt-pill">
                      <span className="opt-k">Bước tự động</span>
                      <span className="opt-v">{runStats?.optimization?.deterministicSkips ?? 0}</span>
                    </div>
                    <div className="opt-pill">
                      <span className="opt-k">Cached Input</span>
                      <span className="opt-v">
                        {(runStats?.optimization?.cachedInputTokens ?? 0).toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 3. BREAKDOWN BY AGENT & MODEL */}
                <div className="token-card">
                  <div className="token-card-head">
                    <span className="field-tag">Chi tiết theo Agent &amp; Model</span>
                    <span className="band-meta">
                      {runStats?.tokenUsage?.totalRequests ?? 0} requests ·{' '}
                      {runStats?.tokenUsage?.coveragePct ?? 0}% actual
                    </span>
                  </div>
                  {Object.keys(runStats?.tokenUsage?.byAgent ?? {}).length === 0 &&
                  Object.keys(runStats?.tokenUsage?.byModel ?? {}).length === 0 ? (
                    <div className="breakdown-empty">
                      Chưa ghi nhận lượt gọi LLM qua plugin (ví dụ Gemini Vision Triage) trong phạm
                      vi này.
                    </div>
                  ) : (
                    <table className="breakdown-table">
                      <thead>
                        <tr>
                          <th>Agent / Model</th>
                          <th>Req</th>
                          <th>Actual</th>
                        </tr>
                      </thead>
                      <tbody>
                        {Object.entries(runStats?.tokenUsage?.byAgent ?? {}).map(([name, b]) => (
                          <tr key={`a-${name}`}>
                            <td className="mono">{name}</td>
                            <td className="mono">{b.requests}</td>
                            <td className="mono">{(b.actualTokens ?? 0).toLocaleString()}</td>
                          </tr>
                        ))}
                        {Object.entries(runStats?.tokenUsage?.byModel ?? {}).map(([name, b]) => (
                          <tr key={`m-${name}`}>
                            <td className="mono">{name}</td>
                            <td className="mono">{b.requests}</td>
                            <td className="mono">{(b.actualTokens ?? 0).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </section>

            {/* ROW 3: 2-COLUMN EVIDENCE & ACTIVITY BENTO */}
            <section className="bento-split">
              {/* LEFT COLUMN: EVALUATION TABLE + TRIAGE GALLERY */}
              <div className="split-col">
                {/* BLOCK 4: EVALUATION RESULTS */}
                <article
                  className={`bento-block ${stageStates.evaluate === 'done' ? 'block-done-soft' : ''}`}
                >
                  <div className="block-band band-neutral">
                    <div className="band-title">
                      <BarChart3 size={17} />
                      <span>Bảng kết quả So sánh Model</span>
                    </div>
                    {comparison?.recommendation ? (
                      <span
                        className={`verdict-pill ${
                          String(comparison.recommendation).includes('PROMOTE')
                            ? 'v-promote'
                            : 'v-keep'
                        }`}
                      >
                        {String(comparison.recommendation)}
                      </span>
                    ) : (
                      <span className="band-meta">Golden Test Set bất biến</span>
                    )}
                  </div>
                  <div className="block-body">
                    {!baselineMetrics && !candidateMetrics && !comparison ? (
                      <div className="empty-state">
                        Chưa có kết quả đánh giá cho run này. Hoàn tất bước <strong>Train AI</strong>{' '}
                        hoặc tải file <code>.pt</code> và bấm <strong>So sánh lại</strong>.
                      </div>
                    ) : (
                      <>
                        {/* VERDICT BANNER */}
                        {comparison?.recommendation && (
                          <div
                            className={`verdict-banner ${
                              String(comparison.recommendation).includes('PROMOTE')
                                ? 'vb-promote'
                                : 'vb-keep'
                            }`}
                          >
                            <div className="vb-head">
                              {String(comparison.recommendation).includes('PROMOTE') ? (
                                <CheckCircle2 size={18} />
                              ) : (
                                <AlertCircle size={18} />
                              )}
                              <strong>
                                {String(comparison.recommendation).includes('PROMOTE')
                                  ? 'Đề xuất: Nên dùng Model mới (Candidate vượt trội hơn)'
                                  : 'Đề xuất: Giữ nguyên Model cũ (Candidate chưa đạt ngưỡng)'}
                              </strong>
                            </div>
                            <p className="vb-sub">
                              Model mới không làm giảm mAP@50 so với bản gốc.{' '}
                              <span className="vb-safe">
                                (Model production chưa bị tự động ghi đè)
                              </span>
                            </p>
                          </div>
                        )}

                        {/* 4 VISUAL METRIC CARDS */}
                        <div className="eval-metric-grid">
                          {(
                            [
                              ['mAP@50', 'Độ chính xác tổng (IoU 0.5)', ['map50', 'mAP50', 'metrics/mAP50(B)']],
                              ['mAP@50-95', 'Độ chính xác khung chặt', ['map50_95', 'map5095', 'mAP50_95']],
                              ['Precision', 'Tỷ lệ dự đoán đúng', ['precision', 'P']],
                              ['Recall', 'Tỷ lệ phát hiện đủ đối tượng', ['recall', 'R']],
                            ] as [string, string, string[]][]
                          ).map(([label, desc, keys]) => {
                            const b = extractMetric(baselineMetrics, keys);
                            const c = extractMetric(candidateMetrics, keys);
                            const d = b !== undefined && c !== undefined ? c - b : undefined;
                            const pctC = c !== undefined ? Math.min(100, Math.max(0, c * 100)) : 0;
                            const pctB = b !== undefined ? Math.min(100, Math.max(0, b * 100)) : 0;
                            return (
                              <div key={label} className="eval-metric-card">
                                <div className="emc-top">
                                  <div>
                                    <div className="emc-label">{label}</div>
                                    <div className="emc-desc">{desc}</div>
                                  </div>
                                  {d !== undefined && (
                                    <span className={`delta-chip ${d >= 0 ? 'd-pos' : 'd-neg'}`}>
                                      {d >= 0 ? '+' : ''}
                                      {(d * 100).toFixed(1)}%
                                    </span>
                                  )}
                                </div>
                                <div className="emc-values">
                                  <span className="emc-main mono">{formatPct(c)}</span>
                                  <span className="emc-base">
                                    Cũ: <strong className="mono">{formatPct(b)}</strong>
                                  </span>
                                </div>
                                <div className="emc-bars">
                                  <div className="emc-bar-track" title={`Model mới: ${formatPct(c)}`}>
                                    <div
                                      className="emc-bar-cand"
                                      style={{ width: `${pctC}%` }}
                                    />
                                  </div>
                                  <div className="emc-bar-track track-base" title={`Model cũ: ${formatPct(b)}`}>
                                    <div
                                      className="emc-bar-base"
                                      style={{ width: `${pctB}%` }}
                                    />
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {/* PER-CLASS PERFORMANCE BREAKDOWN */}
                        {candidateMetrics?.perClass &&
                          Object.keys(candidateMetrics.perClass).length > 0 && (
                            <div className="perclass-box">
                              <div className="perclass-head">
                                <span className="field-tag">
                                  Hiệu năng theo từng Class (Model mới)
                                </span>
                                <span className="band-meta">
                                  Recall &lt; 65% = cần bổ sung thêm ảnh
                                </span>
                              </div>
                              <div className="perclass-list">
                                {Object.entries(
                                  candidateMetrics.perClass as Record<
                                    string,
                                    { map50_95?: number; precision?: number; recall?: number }
                                  >,
                                ).map(([clsName, m]) => {
                                  const recall = typeof m.recall === 'number' ? m.recall : 0;
                                  const map95 = typeof m.map50_95 === 'number' ? m.map50_95 : 0;
                                  const prec = typeof m.precision === 'number' ? m.precision : 0;
                                  const isWeak = recall < 0.65;
                                  return (
                                    <div key={clsName} className="perclass-row">
                                      <div className="perclass-name-row">
                                        <strong className="mono">{clsName}</strong>
                                        <div className="perclass-tags">
                                          {isWeak ? (
                                            <span className="cls-tag cls-weak">
                                              Cần thêm dữ liệu
                                            </span>
                                          ) : (
                                            <span className="cls-tag cls-good">Tốt</span>
                                          )}
                                          <span className="perclass-nums mono">
                                            mAP {formatPct(map95)} · P {formatPct(prec)} · R{' '}
                                            <strong>{formatPct(recall)}</strong>
                                          </span>
                                        </div>
                                      </div>
                                      <div className="perclass-bar-track">
                                        <div
                                          className={`perclass-bar-fill ${isWeak ? 'pf-weak' : 'pf-good'}`}
                                          style={{ width: `${Math.min(100, Math.max(2, recall * 100))}%` }}
                                        />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                        {/* CLEAN REPORT DOWNLOAD BAR */}
                        {reportPaths && (
                          <div className="report-bar">
                            <div className="report-bar-info">
                              <FileCheck2 size={15} />
                              <span>Báo cáo đánh giá đã lưu trong <code>artifacts/</code></span>
                            </div>
                            <div className="report-bar-actions">
                              {toRelativeArtifactPath(reportPaths.markdownPath) && (
                                <a
                                  className="btn btn-outline btn-xs"
                                  href={workspaceArtifactUrl(
                                    workspaceId,
                                    toRelativeArtifactPath(reportPaths.markdownPath)!,
                                  )}
                                  download
                                >
                                  <Download size={12} /> Tải báo cáo (.md)
                                </a>
                              )}
                              {toRelativeArtifactPath(reportPaths.jsonPath) && (
                                <a
                                  className="btn btn-outline btn-xs"
                                  href={workspaceArtifactUrl(
                                    workspaceId,
                                    toRelativeArtifactPath(reportPaths.jsonPath)!,
                                  )}
                                  download
                                >
                                  <Download size={12} /> Tải dữ liệu (.json)
                                </a>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </article>

                {/* BLOCK 5: TRIAGE GALLERY */}
                <article className="bento-block">
                  <div className="block-band band-neutral">
                    <div className="band-title">
                      <Images size={17} />
                      <span>Thư viện ảnh Vision Triage</span>
                    </div>
                    <div className="filter-bar">
                      {(
                        [
                          ['ALL', `Tất cả (${triageCounts.total})`],
                          ['KEPT', `Đạt (${triageCounts.kept})`],
                          ['BORDERLINE', `Xem lại (${triageCounts.borderline})`],
                          ['REJECTED', `Loại (${triageCounts.rejected})`],
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          key={key}
                          className={`filter-btn ${triageFilter === key ? 'active' : ''}`}
                          onClick={() => setTriageFilter(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="block-body">
                    {filteredTriage.length === 0 ? (
                      <div className="empty-state">
                        Chưa có ảnh trong nhóm này. Bấm <strong>Sync Drive → Roboflow</strong> hoặc{' '}
                        <strong>Upload ảnh Local</strong> để bắt đầu.
                      </div>
                    ) : (
                      <div className="photo-grid">
                        {filteredTriage.slice(0, 24).map((item) => (
                          <button
                            key={item.relativePath}
                            className="photo-card"
                            onClick={() => setLightboxItem(item)}
                            title={item.reason || item.filename}
                          >
                            <img
                              src={workspaceImageUrl(workspaceId, item.relativePath)}
                              alt={item.filename}
                              loading="lazy"
                            />
                            <span className={`photo-badge pb-${item.decision.toLowerCase()}`}>
                              {item.decision}
                            </span>
                            <div className="photo-foot">
                              <span className="photo-name">{item.filename}</span>
                              {typeof item.confidence === 'number' && (
                                <span className="photo-conf">
                                  {(item.confidence * 100).toFixed(0)}%
                                </span>
                              )}
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </article>
              </div>

              {/* RIGHT COLUMN: BLOCK 6 — LIVE DSH ACTIVITY & CHAT */}
              <div className="split-col">
                <article className="bento-block feed-block">
                  <div className="block-band band-neutral">
                    <div className="band-title">
                      <MessageSquareText size={17} />
                      <span>Nhật ký DSH &amp; Điều khiển trực tiếp</span>
                    </div>
                    <div className="band-right">
                      {isDshBusy && (
                        <span className="running-chip">
                          <Loader2 size={12} className="spin" /> Đang xử lý
                        </span>
                      )}
                      <button
                        type="button"
                        className={`btn btn-xs ${showRawLogs ? 'btn-cobalt' : 'btn-outline'}`}
                        onClick={() => setShowRawLogs((v) => !v)}
                        title="Hiện/ẩn chi tiết JSON của từng tool call"
                      >
                        <Code2 size={12} /> {showRawLogs ? 'Đang hiện JSON' : 'Chi tiết tool'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline btn-xs"
                        onClick={() => {
                          setFeed([]);
                          setStreamBuffer('');
                        }}
                      >
                        <Trash2 size={12} /> Xóa
                      </button>
                    </div>
                  </div>

                  <div className="feed-scroll">
                    {visibleFeed.length === 0 && !streamBuffer && (
                      <div className="feed-empty">
                        <MessageSquareText size={24} strokeWidth={1.6} />
                        <p>
                          Mọi kết quả từ <strong>Sync Drive</strong>, <strong>Train AI</strong> và{' '}
                          <strong>So sánh Model</strong> sẽ cập nhật trực tiếp tại đây.
                        </p>
                      </div>
                    )}

                    {visibleFeed.map((item) => (
                      <div key={item.id} className={`feed-card fc-${item.kind}`}>
                        <div className="feed-card-head">
                          <span className="feed-title">{item.title}</span>
                          <span className="feed-time">{item.time}</span>
                        </div>
                        <pre className="feed-body">{item.body}</pre>
                      </div>
                    ))}

                    {streamBuffer && (
                      <div className="feed-card fc-assistant fc-streaming">
                        <div className="feed-card-head">
                          <span className="feed-title">DSH Agent đang phản hồi...</span>
                          <span className="feed-time">{nowTime()}</span>
                        </div>
                        <pre className="feed-body">{streamBuffer}</pre>
                      </div>
                    )}
                    <div ref={feedEndRef} />
                  </div>

                  <form className="chat-composer" onSubmit={handleSendChat}>
                    <textarea
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      onKeyDown={handleChatKeyDown}
                      placeholder="Nhắn trực tiếp cho DSH Agent nếu cần kiểm tra hoặc hỏi thêm... (Enter để gửi)"
                      rows={2}
                      disabled={busy}
                    />
                    <button
                      type="submit"
                      className="btn btn-emerald"
                      disabled={busy || !chatInput.trim()}
                    >
                      <Send size={15} /> Gửi
                    </button>
                  </form>
                </article>
              </div>
            </section>

            {/* COMPACT COLLAPSIBLE DIAGNOSTICS */}
            <section className="diag-row">
              <details className="diag-block">
                <summary>
                  <History size={14} /> Lịch sử phê duyệt ({snapshot?.approvalsHistory?.length ?? 0})
                </summary>
                <pre>{pretty(snapshot?.approvalsHistory ?? [])}</pre>
              </details>
              <details className="diag-block">
                <summary>
                  <Code2 size={14} /> Dữ liệu Snapshot JSON (Kỹ thuật)
                </summary>
                <pre>{pretty(snapshot)}</pre>
              </details>
            </section>
          </>
        )}
      </main>

      {/* MODAL: CREATE WORKSPACE */}
      {showCreateModal && (
        <div className="modal-overlay" onClick={() => setShowCreateModal(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Tạo Workspace mới</h3>
              <button className="icon-close" onClick={() => setShowCreateModal(false)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleCreateWorkspace} className="studio-form">
              <div className="form-2col">
                <label>
                  Workspace ID
                  <input
                    name="workspaceId"
                    required
                    pattern="[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}"
                    defaultValue="ganoderma-v2"
                  />
                </label>
                <label>
                  Domain
                  <input name="domain" required defaultValue="ganoderma-growth-stage" />
                </label>
                <label className="col-span-2">
                  Classes (phân cách bằng dấu phẩy — nên xếp A→Z giống Roboflow)
                  <input
                    name="classes"
                    required
                    defaultValue="fruiting,harvest_ready,maturing,primordium"
                  />
                </label>
                <label>
                  Chế độ
                  <select name="mode" defaultValue="cloud">
                    <option value="cloud">cloud (Drive + Gemini + Roboflow)</option>
                    <option value="local">local (Offline)</option>
                  </select>
                </label>
                <label>
                  Python profile
                  <select name="profile" defaultValue="full">
                    <option value="full">full (PyTorch/Ultralytics)</option>
                    <option value="core">core (Nhẹ, không torch)</option>
                  </select>
                </label>
                <label className="col-span-2">
                  Google Drive Folder ID
                  <input
                    name="driveFolderId"
                    placeholder="VD: 1tvs10VIS7u13IAEsQqCyWg17H064aLGW"
                  />
                </label>
                <label>
                  Roboflow Workspace
                  <input name="roboflowWorkspaceId" placeholder="workspace-slug" />
                </label>
                <label>
                  Roboflow Project
                  <input name="roboflowProjectId" placeholder="project-slug" />
                </label>
              </div>
              <label className="check-line">
                <input type="checkbox" name="setup" defaultChecked />
                <span>Tự động bootstrap môi trường Python (.venv) sau khi tạo</span>
              </label>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setShowCreateModal(false)}
                >
                  Hủy
                </button>
                <button type="submit" className="btn btn-emerald" disabled={busy}>
                  <Plus size={15} /> Tạo Workspace
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: FULL CONFIG.YAML & AGENTS.MD */}
      {showConfigModal && workspaceId && (
        <div className="modal-overlay" onClick={() => setShowConfigModal(false)}>
          <div className="modal-box modal-wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Cấu hình config.yaml · {workspaceId}</h3>
              <button className="icon-close" onClick={() => setShowConfigModal(false)}>
                <X size={16} />
              </button>
            </div>
            <form
              key={workspaceId + ':' + (snapshot?.workspace?.id ?? 'loading')}
              onSubmit={handleSaveConfig}
              className="studio-form"
            >
              {/* SECTION 1: CLOUD */}
              <div className="config-section">
                <div className="config-section-title">
                  <CloudDownload size={14} /> 1. Kết nối Google Drive &amp; Roboflow
                </div>
                <div className="form-2col">
                  <label>
                    Chế độ
                    <select name="mode" defaultValue={cfg.mode ?? 'cloud'}>
                      <option value="cloud">cloud</option>
                      <option value="local">local</option>
                    </select>
                  </label>
                  <label>
                    Google Drive Folder ID
                    <input name="driveFolderId" defaultValue={cfg.drive?.folderId ?? ''} />
                  </label>
                  <label>
                    Roboflow Workspace ID
                    <input
                      name="roboflowWorkspaceId"
                      defaultValue={cfg.roboflow?.workspaceId ?? ''}
                    />
                  </label>
                  <label>
                    Roboflow Project ID
                    <input name="roboflowProjectId" defaultValue={cfg.roboflow?.projectId ?? ''} />
                  </label>
                </div>
                <label className="check-line">
                  <input
                    type="checkbox"
                    name="automationEnabled"
                    defaultChecked={Boolean(cfg.automation?.enabled)}
                  />
                  <span>Bật tự động quét Google Drive định kỳ</span>
                </label>
              </div>

              {/* SECTION 2: VISION TRIAGE SPEED */}
              <div className="config-section config-section-highlight">
                <div className="config-section-title">
                  <Gauge size={14} /> 2. Tốc độ lọc ảnh Vision Triage (Giảm delay)
                </div>
                <div className="form-2col">
                  <label>
                    Local Quality Gate
                    <select name="localQualityGate" defaultValue={localGateVal}>
                      <option value="enabled">
                        enabled — Nhanh (lọc local ~20ms, chỉ ảnh lấp lửng gọi Gemini)
                      </option>
                      <option value="shadow">
                        shadow — Chậm (100% ảnh đều gọi Gemini API)
                      </option>
                      <option value="disabled">disabled — Tắt lọc local</option>
                    </select>
                  </label>
                  <label>
                    Xử lý ảnh lấp lửng (Uncertain)
                    <select name="uncertainAction" defaultValue={uncertainVal}>
                      <option value="vision_or_manual_review">
                        Gọi Gemini kiểm tra lại (cân bằng)
                      </option>
                      <option value="manual_review">
                        Đẩy thẳng sang BORDERLINE (siêu nhanh, 0 gọi Gemini)
                      </option>
                    </select>
                  </label>
                  <label>
                    Kích thước ảnh gửi Gemini (px)
                    <select name="maxInferenceDim" defaultValue={String(maxDimVal)}>
                      <option value="512">512px (Nhanh nhất, nhẹ ~4x)</option>
                      <option value="768">768px (Cân bằng)</option>
                      <option value="1024">1024px (Mặc định)</option>
                    </select>
                  </label>
                  <label>
                    Chất lượng JPEG gửi Gemini (30–100)
                    <input
                      type="number"
                      name="inferenceJpegQuality"
                      min={30}
                      max={100}
                      defaultValue={jpegQualityVal}
                    />
                  </label>
                </div>
                <label className="check-line">
                  <input
                    type="checkbox"
                    name="cacheEnabled"
                    defaultChecked={Boolean(cacheEnabledVal)}
                  />
                  <span>Bật Vision Cache (không gọi lại Gemini cho ảnh trùng SHA-256)</span>
                </label>
              </div>

              {/* SECTION 3: DATASET & TRAINING */}
              <div className="config-section">
                <div className="config-section-title">
                  <Cpu size={14} /> 3. Dataset &amp; Giới hạn Training
                </div>
                <div className="form-2col">
                  <label className="col-span-2">
                    Classes (phân cách bằng dấu phẩy — xếp A→Z để khớp Roboflow)
                    <input name="classes" defaultValue={(cfg.classes ?? []).join(', ')} />
                  </label>
                  <label>
                    Số mẫu tối thiểu / class
                    <input
                      type="number"
                      name="minSamplesPerClass"
                      min={0}
                      defaultValue={cfg.minSamplesPerClass ?? 10}
                    />
                  </label>
                  <label>
                    Max Epochs
                    <input
                      type="number"
                      name="maxEpochs"
                      min={1}
                      defaultValue={cfg.training?.maxEpochs ?? 5}
                    />
                  </label>
                  <label>
                    Max Batch Size
                    <input
                      type="number"
                      name="maxBatch"
                      min={1}
                      defaultValue={cfg.training?.maxBatch ?? 16}
                    />
                  </label>
                  <label>
                    Max Image Size (px)
                    <input
                      type="number"
                      name="maxImageSize"
                      min={64}
                      defaultValue={cfg.training?.maxImageSize ?? 640}
                    />
                  </label>
                </div>
                <div className="check-group-2col">
                  <label className="check-line">
                    <input
                      type="checkbox"
                      name="allowCpu"
                      defaultChecked={Boolean(cfg.training?.allowCpu)}
                    />
                    <span>Cho phép train CPU nếu không có GPU</span>
                  </label>
                  <label className="check-line">
                    <input
                      type="checkbox"
                      name="negativeImagesAllowed"
                      defaultChecked={Boolean(cfg.negativeImagesAllowed)}
                    />
                    <span>Cho phép ảnh nền không có bbox (label rỗng)</span>
                  </label>
                </div>
              </div>

              {/* SECTION 4: AGENTS.MD & BOOTSTRAP */}
              <label>
                AGENTS.md (Quy tắc Triage &amp; Evaluation)
                <textarea
                  name="agentsMd"
                  rows={5}
                  defaultValue={snapshot?.workspace?.agentsMd ?? ''}
                  spellCheck={false}
                />
              </label>

              <div className="bootstrap-strip">
                <span>
                  Môi trường Python (API keys đặt trong <code>.env</code>, không gửi qua chat):
                </span>
                <div className="bootstrap-btns">
                  {(['core', 'full'] as const).map((profile) => (
                    <button
                      key={profile}
                      type="button"
                      className="btn btn-outline btn-sm"
                      disabled={busy}
                      onClick={() => {
                        setConfirmDialog({
                          title: `Cài đặt Python profile "${profile}"`,
                          message: `Bạn xác nhận chạy bootstrap_python_env với profile "${profile}" cho workspace ${workspaceId}?`,
                          confirmLabel: `Cài đặt ${profile}`,
                          tone: 'emerald',
                          onConfirm: () => {
                            void executeTask(`boot-${profile}`, `Bootstrap ${profile}`, () =>
                              postWs('bootstrap', { confirm: true, profile }),
                            );
                          },
                        });
                      }}
                    >
                      Bootstrap {profile}
                    </button>
                  ))}
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setShowConfigModal(false)}
                >
                  Đóng
                </button>
                <button type="submit" className="btn btn-emerald" disabled={busy}>
                  Lưu config.yaml (áp dụng ngay)
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: TRAIN CONFIRMATION (CUSTOM UI, NO BROWSER ALERT) */}
      {trainConfirmModal && (
        <div className="modal-overlay" onClick={() => setTrainConfirmModal(null)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="lightbox-title">
                <span className="step-pill pill-peach">
                  <ShieldAlert size={13} />
                </span>
                <h3>
                  {trainConfirmModal.approval.action === 'retry-training'
                    ? 'Xác nhận Retry Train (Self-Heal)'
                    : 'Xác nhận Huấn luyện AI (YOLO)'}
                </h3>
              </div>
              <button className="icon-close" onClick={() => setTrainConfirmModal(null)}>
                <X size={16} />
              </button>
            </div>

            <div className="confirm-summary">
              <div className="confirm-row">
                <span className="confirm-k">Dataset</span>
                <code className="confirm-v">
                  {trainConfirmModal.datasetPath ||
                    String(trainConfirmModal.approval.proposed?.datasetPath ?? '—')}
                </code>
              </div>
              {trainConfirmModal.gpuSummary && (
                <div className="confirm-row">
                  <span className="confirm-k">Phần cứng</span>
                  <span className="confirm-v">{trainConfirmModal.gpuSummary}</span>
                </div>
              )}
              {Boolean(
                trainConfirmModal.approval.proposed?.config &&
                  typeof trainConfirmModal.approval.proposed.config === 'object',
              ) && (
                  <div className="confirm-pills">
                    {Object.entries(
                      trainConfirmModal.approval.proposed.config as Record<string, unknown>,
                    ).map(([k, v]) => (
                      <span key={k} className="confirm-pill">
                        {k}: <strong className="mono">{String(v)}</strong>
                      </span>
                    ))}
                  </div>
                )}
            </div>

            <details className="inline-approval-json" style={{ marginTop: 12 }}>
              <summary>
                <Code2 size={13} /> Xem / chỉnh sửa JSON cấu hình duyệt
              </summary>
              <textarea
                className="code-editor"
                rows={6}
                spellCheck={false}
                value={
                  approvalDrafts[
                    trainConfirmModal.approval.id ??
                      trainConfirmModal.approval.approvalId ??
                      'pending'
                  ] ?? pretty(trainConfirmModal.approval.proposed ?? {})
                }
                onChange={(e) => {
                  const k =
                    trainConfirmModal.approval.id ??
                    trainConfirmModal.approval.approvalId ??
                    'pending';
                  setApprovalDrafts((prev) => ({ ...prev, [k]: e.target.value }));
                }}
              />
            </details>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-outline"
                disabled={busy}
                onClick={() => handleApprovalDecision(trainConfirmModal.approval, 'deny')}
              >
                Từ chối
              </button>
              <button
                type="button"
                className="btn btn-amber"
                disabled={busy}
                onClick={() => handleApprovalDecision(trainConfirmModal.approval, 'approve')}
              >
                <Play size={14} fill="currentColor" /> Xác nhận &amp; Bắt đầu Train
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: GENERIC CONFIRM DIALOG (REPLACES window.confirm) */}
      {confirmDialog && (
        <div className="modal-overlay" onClick={() => setConfirmDialog(null)}>
          <div className="modal-box" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{confirmDialog.title}</h3>
              <button className="icon-close" onClick={() => setConfirmDialog(null)}>
                <X size={16} />
              </button>
            </div>
            <p className="helper-copy" style={{ fontSize: 13.5 }}>
              {confirmDialog.message}
            </p>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setConfirmDialog(null)}
              >
                Hủy
              </button>
              <button
                type="button"
                className={`btn ${
                  confirmDialog.tone === 'danger'
                    ? 'btn-danger'
                    : confirmDialog.tone === 'amber'
                      ? 'btn-amber'
                      : 'btn-emerald'
                }`}
                onClick={() => {
                  const fn = confirmDialog.onConfirm;
                  setConfirmDialog(null);
                  fn();
                }}
              >
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: IMAGE LIGHTBOX */}
      {lightboxItem && workspaceId && (
        <div className="modal-overlay" onClick={() => setLightboxItem(null)}>
          <div className="modal-box modal-wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="lightbox-title">
                <span className={`photo-badge-inline pb-${lightboxItem.decision.toLowerCase()}`}>
                  {lightboxItem.decision}
                </span>
                <strong>{lightboxItem.filename}</strong>
              </div>
              <button className="icon-close" onClick={() => setLightboxItem(null)}>
                <X size={16} />
              </button>
            </div>
            <img
              className="lightbox-preview"
              src={workspaceImageUrl(workspaceId, lightboxItem.relativePath)}
              alt={lightboxItem.filename}
            />
            <div className="lightbox-meta">
              <div>
                <strong>Đường dẫn:</strong> <code>{lightboxItem.relativePath}</code>
              </div>
              {lightboxItem.source && (
                <div>
                  <strong>Nguồn phân loại:</strong> <code>{lightboxItem.source}</code>
                </div>
              )}
              {typeof lightboxItem.confidence === 'number' && (
                <div>
                  <strong>Độ tin cậy:</strong> {(lightboxItem.confidence * 100).toFixed(1)}%
                </div>
              )}
              {lightboxItem.reason && (
                <div>
                  <strong>Lý do:</strong> {lightboxItem.reason}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
