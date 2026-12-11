import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..', '..');

export const HOST = '127.0.0.1';
export const PORT = Number(process.env.PIPELINE_PANEL_PORT || 3842);
export const SERVER_STARTED_AT = new Date().toISOString();

export const HEALTH_CACHE_SUCCESS_TTL_MS = 30_000;
export const HEALTH_CACHE_FAILURE_TTL_MS = 5_000;
export const AGY_VERSION_TIMEOUT_MS = 15_000;

export const DEFAULT_SHORTCUT_NAME = 'Req Pipeline Studio';
export const SHORTCUT_SCRIPT_PATH = path.join(ROOT_DIR, 'install-desktop-shortcut.ps1');
export const TOGGLE_SCRIPT_PATH = path.join(ROOT_DIR, 'toggle.ps1');

export const AGY_MODES = ['accept-edits', 'auto', 'plan', 'dangerously-skip-permissions'];
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DSH_EFFORTS = ['off', 'low', 'medium', 'high', 'max'];

export const PIPELINE_STAGES = ['planning', 'coding', 'verify', 'diagnose'];

// 各通道在 dsh 中实际配置的模型名（大小写敏感），用于纠正大小写不一致
export const DSH_PROVIDER_MODELS = {
  compc: ['DeepSeek-V4.1-Flash'],
  wb: ['deepseek-v4.1-flash'],
};

export const DSH_DEFAULT_CHANNELS = {
  compc: {
    baseURL: 'http://172.31.184.162:38080/v1',
    apiKeyEnv: 'COMPC_API_KEY',
    models: ['DeepSeek-V4.1-Flash'],
  },
  wb: {
    baseURL: 'http://127.0.0.1:8788/v1',
    apiKeyEnv: 'WB_API_KEY',
    models: ['deepseek-v4.1-flash'],
  },
};

// 可调参数统一用 null 表示「未自定义」，由调用方回落到内置默认值。
export const DEFAULT_REQ_CONFIG = {
  agyModel: '',
  agyEffort: '',
  dshProvider: '',
  dshModel: '',
  dshEffort: '',
  dshIdleTimeoutSeconds: null,
  dshHardTimeoutSeconds: null,
  dshMaxResumeRetries: null,
  agyTimeoutMinutes: null,
  agyMaxRetries: null,
  taskOverrides: {},
  autoSelfHeal: true,
  // 自愈重启后的检查点认领方式：auto=启动即自动续跑，confirm=需人工确认。
  selfHealResumeMode: 'auto',
  maxParallelTasks: null,
  // 任务边界门禁：warn=记录越界并放行，strict=越界任务直接判失败。
  scopeEnforcement: 'warn',
  scopeIgnoreGlobs: [],
  // 可选阶段路由：缺省时自动回落到旧版 agy/dsh 配置，保证向后兼容。
  stages: {},
};

export const PIPELINE_MODES = ['full', 'plan_only', 'tasks_only', 'verify_only', 'resume'];
export const PIPELINE_TERMINAL_STATUSES = new Set(['PASSED', 'FAILED', 'BLOCKED', 'CANCELLED']);
export const PIPELINE_EVENT_LIMIT = 800;
export const PIPELINE_EVENT_TEXT_LIMIT = 4096;
export const PIPELINE_EVENTS_JSONL_MAX_BYTES = 20 * 1024 * 1024;
export const PIPELINE_EVENTS_JSONL_KEEP = 20;
export const PIPELINE_DEFAULT_MAX_REWORK_ROUNDS = 2;
export const PIPELINE_MAX_PARALLEL_TASKS_LIMIT = 4;
export const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

// 允许用环境变量指向独立配置文件，便于同机多实例/自动化测试互不污染。
export const CONFIG_FILE = process.env.PIPELINE_PANEL_CONFIG
  ? path.resolve(process.env.PIPELINE_PANEL_CONFIG)
  : path.join(ROOT_DIR, '.panel-config.json');

export const SKILL_DIR = path.join(os.homedir(), '.gemini', 'config', 'skills', 'run-req-pipeline');
export const SCRIPTS = {
  init: path.join(SKILL_DIR, 'scripts', 'req-init.ps1'),
  status: path.join(SKILL_DIR, 'scripts', 'req-status.ps1'),
  runDsh: path.join(SKILL_DIR, 'scripts', 'run-dsh.ps1'),
};
export const HEADLESS_PATCH = path.join(os.homedir(), '.dsh', 'profiles', 'headless', 'cordis.patch.yml');

export const DSH_CANDIDATES = [
  process.env.DSH_BIN,
  'D:\\Programme Files\\deepseek-harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
  'C:\\Program Files\\deepseek-harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
  'D:\\Program Files\\deepseek-harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
].filter(Boolean);

export const DEFAULT_WORKSPACES = [
  'D:\\workspace\\ai-research',
  'D:\\unworkspace\\sdDatasetServer',
  'D:\\workspace\\sdMainWeb',
  'D:\\workspace\\sdDatasetWeb',
  'D:\\workspace\\sdFlowWeb',
  'D:\\workspace\\sdUapConsoleServer',
  'D:\\workspace\\sdUapConsoleWeb',
];

export const DSH_MODELS_CACHE_TTL_MS = 60_000;
export const DSH_IDLE_TIMEOUT_DEFAULT = 300;
export const DSH_IDLE_TIMEOUT_MAX = 1800;
export const DSH_HARD_TIMEOUT_DEFAULT = 1200;
export const DSH_HARD_TIMEOUT_MAX = 5400;
export const DSH_WRAPUP_TIMEOUT_SECONDS = 120;
export const DSH_TIMEOUT_MARGIN_SECONDS = 30;
export const DSH_LOG_POLL_MS = 200;
export const DSH_MAX_RESUME_RETRIES_DEFAULT = 1;
export const DSH_MAX_RESUME_RETRIES_LIMIT = 2;

export const AGY_TIMEOUT_DEFAULT_MINUTES = 20;
export const AGY_TIMEOUT_MAX_MINUTES = 120;
export const AGY_MAX_RETRIES_DEFAULT = 1;
export const AGY_MAX_RETRIES_LIMIT = 2;
export const AGY_RETRY_DELAY_DEFAULT_MS = 2000;

export const DSH_RESUME_MIN_REMAINING_SECONDS = 240;
export const DSH_RESUME_MIN_SHORT_BUDGET_SECONDS = 10;

export const MAX_CONSECUTIVE_REPAIRS = 2;
export const SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS = 120;
export const SELF_HEAL_CATEGORIES = ['timeout', 'code_error', 'env_error', 'config_error', 'service_error', 'unknown'];
export const RESUME_CHECKPOINT_VERSION = 1;
export const RESUME_CHECKPOINT_TTL_MS = 10 * 60 * 1000;
export const SELF_HEAL_REPAIR_MIN_TIMEOUT_SECONDS = 600;
export const SELF_HEAL_REPAIR_CANCEL_POLL_MS = 200;

export const SUMMARY_FILE_NAME = '05-summary.md';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
