export interface WorkspaceItem {
  path: string;
  exists?: boolean;
}

export interface HealthInfo {
  ok?: boolean;
  agy?: { available?: boolean; ok?: boolean; version?: string; binPath?: string; executable?: string; error?: string };
  dsh?: { available?: boolean; ok?: boolean; version?: string; binPath?: string; executable?: string; error?: string };
  dshPath?: string | null;
  git?: { ok?: boolean; version?: string };
  serverStartedAt?: string;
  port?: number;
}

export interface RequirementSummary {
  req_dir: string;
  title?: string;
  stage?: string;
  tasks?: string;
  attempts?: number;
  tokens?: number;
  scope_warn?: number;
}

export interface TaskItem {
  id: string;
  file: string;
  title?: string;
  status?: string;
  attempts?: number;
  tokens?: number;
  allowedFiles?: string[];
  dshProvider?: string;
  dshModel?: string;
  dshEffort?: string;
  scopeViolations?: string[];
  hasFeedback?: boolean;
}

export interface ReqConfig {
  agyModel?: string;
  agyEffort?: string;
  dshProvider?: string;
  dshModel?: string;
  dshEffort?: string;
  dshIdleTimeoutSeconds?: number | null;
  dshHardTimeoutSeconds?: number | null;
  dshMaxResumeRetries?: number | null;
  agyTimeoutMinutes?: number | null;
  agyMaxRetries?: number | null;
  autoSelfHeal?: boolean;
  selfHealResumeMode?: string;
  maxParallelTasks?: number | null;
  scopeEnforcement?: string;
  scopeIgnoreGlobs?: string[];
  stages?: Record<string, { provider?: string; model?: string; effort?: string }>;
  taskOverrides?: Record<string, { dshProvider?: string; dshModel?: string; dshEffort?: string }>;
}

export interface RawReqDetailResponse {
  ok?: boolean;
  reqDir: string;
  reqRoot?: string;
  reqConfig?: ReqConfig;
  prdGate?: {
    ready: boolean;
    status: string;
    ac_count: number;
    ac_ids: string[];
    issues: string[];
  };
  docs?: { relPath: string; group?: string; exists?: boolean; size?: number; mtime?: string }[];
  tasks?: {
    taskId: string;
    relPath: string;
    title?: string;
    status?: string;
    size?: number;
    mtime?: string;
    effectiveDsh?: { provider?: string; model?: string; effort?: string };
  }[];
  reports?: { relPath: string; name: string; size?: number; mtime?: string }[];
  logs?: { relPath: string; name: string; size?: number; mtime?: string }[];
  sessions?: Record<string, any>;
  git?: {
    isGitRepo?: boolean;
    branch?: string | null;
    statusLines?: string[];
    diffStat?: string;
  };
  verifyEvidence?: any;
}

export interface ReqDetail {
  reqDir: string;
  title?: string;
  stage?: string;
  prdStatus?: string;
  gate?: {
    ok: boolean;
    issues?: string[];
  };
  files: { name: string; relPath: string; exists?: boolean }[];
  tasks: TaskItem[];
  git?: {
    isGitRepo?: boolean;
    branch?: string | null;
    statusLines?: string[];
    diffStat?: string;
  };
  logs: { name: string; relPath: string; size?: number; mtime?: string }[];
  config: ReqConfig;
}

export interface PipelineRun {
  runId?: string;
  status: string;
  mode?: string;
  phase?: string;
  startedAt?: string;
  finishedAt?: string;
  lastActivityAt?: string;
  reworkRound?: number;
  maxReworkRounds?: number;
  completedTasks?: number;
  totalTasks?: number;
  restarting?: boolean;
  pendingResume?: {
    checkpointId?: string;
    reason?: string;
    phase?: string;
  } | null;
  events?: LogEvent[];
}

export interface LogEvent {
  seq?: number;
  ts?: string;
  level?: string;
  kind?: string;
  source?: string;
  text?: string;
  message?: string;
}

export interface DiffLine {
  type: 'add' | 'del' | 'ctx';
  oldLine?: number | null;
  newLine?: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  file: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface DiffAnnotation {
  id: string;
  file: string;
  line: number | string;
  snippet: string;
  comment: string;
}

export interface ProviderInfo {
  id: string;
  name?: string;
  kind?: string;
  builtin?: boolean;
  available?: boolean;
  executable?: string;
  description?: string;
  command?: string;
  argsTemplate?: string[];
}

export interface DshChannel {
  baseURL?: string;
  apiKeyEnv?: string;
  protocol?: string;
  models?: string[];
}

export interface SnapshotItem {
  id: string;
  createdAt?: string;
  reason?: string;
  branch?: string;
}
