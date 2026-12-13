import * as React from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ToastProvider, useToast } from '@/components/ui/toast';
import { ConfirmProvider, useConfirm } from '@/components/ui/confirm-dialog';
import { Topbar } from '@/components/Topbar';
import { Sidebar, type StageFilter } from '@/components/Sidebar';
import { PipelinePanel } from '@/components/PipelinePanel';
import { DocsTab } from '@/components/DocsTab';
import { TasksTab } from '@/components/TasksTab';
import { GitTab } from '@/components/GitTab';
import {
  AddWorkspaceDialog,
  NewReqDialog,
  NewTaskDialog,
  ProvidersDialog,
  TaskFeedbackDialog,
  TaskModelDialog,
} from '@/components/Modals';
import { api } from '@/lib/api';
import { cn, copyToClipboard, stageBadgeTone } from '@/lib/utils';
import type {
  DiffAnnotation,
  DiffFile,
  DshChannel,
  HealthInfo,
  LogEvent,
  PipelineRun,
  ProviderInfo,
  RawReqDetailResponse,
  ReqConfig,
  ReqDetail,
  RequirementSummary,
  SnapshotItem,
  TaskItem,
  WorkspaceItem,
} from '@/types/studio';

const STEPPER_ITEMS = [
  { idx: 1, label: '调研与 PRD' },
  { idx: 2, label: 'PRD 就绪' },
  { idx: 3, label: '任务执行' },
  { idx: 4, label: '独立验收' },
];

function computeStepIndex(detail: ReqDetail | null): number {
  if (!detail) return 0;
  const stage = String(detail.stage || '').toUpperCase();
  if (stage === 'PASSED') return 4;
  if (stage === 'VERIFYING') return 4;
  if (stage === 'EXECUTING' || stage === 'PLANNING' || (detail.tasks?.length || 0) > 0) return 3;
  if (String(detail.prdStatus || '').toUpperCase() === 'READY' || stage === 'READY') return 2;
  return 1;
}

function normalizeWorkspaces(raw: unknown): WorkspaceItem[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkspaceItem[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item) {
      out.push({ path: item, exists: true });
    } else if (
      item &&
      typeof item === 'object' &&
      typeof (item as any).path === 'string' &&
      (item as any).path
    ) {
      out.push({ path: (item as any).path, exists: (item as any).exists !== false });
    }
  }
  return out;
}

function normalizeModelsMap(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, any>)) {
    if (Array.isArray(v)) {
      out[k] = v.filter((x): x is string => typeof x === 'string');
    } else if (v && typeof v === 'object' && Array.isArray(v.models)) {
      out[k] = v.models.filter((x: unknown): x is string => typeof x === 'string');
    } else {
      out[k] = [];
    }
  }
  return out;
}

function mapDetailResponse(raw: RawReqDetailResponse, summary?: RequirementSummary): ReqDetail {
  const coreFiles = (raw.docs || []).map((d) => ({
    name: d.relPath,
    relPath: d.relPath,
    exists: d.exists,
  }));
  const reportFiles = (raw.reports || []).map((r) => ({
    name: r.relPath,
    relPath: r.relPath,
    exists: true,
  }));
  const tasks: TaskItem[] = (raw.tasks || []).map((t) => ({
    id: t.taskId,
    file: t.relPath,
    title: t.title || t.taskId,
    status: t.status || 'PENDING',
    dshProvider: t.effectiveDsh?.provider,
    dshModel: t.effectiveDsh?.model,
    dshEffort: t.effectiveDsh?.effort,
  }));

  return {
    reqDir: raw.reqDir,
    title: summary?.title || raw.reqDir,
    stage: summary?.stage || raw.prdGate?.status || 'DRAFT',
    prdStatus: raw.prdGate?.status || 'DRAFT',
    gate: raw.prdGate
      ? { ok: Boolean(raw.prdGate.ready), issues: raw.prdGate.issues || [] }
      : undefined,
    files: [...coreFiles, ...reportFiles],
    tasks,
    git: raw.git,
    logs: raw.logs || [],
    config: raw.reqConfig || {},
  };
}

function StudioApp() {
  const { toast } = useToast();
  const confirm = useConfirm();

  const [theme, setTheme] = React.useState<'light' | 'dark'>(() => {
    const attr = document.documentElement.getAttribute('data-theme');
    return attr === 'dark' ? 'dark' : 'light';
  });
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState<boolean>(() => {
    try {
      return localStorage.getItem('req_pipeline_sidebar_collapsed_v1') === '1';
    } catch {
      return false;
    }
  });
  const [overviewCollapsed, setOverviewCollapsed] = React.useState(false);

  const [health, setHealth] = React.useState<HealthInfo | null>(null);
  const [workspaces, setWorkspaces] = React.useState<WorkspaceItem[]>([]);
  const [activeWorkspace, setActiveWorkspace] = React.useState('');
  const [branch, setBranch] = React.useState('-');
  const [requirements, setRequirements] = React.useState<RequirementSummary[]>([]);
  const [loadingReqs, setLoadingReqs] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [stageFilter, setStageFilter] = React.useState<StageFilter>('all');

  const [activeReqDir, setActiveReqDir] = React.useState('');
  const [detail, setDetail] = React.useState<ReqDetail | null>(null);
  const [activeTab, setActiveTab] = React.useState<'docs' | 'tasks' | 'git'>('docs');
  const [pipelineMode, setPipelineMode] = React.useState('full');
  const [pipeline, setPipeline] = React.useState<PipelineRun | null>(null);
  const [logs, setLogs] = React.useState<LogEvent[]>([]);
  const [snapshots, setSnapshots] = React.useState<SnapshotItem[]>([]);
  const [activeJobId, setActiveJobId] = React.useState<string | null>(null);

  // Docs editor state
  const [activeDocFile, setActiveDocFile] = React.useState('');
  const [docContent, setDocContent] = React.useState('');
  const [savedDocContent, setSavedDocContent] = React.useState('');
  const [savingDoc, setSavingDoc] = React.useState(false);
  const [generatingSummary, setGeneratingSummary] = React.useState(false);

  // Git & Diff state
  const [diffFiles, setDiffFiles] = React.useState<DiffFile[]>([]);
  const [diffMeta, setDiffMeta] = React.useState('未加载');
  const [diffLoading, setDiffLoading] = React.useState(false);
  const [annotations, setAnnotations] = React.useState<DiffAnnotation[]>([]);
  const [activeLogFile, setActiveLogFile] = React.useState('');
  const [activeLogContent, setActiveLogContent] = React.useState('');

  // Providers & DSH
  const [providers, setProviders] = React.useState<ProviderInfo[]>([]);
  const [dshChannels, setDshChannels] = React.useState<Record<string, DshChannel>>({});
  const [dshModelsByProvider, setDshModelsByProvider] = React.useState<Record<string, string[]>>({});

  // Modals
  const [addWsOpen, setAddWsOpen] = React.useState(false);
  const [newReqOpen, setNewReqOpen] = React.useState(false);
  const [newTaskOpen, setNewTaskOpen] = React.useState(false);
  const [providersOpen, setProvidersOpen] = React.useState(false);
  const [feedbackTask, setFeedbackTask] = React.useState<TaskItem | null>(null);
  const [modelTask, setModelTask] = React.useState<TaskItem | null>(null);

  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const eventSourceRef = React.useRef<EventSource | null>(null);
  const jobSourceRef = React.useRef<EventSource | null>(null);
  const requirementsRef = React.useRef<RequirementSummary[]>([]);
  requirementsRef.current = requirements;

  const editorDirty = Boolean(activeDocFile) && docContent !== savedDocContent;

  const filteredRequirements = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return requirements.filter((r) => {
      const stageUpper = String(r.stage || '').toUpperCase();
      if (stageFilter === 'passed' && stageUpper !== 'PASSED') return false;
      if (stageFilter === 'active' && stageUpper === 'PASSED') return false;
      if (q) {
        const hay = `${r.req_dir || ''} ${r.title || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [requirements, searchQuery, stageFilter]);

  const toggleTheme = React.useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try {
        localStorage.setItem('req_pipeline_theme_v1', next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const toggleSidebar = React.useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('req_pipeline_sidebar_collapsed_v1', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const loadHealth = React.useCallback(async () => {
    try {
      const h = await api<HealthInfo>('/api/health');
      setHealth(h);
    } catch {
      // ignore
    }
  }, []);

  const loadProvidersAndDsh = React.useCallback(async () => {
    try {
      const [provRes, chRes, modRes] = await Promise.all([
        api<{ providers?: ProviderInfo[] }>('/api/providers').catch(() => ({ providers: [] })),
        api<{ channels?: Record<string, DshChannel> }>('/api/dsh/channels').catch(() => ({
          channels: {},
        })),
        api<{ providers?: unknown }>('/api/dsh/models').catch(() => ({ providers: {} })),
      ]);
      setProviders(Array.isArray(provRes.providers) ? provRes.providers : []);
      const channelsObj = (
        chRes.channels && typeof chRes.channels === 'object' ? chRes.channels : {}
      ) as Record<string, DshChannel>;
      setDshChannels(channelsObj);
      const merged = normalizeModelsMap(modRes.providers);
      for (const [k, ch] of Object.entries(channelsObj)) {
        if (!merged[k]?.length && Array.isArray(ch.models)) {
          merged[k] = ch.models;
        }
      }
      setDshModelsByProvider(merged);
    } catch {
      // ignore
    }
  }, []);

  const loadRequirements = React.useCallback(
    async (ws: string) => {
      if (!ws) return;
      setLoadingReqs(true);
      try {
        const res = await api<{
          git?: { branch?: string | null };
          requirements?: RequirementSummary[];
        }>(`/api/reqs?workDir=${encodeURIComponent(ws)}`);
        setBranch(res.git?.branch || '-');
        setRequirements(Array.isArray(res.requirements) ? res.requirements : []);
      } catch (err: any) {
        setRequirements([]);
        setBranch('-');
        toast(`加载需求失败：${err.message}`, 'error');
      } finally {
        setLoadingReqs(false);
      }
    },
    [toast],
  );

  const loadWorkspaces = React.useCallback(async () => {
    try {
      const res = await api<{ workspaces?: unknown; activeWorkspace?: string }>('/api/workspaces');
      const list = normalizeWorkspaces(res.workspaces);
      setWorkspaces(list);
      const activeObj = list.find((w) => w.path === res.activeWorkspace && w.exists !== false);
      const firstValid = list.find((w) => w.exists !== false) || list[0];
      const nextWs = activeObj?.path || firstValid?.path || '';
      setActiveWorkspace(nextWs);
      if (nextWs) {
        await loadRequirements(nextWs);
      }
    } catch (err: any) {
      toast(`加载工作区失败：${err.message}`, 'error');
    }
  }, [loadRequirements, toast]);

  const attachPipelineStream = React.useCallback((ws: string, reqDir: string, runId?: string) => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (!runId) return;
    const url = `/api/pipeline/stream?workDir=${encodeURIComponent(ws)}&reqDir=${encodeURIComponent(reqDir)}&runId=${encodeURIComponent(runId)}&since=0`;
    const es = new EventSource(url);
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data) as LogEvent & { status?: string; phase?: string };
        setLogs((prev) => [...prev.slice(-799), ev]);
        if (ev.kind === 'phase' || ev.kind === 'status' || ev.status) {
          setPipeline((prev) =>
            prev
              ? {
                  ...prev,
                  phase: ev.phase || prev.phase,
                  status: ev.status || prev.status,
                  lastActivityAt: ev.ts || prev.lastActivityAt,
                }
              : prev,
          );
        }
      } catch {
        // ignore
      }
    };
  }, []);

  const attachJobStream = React.useCallback((jobId: string) => {
    if (jobSourceRef.current) {
      jobSourceRef.current.close();
      jobSourceRef.current = null;
    }
    setActiveJobId(jobId);
    const es = new EventSource(`/api/jobs/stream?jobId=${encodeURIComponent(jobId)}`);
    jobSourceRef.current = es;
    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data) as LogEvent & { type?: string };
        if (ev.type === 'done' || ev.kind === 'done') {
          setActiveJobId(null);
          es.close();
          jobSourceRef.current = null;
        }
        setLogs((prev) => [...prev.slice(-799), { source: 'dsh', ...ev }]);
      } catch {
        // ignore
      }
    };
    es.onerror = () => {
      setActiveJobId(null);
      es.close();
      jobSourceRef.current = null;
    };
  }, []);

  const loadSnapshots = React.useCallback(async (ws: string, reqDir: string) => {
    try {
      const res = await api<{ snapshots?: SnapshotItem[] }>(
        `/api/reqs/self-heal-snapshots?workDir=${encodeURIComponent(ws)}&reqDir=${encodeURIComponent(reqDir)}`,
      );
      setSnapshots(Array.isArray(res.snapshots) ? res.snapshots : []);
    } catch {
      setSnapshots([]);
    }
  }, []);

  const loadDocFile = React.useCallback(
    async (ws: string, reqDir: string, relPath: string) => {
      try {
        const res = await api<{ content?: string }>(
          `/api/reqs/file?workDir=${encodeURIComponent(ws)}&reqDir=${encodeURIComponent(reqDir)}&relPath=${encodeURIComponent(relPath)}`,
        );
        setActiveDocFile(relPath);
        setDocContent(res.content ?? '');
        setSavedDocContent(res.content ?? '');
      } catch (err: any) {
        toast(`读取文档失败：${err.message}`, 'error');
      }
    },
    [toast],
  );

  const loadReqDetail = React.useCallback(
    async (ws: string, reqDir: string, keepDoc = false) => {
      try {
        const raw = await api<RawReqDetailResponse>(
          `/api/reqs/detail?workDir=${encodeURIComponent(ws)}&reqDir=${encodeURIComponent(reqDir)}`,
        );
        const summary = requirementsRef.current.find((r) => r.req_dir === reqDir);
        const mapped = mapDetailResponse(raw, summary);
        setDetail(mapped);
        if (!keepDoc && mapped.files.length > 0) {
          const preferred =
            mapped.files.find((f) => f.relPath === '02-prd.md' && f.exists) ||
            mapped.files.find((f) => f.exists) ||
            mapped.files[0];
          await loadDocFile(ws, reqDir, preferred.relPath);
        }
        const pRes = await api<{
          activeRun?: PipelineRun | null;
          persistedState?: PipelineRun | null;
          pendingResume?: PipelineRun['pendingResume'];
        }>(
          `/api/pipeline/status?workDir=${encodeURIComponent(ws)}&reqDir=${encodeURIComponent(reqDir)}`,
        ).catch(() => ({ activeRun: null, persistedState: null, pendingResume: null }));
        const run = pRes.activeRun || pRes.persistedState || null;
        if (run && pRes.pendingResume) {
          run.pendingResume = pRes.pendingResume;
        }
        setPipeline(run);
        setLogs([]);
        if (run?.runId) {
          attachPipelineStream(ws, reqDir, run.runId);
        } else {
          eventSourceRef.current?.close();
          eventSourceRef.current = null;
        }
        void loadSnapshots(ws, reqDir);
      } catch (err: any) {
        toast(`加载需求详情失败：${err.message}`, 'error');
      }
    },
    [attachPipelineStream, loadDocFile, loadSnapshots, toast],
  );

  const selectRequirement = React.useCallback(
    async (reqDir: string) => {
      if (reqDir === activeReqDir) return;
      if (editorDirty) {
        const ok = await confirm({
          title: '放弃未保存修改',
          message: '当前文档有未保存的修改，确定切换需求吗？',
          confirmText: '放弃并切换',
          danger: true,
        });
        if (!ok) return;
      }
      setActiveReqDir(reqDir);
      setActiveDocFile('');
      setDocContent('');
      setSavedDocContent('');
      setActiveLogFile('');
      setActiveLogContent('');
      setDiffFiles([]);
      setDiffMeta('未加载');
      await loadReqDetail(activeWorkspace, reqDir, false);
    },
    [activeReqDir, activeWorkspace, confirm, editorDirty, loadReqDetail],
  );

  const handleSelectDocFile = async (relPath: string) => {
    if (relPath === activeDocFile) return;
    if (editorDirty) {
      const ok = await confirm({
        title: '放弃未保存修改',
        message: '当前文档有未保存的修改，确定放弃并切换吗？',
        confirmText: '放弃并切换',
        danger: true,
      });
      if (!ok) return;
    }
    await loadDocFile(activeWorkspace, activeReqDir, relPath);
  };

  const handleSaveDoc = async () => {
    if (!activeWorkspace || !activeReqDir || !activeDocFile) return;
    setSavingDoc(true);
    try {
      await api('/api/reqs/file', {
        method: 'PUT',
        body: JSON.stringify({
          workDir: activeWorkspace,
          reqDir: activeReqDir,
          relPath: activeDocFile,
          content: docContent,
        }),
      });
      setSavedDocContent(docContent);
      toast('文档已保存', 'ok');
    } catch (err: any) {
      toast(`保存失败：${err.message}`, 'error');
    } finally {
      setSavingDoc(false);
    }
  };

  const handleGenerateSummary = async () => {
    if (!activeWorkspace || !activeReqDir) return;
    setGeneratingSummary(true);
    try {
      await api('/api/reqs/generate-summary', {
        method: 'POST',
        body: JSON.stringify({ workDir: activeWorkspace, reqDir: activeReqDir }),
      });
      toast('已生成需求总结', 'ok');
      await loadReqDetail(activeWorkspace, activeReqDir, true);
    } catch (err: any) {
      toast(`生成总结失败：${err.message}`, 'error');
    } finally {
      setGeneratingSummary(false);
    }
  };

  const handleStartPipeline = async () => {
    if (!activeWorkspace || !activeReqDir) return;
    try {
      const res = await api<{ runId?: string; run?: PipelineRun }>('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({
          workDir: activeWorkspace,
          reqDir: activeReqDir,
          mode: pipelineMode,
        }),
      });
      toast('流水线已启动', 'ok');
      const runId = res.runId || res.run?.runId;
      if (res.run) setPipeline(res.run);
      setLogs([]);
      if (runId) attachPipelineStream(activeWorkspace, activeReqDir, runId);
    } catch (err: any) {
      toast(`启动流水线失败：${err.message}`, 'error');
    }
  };

  const handleStopPipeline = async () => {
    if (!pipeline?.runId) return;
    const ok = await confirm({
      title: '停止流水线',
      message: '确定停止当前正在运行的流水线吗？',
      confirmText: '停止',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/pipeline/stop', {
        method: 'POST',
        body: JSON.stringify({
          workDir: activeWorkspace,
          reqDir: activeReqDir,
          runId: pipeline.runId,
        }),
      });
      toast('已发送停止请求', 'warn');
    } catch (err: any) {
      toast(`停止失败：${err.message}`, 'error');
    }
  };

  const handleKillJob = async () => {
    if (!activeJobId) return;
    try {
      await api('/api/jobs/kill', {
        method: 'POST',
        body: JSON.stringify({ jobId: activeJobId }),
      });
      setActiveJobId(null);
      jobSourceRef.current?.close();
      jobSourceRef.current = null;
      toast('已终止子任务', 'warn');
    } catch (err: any) {
      toast(`终止失败：${err.message}`, 'error');
    }
  };

  const handleTogglePrd = async () => {
    if (!activeWorkspace || !activeReqDir || !detail) return;
    const targetStatus =
      String(detail.prdStatus || '').toUpperCase() === 'READY' ? 'DRAFT' : 'READY';
    try {
      await api('/api/reqs/toggle-prd-status', {
        method: 'POST',
        body: JSON.stringify({ workDir: activeWorkspace, reqDir: activeReqDir, targetStatus }),
      });
      toast(`PRD 状态已切换为 ${targetStatus}`, 'ok');
      await Promise.all([
        loadRequirements(activeWorkspace),
        loadReqDetail(activeWorkspace, activeReqDir, true),
      ]);
    } catch (err: any) {
      toast(`切换 PRD 状态失败：${err.message}`, 'error');
    }
  };

  const handleLoadDiff = async () => {
    if (!activeWorkspace) return;
    setDiffLoading(true);
    try {
      const res = await api<{
        isGitRepo?: boolean;
        files?: DiffFile[];
        truncated?: boolean;
      }>(`/api/reqs/git-diff?workDir=${encodeURIComponent(activeWorkspace)}`);
      if (!res.isGitRepo) {
        setDiffMeta('非 Git 仓库');
        setDiffFiles([]);
      } else if (!res.files?.length) {
        setDiffMeta('工作区无变更');
        setDiffFiles([]);
      } else {
        const add = res.files.reduce((s, f) => s + (f.additions || 0), 0);
        const del = res.files.reduce((s, f) => s + (f.deletions || 0), 0);
        setDiffMeta(
          `${res.files.length} 个文件 (+${add} / -${del})${res.truncated ? ' [已截断]' : ''}`,
        );
        setDiffFiles(res.files);
      }
    } catch (err: any) {
      setDiffMeta('加载失败');
      toast(`加载 Diff 失败：${err.message}`, 'error');
    } finally {
      setDiffLoading(false);
    }
  };

  const handleSelectLogFile = async (relPath: string) => {
    setActiveLogFile(relPath);
    try {
      const res = await api<{ content?: string }>(
        `/api/reqs/file?workDir=${encodeURIComponent(activeWorkspace)}&reqDir=${encodeURIComponent(activeReqDir)}&relPath=${encodeURIComponent(relPath)}`,
      );
      setActiveLogContent(res.content ?? '');
    } catch (err: any) {
      toast(`读取日志失败：${err.message}`, 'error');
    }
  };

  const handleRollbackSnapshot = async (snapshotId: string) => {
    const ok = await confirm({
      title: '回滚快照',
      message: `确定回滚到自愈前快照 ${snapshotId} 吗？本次自愈期间产生的改动会被还原。`,
      confirmText: '确认回滚',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/reqs/self-heal-rollback', {
        method: 'POST',
        body: JSON.stringify({
          workDir: activeWorkspace,
          reqDir: activeReqDir,
          snapshotId,
        }),
      });
      toast(`已回滚至快照 ${snapshotId}`, 'ok');
      await loadReqDetail(activeWorkspace, activeReqDir, true);
    } catch (err: any) {
      toast(`回滚失败：${err.message}`, 'error');
    }
  };

  // Init on mount
  React.useEffect(() => {
    void Promise.all([loadHealth(), loadWorkspaces(), loadProvidersAndDsh()]);
    return () => {
      eventSourceRef.current?.close();
      jobSourceRef.current?.close();
    };
  }, [loadHealth, loadWorkspaces, loadProvidersAndDsh]);

  // Global keyboard shortcuts
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;

      if (e.key === '[') {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      if (activeReqDir && (e.key === '1' || e.key === '2' || e.key === '3')) {
        const map: Record<string, 'docs' | 'tasks' | 'git'> = {
          '1': 'docs',
          '2': 'tasks',
          '3': 'git',
        };
        e.preventDefault();
        setActiveTab(map[e.key]);
        return;
      }
      if (e.key === 'j' || e.key === 'k') {
        if (!filteredRequirements.length) return;
        e.preventDefault();
        const idx = filteredRequirements.findIndex((r) => r.req_dir === activeReqDir);
        const nextIdx =
          e.key === 'j'
            ? idx < 0
              ? 0
              : Math.min(idx + 1, filteredRequirements.length - 1)
            : idx <= 0
              ? 0
              : idx - 1;
        const nextDir = filteredRequirements[nextIdx]?.req_dir;
        if (nextDir && nextDir !== activeReqDir) {
          void selectRequirement(nextDir);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeReqDir, filteredRequirements, selectRequirement, toggleSidebar]);

  const isRunning = pipeline?.status === 'running';
  const currentStep = computeStepIndex(detail);
  const dshProviderNames = React.useMemo(
    () => Array.from(new Set([...Object.keys(dshChannels), ...Object.keys(dshModelsByProvider)])),
    [dshChannels, dshModelsByProvider],
  );

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--gray-1)] text-[var(--gray-12)]">
      <Topbar
        workspaces={workspaces}
        activeWorkspace={activeWorkspace}
        onSelectWorkspace={async (ws) => {
          setActiveWorkspace(ws);
          setActiveReqDir('');
          setDetail(null);
          await loadRequirements(ws);
        }}
        onAddWorkspace={() => setAddWsOpen(true)}
        onRefreshAll={async () => {
          await Promise.all([
            loadHealth(),
            loadRequirements(activeWorkspace),
            activeReqDir ? loadReqDetail(activeWorkspace, activeReqDir, true) : Promise.resolve(),
          ]);
          toast('已刷新状态', 'ok');
        }}
        health={health}
        onOpenProviders={() => setProvidersOpen(true)}
        theme={theme}
        onToggleTheme={toggleTheme}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={toggleSidebar}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          collapsed={sidebarCollapsed}
          branch={branch}
          requirements={requirements}
          filtered={filteredRequirements}
          activeReqDir={activeReqDir}
          loading={loadingReqs}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          stageFilter={stageFilter}
          onStageFilterChange={setStageFilter}
          onSelectReq={(dir) => void selectRequirement(dir)}
          onNewReq={() => setNewReqOpen(true)}
          searchInputRef={searchInputRef}
        />

        <main className="flex-1 min-w-0 overflow-y-auto px-6 pt-5 pb-8 max-md:p-4">
          {!activeReqDir || !detail ? (
            <div className="mx-auto mt-16 max-w-[680px]">
              <h2 className="m-0 mb-4 text-[16px] font-semibold text-[var(--gray-12)]">
                选择或新建需求
              </h2>
              <div className="grid grid-cols-4 gap-2 max-md:grid-cols-2">
                {STEPPER_ITEMS.map((st) => (
                  <div
                    key={st.idx}
                    className="flex items-center gap-2 rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] p-3"
                  >
                    <span className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-3)] font-mono text-[12px] font-semibold text-[var(--gray-11)] tabular-nums">
                      {st.idx}
                    </span>
                    <span className="text-[14px] font-medium text-[var(--gray-12)]">
                      {st.label}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex w-full flex-col gap-3">
              {/* Workbench Header */}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="m-0 font-mono text-[16px] font-semibold leading-[1.3] text-[var(--gray-12)]">
                      {detail.reqDir}
                    </h1>
                    <Badge tone={stageBadgeTone(detail.stage)}>{detail.stage || 'DRAFT'}</Badge>
                    {detail.prdStatus && (
                      <Badge tone={detail.prdStatus === 'READY' ? 'passed' : 'draft'}>
                        PRD {detail.prdStatus}
                      </Badge>
                    )}
                  </div>
                  <div className="mt-1 truncate font-mono text-[12px] text-[var(--gray-11)]">
                    .workflow/reqs/{detail.reqDir}
                    {detail.title && detail.title !== detail.reqDir ? `  ${detail.title}` : ''}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex flex-wrap items-center gap-2 border-r-[0.5px] border-[var(--gray-6)] pr-2.5">
                    <Select value={pipelineMode} onValueChange={setPipelineMode}>
                      <SelectTrigger className="w-[120px] bg-[var(--gray-2)]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="full">全流程</SelectItem>
                        <SelectItem value="plan_only">仅规划</SelectItem>
                        <SelectItem value="tasks_only">仅编码</SelectItem>
                        <SelectItem value="verify_only">仅验收</SelectItem>
                        <SelectItem value="resume">断点续跑</SelectItem>
                      </SelectContent>
                    </Select>

                    {isRunning ? (
                      <Button variant="danger" onClick={handleStopPipeline}>
                        停止
                      </Button>
                    ) : (
                      <Button variant="primary" onClick={handleStartPipeline}>
                        运行流水线
                      </Button>
                    )}
                  </div>

                  <Button variant="secondary" onClick={handleTogglePrd}>
                    切换 PRD 状态
                  </Button>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" aria-label="更多操作">
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onSelect={async () => {
                          try {
                            const res = await api<{ content?: string }>(
                              `/api/reqs/file?workDir=${encodeURIComponent(activeWorkspace)}&reqDir=${encodeURIComponent(activeReqDir)}&relPath=00-context.md`,
                            );
                            await copyToClipboard(res.content || '');
                            toast('已复制 00-context.md', 'ok');
                          } catch (err: any) {
                            toast(`复制失败：${err.message}`, 'error');
                          }
                        }}
                      >
                        复制上下文 (00-context)
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={async () => {
                          await copyToClipboard(
                            `请按 run-req-pipeline 规范推进需求 ${activeReqDir}（工作区：${activeWorkspace}）`,
                          );
                          toast('已复制触发指令', 'ok');
                        }}
                      >
                        复制触发指令
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setOverviewCollapsed((v) => !v)}>
                        {overviewCollapsed ? '展开概览' : '收起概览'}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={() => void loadReqDetail(activeWorkspace, activeReqDir, true)}
                      >
                        刷新当前需求
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>

              {!overviewCollapsed && (
                <>
                  {/* 4-Step Stepper */}
                  <div className="grid grid-cols-4 gap-2 max-md:grid-cols-2">
                    {STEPPER_ITEMS.map((st) => {
                      const done = currentStep > st.idx || detail.stage === 'PASSED';
                      const active = currentStep === st.idx && detail.stage !== 'PASSED';
                      return (
                        <div
                          key={st.idx}
                          className={cn(
                            'flex items-center gap-2 rounded-[8px] border-[0.5px] px-3 py-2 text-[12px] font-medium',
                            done &&
                              'border-[var(--green-6)] bg-[var(--green-3)] text-[var(--green-11)]',
                            active &&
                              'border-[var(--accent-6)] bg-[var(--accent-3)] text-[var(--accent-11)]',
                            !done &&
                              !active &&
                              'border-[var(--gray-6)] bg-[var(--gray-2)] text-[var(--gray-11)]',
                          )}
                        >
                          <span
                            className={cn(
                              'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] border-[0.5px] font-mono text-[12px] font-semibold tabular-nums',
                              done && 'border-[var(--green-9)] bg-[var(--green-9)] text-white',
                              active && 'border-[var(--accent-9)] bg-[var(--accent-9)] text-white',
                              !done &&
                                !active &&
                                'border-[var(--gray-6)] bg-[var(--gray-3)] text-[var(--gray-11)]',
                            )}
                          >
                            {st.idx}
                          </span>
                          <span>{st.label}</span>
                        </div>
                      );
                    })}
                  </div>

                  {/* Gate Issues */}
                  {detail.gate &&
                    !detail.gate.ok &&
                    detail.gate.issues &&
                    detail.gate.issues.length > 0 && (
                      <div className="rounded-[8px] border-[0.5px] border-[var(--amber-6)] bg-[var(--amber-3)] px-3 py-2.5 text-[12px] text-[var(--amber-11)]">
                        门禁检查未通过：{detail.gate.issues.join('；')}
                      </div>
                    )}

                  {/* Live Pipeline Panel */}
                  <PipelinePanel
                    pipeline={pipeline}
                    snapshots={snapshots}
                    onClaimResume={async () => {
                      try {
                        await api('/api/pipeline/claim-resume', {
                          method: 'POST',
                          body: JSON.stringify({ workDir: activeWorkspace, reqDir: activeReqDir }),
                        });
                        toast('已继续自愈续跑', 'ok');
                      } catch (err: any) {
                        toast(`续跑失败：${err.message}`, 'error');
                      }
                    }}
                    onRefreshSnapshots={() => void loadSnapshots(activeWorkspace, activeReqDir)}
                    onRollbackSnapshot={(id) => void handleRollbackSnapshot(id)}
                    onOpenLogs={() => setActiveTab('tasks')}
                  />
                </>
              )}

              {/* Main Workbench Tabs */}
              <Tabs
                value={activeTab}
                onValueChange={(v) => setActiveTab(v as 'docs' | 'tasks' | 'git')}
              >
                <TabsList>
                  <TabsTrigger value="docs">文档</TabsTrigger>
                  <TabsTrigger value="tasks">任务与执行</TabsTrigger>
                  <TabsTrigger value="git">Git 与日志</TabsTrigger>
                </TabsList>

                <TabsContent value="docs" className="pt-4">
                  <DocsTab
                    files={detail.files}
                    activeFile={activeDocFile}
                    content={docContent}
                    dirty={editorDirty}
                    saving={savingDoc}
                    generatingSummary={generatingSummary}
                    onSelectFile={(f) => void handleSelectDocFile(f)}
                    onChangeContent={setDocContent}
                    onSave={() => void handleSaveDoc()}
                    onCopy={async () => {
                      await copyToClipboard(docContent);
                      toast('已复制文档内容', 'ok');
                    }}
                    onReload={() => void loadDocFile(activeWorkspace, activeReqDir, activeDocFile)}
                    onGenerateSummary={() => void handleGenerateSummary()}
                  />
                </TabsContent>

                <TabsContent value="tasks" className="pt-4">
                  <TasksTab
                    tasks={detail.tasks}
                    config={detail.config}
                    providers={providers}
                    dshProviders={dshProviderNames}
                    dshModelsByProvider={dshModelsByProvider}
                    logs={logs}
                    activeJobId={activeJobId}
                    onNewTask={() => setNewTaskOpen(true)}
                    onClearLogs={() => setLogs([])}
                    onCopyLogs={async () => {
                      const text = logs
                        .map((l) => `${l.ts ? l.ts.slice(11, 19) + ' ' : ''}${l.text || l.message || ''}`)
                        .join('\n');
                      await copyToClipboard(text);
                      toast('已复制控制台日志', 'ok');
                    }}
                    onKillJob={() => void handleKillJob()}
                    onRunTask={async (task) => {
                      try {
                        const res = await api<{ jobId?: string }>('/api/jobs/run-dsh', {
                          method: 'POST',
                          body: JSON.stringify({
                            workDir: activeWorkspace,
                            reqDir: activeReqDir,
                            taskId: task.id,
                          }),
                        });
                        toast(`已启动子任务 ${task.id}`, 'ok');
                        if (res.jobId) attachJobStream(res.jobId);
                      } catch (err: any) {
                        toast(`运行失败：${err.message}`, 'error');
                      }
                    }}
                    onOpenFeedback={(task) => setFeedbackTask(task)}
                    onOpenTaskModel={(task) => setModelTask(task)}
                    onSaveConfig={async (cfg: ReqConfig) => {
                      await api('/api/reqs/config', {
                        method: 'PUT',
                        body: JSON.stringify({
                          workDir: activeWorkspace,
                          reqDir: activeReqDir,
                          config: cfg,
                        }),
                      });
                      toast('配置已保存', 'ok');
                      await loadReqDetail(activeWorkspace, activeReqDir, true);
                    }}
                  />
                </TabsContent>

                <TabsContent value="git" className="pt-4">
                  <GitTab
                    git={detail.git}
                    logs={detail.logs}
                    tasks={detail.tasks}
                    diffFiles={diffFiles}
                    diffMeta={diffMeta}
                    diffLoading={diffLoading}
                    annotations={annotations}
                    activeLogFile={activeLogFile}
                    activeLogContent={activeLogContent}
                    onRefreshGit={() => void loadReqDetail(activeWorkspace, activeReqDir, true)}
                    onRefreshDiff={() => void handleLoadDiff()}
                    onAddAnnotation={(ann) => {
                      setAnnotations((prev) => [
                        ...prev,
                        { ...ann, id: `${Date.now()}-${Math.random()}` },
                      ]);
                      toast(`已添加批注：${ann.file}:${ann.line}`, 'ok');
                    }}
                    onRemoveAnnotation={(id) =>
                      setAnnotations((prev) => prev.filter((a) => a.id !== id))
                    }
                    onClearAnnotations={() => setAnnotations([])}
                    onCopyAnnotations={async () => {
                      const md = annotations
                        .map((a) => `- \`${a.file}:${a.line}\` ${a.comment}`)
                        .join('\n');
                      await copyToClipboard(md);
                      toast('已复制全部批注', 'ok');
                    }}
                    onSendAnnotations={async (taskId) => {
                      const md = annotations
                        .map((a) => `- ${a.file}:${a.line} ${a.comment}`)
                        .join('\n');
                      try {
                        await api('/api/reqs/file', {
                          method: 'PUT',
                          body: JSON.stringify({
                            workDir: activeWorkspace,
                            reqDir: activeReqDir,
                            relPath: `runs/${taskId}-feedback.md`,
                            content: `# Diff 审查批注\n\n${md}\n`,
                          }),
                        });
                        setAnnotations([]);
                        toast(`已将批注写入 ${taskId} 返工反馈`, 'ok');
                      } catch (err: any) {
                        toast(`发送返工失败：${err.message}`, 'error');
                      }
                    }}
                    onSelectLogFile={(p) => void handleSelectLogFile(p)}
                    onCopyLogContent={async () => {
                      await copyToClipboard(activeLogContent);
                      toast('已复制日志内容', 'ok');
                    }}
                  />
                </TabsContent>
              </Tabs>
            </div>
          )}
        </main>
      </div>

      {/* Radix Dialogs */}
      <AddWorkspaceDialog
        open={addWsOpen}
        onOpenChange={setAddWsOpen}
        onSubmit={async (dirPath) => {
          await api('/api/workspaces', {
            method: 'POST',
            body: JSON.stringify({ path: dirPath }),
          });
          toast('已添加仓库', 'ok');
          await loadWorkspaces();
        }}
      />

      <NewReqDialog
        open={newReqOpen}
        onOpenChange={setNewReqOpen}
        dshProviders={dshProviderNames}
        dshModelsByProvider={dshModelsByProvider}
        onSubmit={async (payload) => {
          await api('/api/reqs/init', {
            method: 'POST',
            body: JSON.stringify({ workDir: activeWorkspace, ...payload }),
          });
          toast('已创建需求', 'ok');
          await loadRequirements(activeWorkspace);
        }}
      />

      <NewTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        dshProviders={dshProviderNames}
        dshModelsByProvider={dshModelsByProvider}
        onSubmit={async (payload) => {
          await api('/api/reqs/create-task', {
            method: 'POST',
            body: JSON.stringify({
              workDir: activeWorkspace,
              reqDir: activeReqDir,
              ...payload,
            }),
          });
          toast('已创建子任务', 'ok');
          await loadReqDetail(activeWorkspace, activeReqDir, true);
        }}
      />

      <TaskFeedbackDialog
        task={feedbackTask}
        onClose={() => setFeedbackTask(null)}
        onSubmit={async (taskId, feedback) => {
          await api('/api/reqs/file', {
            method: 'PUT',
            body: JSON.stringify({
              workDir: activeWorkspace,
              reqDir: activeReqDir,
              relPath: `runs/${taskId}-feedback.md`,
              content: feedback,
            }),
          });
          toast(`已写入 ${taskId} 返工意见`, 'ok');
        }}
      />

      <TaskModelDialog
        task={modelTask}
        reqConfig={detail?.config || {}}
        dshProviders={dshProviderNames}
        dshModelsByProvider={dshModelsByProvider}
        onClose={() => setModelTask(null)}
        onSubmit={async (taskId, override) => {
          await api('/api/reqs/task-config', {
            method: 'PUT',
            body: JSON.stringify({
              workDir: activeWorkspace,
              reqDir: activeReqDir,
              taskId,
              override,
            }),
          });
          toast(`已保存 ${taskId} 模型覆盖`, 'ok');
          await loadReqDetail(activeWorkspace, activeReqDir, true);
        }}
      />

      <ProvidersDialog
        open={providersOpen}
        onOpenChange={setProvidersOpen}
        providers={providers}
        dshChannels={dshChannels}
        onProbeProviders={async () => {
          const res = await api<{ providers?: ProviderInfo[] }>(
            '/api/providers?health=1&refresh=1',
          );
          if (Array.isArray(res.providers)) setProviders(res.providers);
          toast('已完成适配器探活', 'ok');
        }}
        onRefreshChannels={async () => {
          await loadProvidersAndDsh();
          toast('已刷新通道状态', 'ok');
        }}
        onSaveChannel={async (payload) => {
          await api('/api/dsh/channels', {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          toast(`已保存通道 ${payload.channel}`, 'ok');
          await loadProvidersAndDsh();
        }}
        onDeleteChannel={async (channel) => {
          const ok = await confirm({
            title: '删除 dsh 通道',
            message: `确定删除通道 ${channel} 吗？`,
            confirmText: '删除',
            danger: true,
          });
          if (!ok) return;
          await api('/api/dsh/channels', {
            method: 'DELETE',
            body: JSON.stringify({ channel }),
          });
          toast(`已删除通道 ${channel}`, 'ok');
          await loadProvidersAndDsh();
        }}
        onProbeChannelModels={async (payload) => {
          const res = await api<{ models?: string[]; error?: string }>(
            '/api/dsh/channels/probe-models',
            {
              method: 'POST',
              body: JSON.stringify(payload),
            },
          );
          if (res.error) {
            toast(`探测失败：${res.error}`, 'error');
            return [];
          }
          const ids = Array.isArray(res.models) ? res.models : [];
          toast(`探测到 ${ids.length} 个模型`, 'ok');
          return ids;
        }}
        onAddCustomProvider={async (payload) => {
          await api('/api/providers/custom', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          toast(`已添加适配器 ${payload.id}`, 'ok');
          await loadProvidersAndDsh();
        }}
        onDeleteCustomProvider={async (id) => {
          const ok = await confirm({
            title: '删除自定义适配器',
            message: `确定删除适配器 ${id} 吗？`,
            confirmText: '删除',
            danger: true,
          });
          if (!ok) return;
          await api('/api/providers/custom', {
            method: 'DELETE',
            body: JSON.stringify({ id }),
          });
          toast(`已删除适配器 ${id}`, 'ok');
          await loadProvidersAndDsh();
        }}
        onInstallShortcut={async () => {
          const res = await api<{ shortcutPath?: string }>('/api/system/install-shortcut', {
            method: 'POST',
            body: JSON.stringify({ action: 'start' }),
          });
          toast(`已创建桌面快捷方式：${res.shortcutPath || ''}`, 'ok');
        }}
      />
    </div>
  );
}

export default function App() {
  return (
    <TooltipProvider>
      <ToastProvider>
        <ConfirmProvider>
          <StudioApp />
        </ConfirmProvider>
      </ToastProvider>
    </TooltipProvider>
  );
}
