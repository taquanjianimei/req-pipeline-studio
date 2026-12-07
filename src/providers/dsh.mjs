import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DSH_CANDIDATES,
  DSH_HARD_TIMEOUT_DEFAULT,
  DSH_HARD_TIMEOUT_MAX,
  DSH_IDLE_TIMEOUT_DEFAULT,
  DSH_IDLE_TIMEOUT_MAX,
  DSH_LOG_POLL_MS,
  DSH_MAX_RESUME_RETRIES_DEFAULT,
  DSH_MAX_RESUME_RETRIES_LIMIT,
  DSH_MODELS_CACHE_TTL_MS,
  DSH_PROVIDER_MODELS,
  HEADLESS_PATCH,
  SCRIPTS,
} from '../config/constants.mjs';
import { validateDshOptions } from '../config/req-config.mjs';
import { createHttpError } from '../infra/http.mjs';
import { killProcessTree, parseLastJsonLine, probeTcpPort } from '../infra/process.mjs';
import { BaseAgentProvider } from './contract.mjs';

let dshModelsCache = { expiresAt: 0, value: null };

function resolveDshExecutable() {
  const dynamicBin = typeof process.env.DSH_BIN === 'string' ? process.env.DSH_BIN.trim() : '';
  const candidates = dynamicBin ? [dynamicBin, ...DSH_CANDIDATES] : DSH_CANDIDATES;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (fsSync.existsSync(resolved)) return resolved;
  }
  return null;
}

function parseDshProvidersFromPatch(text) {
  const providers = {};
  const lines = String(text || '').split(/\r?\n/);
  let inProviders = false;
  let current = null;
  let inModels = false;
  for (const line of lines) {
    if (/^\s*providers:\s*$/.test(line)) { inProviders = true; continue; }
    if (!inProviders) continue;
    if (line.trim() && !line.trim().startsWith('#') && /^ {0,4}\S/.test(line)) { inProviders = false; current = null; continue; }
    const prov = line.match(/^ {6}([A-Za-z0-9_.-]+):\s*$/);
    if (prov) { current = prov[1]; providers[current] = { baseURL: '', apiKeyEnv: '', models: [] }; inModels = false; continue; }
    if (!current) continue;
    const kv = line.match(/^ {8}(baseURL|apiKeyEnv):\s*(\S+)/);
    if (kv) { providers[current][kv[1]] = kv[2].replace(/^["']|["']$/g, ''); continue; }
    if (/^ {8}models:\s*$/.test(line)) { inModels = true; continue; }
    if (inModels) {
      const id = line.match(/^ {10}- id:\s*(\S+)/);
      if (id) providers[current].models.push(id[1].replace(/^["']|["']$/g, ''));
    }
  }
  return providers;
}

async function fetchRemoteModelIds(provider) {
  if (!provider.baseURL) return { ids: [], error: 'no_base_url' };
  const base = provider.baseURL.replace(/\/+$/, '');
  const urls = /\/v\d+$/.test(base) ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`];
  const headers = {};
  const key = provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : '';
  if (key) headers.Authorization = `Bearer ${key}`;
  let error = '';
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(2500) });
      if (res.status === 401 || res.status === 403) { error = key ? `auth_rejected(${res.status})` : `missing_api_key(${provider.apiKeyEnv || 'unknown'})`; continue; }
      if (!res.ok) { error = error || `http_${res.status}`; continue; }
      const json = await res.json();
      const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
      const ids = list.map((m) => (typeof m === 'string' ? m : m?.id || m?.name)).filter(Boolean).map(String);
      if (ids.length) return { ids, error: '' };
    } catch { error = error || 'unreachable'; }
  }
  return { ids: [], error: error || 'empty' };
}

async function getDshModels({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && dshModelsCache.value && dshModelsCache.expiresAt > now) return dshModelsCache.value;
  let configured = {};
  try {
    configured = parseDshProvidersFromPatch(await fs.readFile(HEADLESS_PATCH, 'utf8'));
  } catch { /* 配置缺失时退回内置默认 */ }
  for (const [name, models] of Object.entries(DSH_PROVIDER_MODELS)) {
    if (!configured[name]) configured[name] = { baseURL: '', apiKeyEnv: '', models: [] };
    if (!configured[name].models.length) configured[name].models = [...models];
  }
  const entries = await Promise.all(Object.entries(configured).map(async ([name, p]) => {
    const { ids: remote, error } = await fetchRemoteModelIds(p);
    const models = [...new Set([...p.models, ...remote])];
    return [name, { models, configured: p.models, remoteCount: remote.length, remoteError: remote.length ? '' : error }];
  }));
  const value = { providers: Object.fromEntries(entries) };
  dshModelsCache = { value, expiresAt: Date.now() + DSH_MODELS_CACHE_TTL_MS };
  return value;
}

function summarizeJsonlLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    const t = obj.type || 'event';
    if (t === 'session') {
      return { level: 'info', kind: 'session', text: `会话已创建/续接: ${obj.sessionId}` };
    }
    if (t === 'status') {
      if (obj.phase === 'step_start') return { level: 'muted', kind: 'step', text: `第 ${obj.turn}.${obj.step} 步开始...` };
      if (obj.phase === 'step_end') {
        const tok = obj.usage?.totalTokens ? ` (tokens: ${obj.usage.totalTokens})` : '';
        return { level: 'muted', kind: 'step', text: `第 ${obj.turn}.${obj.step} 步结束${tok}` };
      }
      if (obj.phase === 'turn_end') return { level: 'info', kind: 'turn', text: `轮次结束: ${obj.reason?.kind || 'unknown'}` };
      return null;
    }
    if (t === 'tool_call') {
      const inputStr = typeof obj.input === 'string' ? obj.input : JSON.stringify(obj.input || {});
      const preview = inputStr.length > 160 ? inputStr.slice(0, 160) + '...' : inputStr;
      return { level: 'tool', kind: 'tool_call', text: `调用工具 ${obj.tool}: ${preview}` };
    }
    if (t === 'tool_result') {
      const ok = obj.status !== 'error';
      const msg = ok
        ? `工具返回成功 (${obj.callId || ''})`
        : `工具报错: ${obj.error?.code || ''} ${obj.error?.reason || obj.result || ''}`.slice(0, 220);
      return { level: ok ? 'muted' : 'error', kind: 'tool_result', text: msg };
    }
    if (t === 'text') {
      const preview = (obj.text || '').replace(/\s+/g, ' ').slice(0, 240);
      return { level: 'text', kind: 'text', text: preview };
    }
    if (t === 'error') {
      return { level: 'error', kind: 'error', text: `错误: ${obj.message || ''}` };
    }
    if (t === 'final') {
      return { level: obj.reason?.kind === 'completed' ? 'success' : 'error', kind: 'final', text: `执行结束 (${obj.reason?.kind || 'unknown'})` };
    }
    return null;
  } catch {
    return { level: 'muted', kind: 'raw', text: trimmed.slice(0, 240) };
  }
}

function buildWrapUpFeedback(reqDir, taskId, timeoutKind) {
  const reason = timeoutKind === 'hard' ? '硬超时' : '空闲超时';
  return [
    `上一次运行因${reason}被系统终止，本任务还没有生成报告文件。`,
    '',
    `请立即进入收尾：不要再扩展新功能，先跑最小必要自测，然后把修改文件清单、关键改动说明、执行的自测命令与结果写入 \`.workflow/reqs/${reqDir}/runs/${taskId}-report.md\`。`,
    '如果仍有未完成事项，请在报告中如实列出，不要虚构已完成。',
  ].join('\n');
}

function parseDshResumeRetriesParam(value, name = 'dshMaxResumeRetries') {
  if (value === undefined || value === null || value === '') return DSH_MAX_RESUME_RETRIES_DEFAULT;
  const normalized = typeof value === 'string' ? value.trim() : value;
  const num = typeof normalized === 'number'
    ? normalized
    : (typeof normalized === 'string' && /^\d+$/.test(normalized) ? Number(normalized) : NaN);
  if (!Number.isInteger(num) || num < 0 || num > DSH_MAX_RESUME_RETRIES_LIMIT) {
    throw createHttpError(400, `${name} 必须是 0..${DSH_MAX_RESUME_RETRIES_LIMIT} 的整数`);
  }
  return num;
}

// 未配置（缺省/null/空串）时返回 undefined，让 startDshJob 用默认值并区分「调用方显式配置」。
function resolveDshMaxResumeRetries(value) {
  return value === undefined || value === null || value === ''
    ? undefined
    : parseDshResumeRetriesParam(value);
}

function buildResumeRetryFeedback(reqDir, taskId, attempt) {
  return [
    `上一次运行因空闲超时被系统终止（第 ${attempt} 次续接），本任务还没有生成报告文件。`,
    '',
    '请在同一会话里继续：先查看已有进度，接着完成剩余工作，不要重复已经完成的步骤。',
    `完成后必须把修改文件清单、关键改动说明、执行的自测命令与结果写入 \`.workflow/reqs/${reqDir}/runs/${taskId}-report.md\`。`,
    '如果仍有未完成事项，请在报告中如实列出，不要虚构已完成。',
  ].join('\n');
}

function parseDshIntegerParam(value, name, fallback, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = typeof value === 'string' ? value.trim() : value;
  const num = typeof normalized === 'number'
    ? normalized
    : (typeof normalized === 'string' && /^\d+$/.test(normalized) ? Number(normalized) : NaN);
  if (!Number.isInteger(num) || num < 1 || num > max) {
    throw createHttpError(400, `${name} 必须是 1..${max} 的整数`);
  }
  return num;
}

function normalizeDshTimeouts({ idleTimeoutSeconds, hardTimeoutSeconds, timeoutSeconds }) {
  const idle = parseDshIntegerParam(
    idleTimeoutSeconds,
    'idleTimeoutSeconds',
    DSH_IDLE_TIMEOUT_DEFAULT,
    DSH_IDLE_TIMEOUT_MAX
  );
  // 兼容旧参数 timeoutSeconds：未显式传 hardTimeoutSeconds 时作为硬超时上限。
  const legacyHard = timeoutSeconds === undefined || timeoutSeconds === null || timeoutSeconds === ''
    ? DSH_HARD_TIMEOUT_DEFAULT
    : timeoutSeconds;
  const hard = parseDshIntegerParam(
    hardTimeoutSeconds === undefined || hardTimeoutSeconds === null || hardTimeoutSeconds === ''
      ? legacyHard
      : hardTimeoutSeconds,
    'hardTimeoutSeconds',
    DSH_HARD_TIMEOUT_DEFAULT,
    DSH_HARD_TIMEOUT_MAX
  );
  if (hard < idle) {
    throw createHttpError(400, 'hardTimeoutSeconds 必须大于或等于 idleTimeoutSeconds');
  }
  return { idleTimeoutSeconds: idle, hardTimeoutSeconds: hard };
}

function parseDshBoolean(value, fallback, label = 'autoWrapUp') {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw createHttpError(400, `${label} 必须是布尔值`);
}

// 请求未显式传 autoSelfHeal 时回落 reqConfig.autoSelfHeal（默认 true）。
function resolveAutoSelfHealOption(value, reqConfigValue) {
  if (value === undefined || value === null || value === '') return reqConfigValue !== false;
  return parseDshBoolean(value, true, 'autoSelfHeal');
}

// 每次 spawn 时重新展开 process.env，运行期设置的 DSH_BIN 也能透传给 run-dsh.ps1。
function buildDshEnv(dshEffort = '') {
  const env = {
    ...process.env,
    CI: 'true',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    PAGER: 'cat',
    NO_COLOR: '1',
  };
  if (dshEffort) env.DSH_REASONING_EFFORT = dshEffort;
  else delete env.DSH_REASONING_EFFORT;
  return env;
}

// 外部 run-dsh.ps1 尚未声明 -ReasoningEffort；测试可通过环境变量注入等价 mock 脚本。
function resolveRunDshScript() {
  const override = process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT;
  return override && override.trim() ? path.resolve(override.trim()) : SCRIPTS.runDsh;
}


function extractJsonlSessionId(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('{')) return '';
  try {
    const obj = JSON.parse(trimmed);
    return (obj.type === 'session' || obj.type === 'final') && typeof obj.sessionId === 'string'
      ? obj.sessionId
      : '';
  } catch {
    return '';
  }
}


function runDshProcess(job, { args, phase, idleMs, hardMs, runsDir, emit, dshEffort = '' }) {
  return new Promise((resolve) => {
    job.processAttempts = (job.processAttempts || 0) + 1;
    const existingLogs = new Set(
      fsSync.readdirSync(runsDir).filter((f) => f.startsWith(`${job.taskId}-`) && f.endsWith('.jsonl'))
    );
    job.phase = phase;
    job.watchedLogFile = null;
    job.watchedOffset = 0;
    job.lastActivityAt = Date.now();

    let stdoutBuf = '';
    let stderrBuf = '';
    let pendingLog = Buffer.alloc(0);
    let phaseTimeoutKind = 'none';
    let settled = false;
    let idleTimer = null;
    let hardTimer = null;
    let tailTimer = null;

    const stopTimeoutTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    };

    const resetIdle = () => {
      if (settled || !idleMs || job.killRequested || phaseTimeoutKind !== 'none') return;
      job.lastActivityAt = Date.now();
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => onTimeout('idle'), idleMs);
    };

    const drainLog = () => {
      try {
        if (!job.watchedLogFile) {
          const candidates = fsSync
            .readdirSync(runsDir)
            .filter((f) => f.startsWith(`${job.taskId}-`) && f.endsWith('.jsonl') && !existingLogs.has(f))
            .sort();
          if (candidates.length > 0) {
            job.watchedLogFile = path.join(runsDir, candidates[candidates.length - 1]);
            job.logFiles.push(job.watchedLogFile);
            emit({
              level: 'muted',
              kind: 'log_attached',
              text: `已挂载实时事件流: ${candidates[candidates.length - 1]}`,
            });
            // 日志已创建说明子进程已启动，结束冷启动保护期，改按精确空闲阈值计时。
            resetIdle();
          }
        }
        if (!job.watchedLogFile || !fsSync.existsSync(job.watchedLogFile)) return;
        const stat = fsSync.statSync(job.watchedLogFile);
        if (stat.size <= job.watchedOffset) return;
        const fd = fsSync.openSync(job.watchedLogFile, 'r');
        const buf = Buffer.alloc(stat.size - job.watchedOffset);
        try {
          fsSync.readSync(fd, buf, 0, buf.length, job.watchedOffset);
        } finally {
          fsSync.closeSync(fd);
        }
        job.watchedOffset = stat.size;
        // 只要日志还在长（包含尚未换行的半行）就算活跃，不能等整行落盘，否则会被 idle 误杀。
        resetIdle();
        const merged = pendingLog.length > 0 ? Buffer.concat([pendingLog, buf]) : buf;
        const lastNewline = merged.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          // 整块都是半行，留到下次轮询再解析；字节已消费，不能回退偏移量。
          pendingLog = merged;
          return;
        }
        pendingLog = merged.subarray(lastNewline + 1);
        for (const line of merged.subarray(0, lastNewline).toString('utf8').split(/\r?\n/)) {
          const summary = summarizeJsonlLine(line);
          if (summary) emit(summary);
          const sid = extractJsonlSessionId(line);
          if (sid) job.sessionId = sid;
        }
      } catch {
        // run-dsh.ps1 可能正在写入，下一轮再读
      }
    };

    const onTimeout = (kind) => {
      if (settled || phaseTimeoutKind !== 'none' || job.killRequested) return;
      phaseTimeoutKind = kind;
      if (phase === 'initial') job.timeoutKind = kind;
      stopTimeoutTimers();
      emit({
        level: 'error',
        kind: 'timeout',
        text: kind === 'idle'
          ? `任务 ${job.taskId} 空闲超过 ${Math.round(idleMs / 1000)}s，已终止`
          : `任务 ${job.taskId} 超过硬超时 ${Math.round(hardMs / 1000)}s，已终止`,
      });
      if (child.pid) killProcessTree(child.pid);
    };

    const child = spawn('pwsh', args, {
      cwd: job.workDir,
      shell: false,
      windowsHide: true,
      env: buildDshEnv(dshEffort),
    });
    job.child = child;

    // pwsh 冷启动 + run-dsh.ps1 建日志约 1.5s，首轮用保护期避免误杀短 idle 配置。
    if (idleMs) idleTimer = setTimeout(() => onTimeout('idle'), Math.min(hardMs, Math.max(idleMs, 5000)));
    hardTimer = setTimeout(() => onTimeout('hard'), hardMs);
    tailTimer = setInterval(drainLog, DSH_LOG_POLL_MS);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      // run-dsh.ps1 的标准输出只在收尾吐结果，但长任务里 pwsh 侧活动同样是存活信号。
      if (chunk && chunk.length > 0) resetIdle();
    });

    child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      stderrBuf += txt;
      resetIdle();
      for (const line of txt.split(/\r?\n/)) {
        if (line.trim()) emit({ level: 'error', kind: 'stderr', text: line.trim().slice(0, 300) });
      }
    });

    child.on('exit', stopTimeoutTimers);
    child.on('error', (err) => {
      stderrBuf += `\n[spawn error] ${err.message}`;
      emit({ level: 'error', kind: 'spawn_error', text: err.message });
    });

    let finished = false;
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      settled = true;
      stopTimeoutTimers();
      if (tailTimer) {
        clearInterval(tailTimer);
        tailTimer = null;
      }
      drainLog();
      const exitCode = Number.isInteger(code) ? code : 1;
      job.exitCode = exitCode;
      job.finishedAt = new Date().toISOString();
      const parsed = parseLastJsonLine(stdoutBuf);
      if (parsed?.session_id) job.sessionId = job.sessionId || parsed.session_id;
      resolve({ exitCode, parsed, stdout: stdoutBuf, stderr: stderrBuf, timeoutKind: phaseTimeoutKind });
    });
  });
}


export class DshProvider extends BaseAgentProvider {
  constructor() {
    super({
      id: 'dsh',
      name: 'DeepSeek Harness (dsh CLI)',
      capabilities: {
        supportsResume: true,
        supportsEffort: true,
        supportsModelList: true,
        supportsPermissions: true,
        streamFormat: 'jsonl',
      },
    });
  }

  async health() {
    const dshPath = resolveDshExecutable();
    const [wbOnline, compcOnline] = await Promise.all([
      probeTcpPort('127.0.0.1', 8788, 600),
      probeTcpPort('172.31.184.162', 38080, 900),
    ]);
    return {
      available: Boolean(dshPath),
      binPath: dshPath,
      version: null,
      error: dshPath ? null : '未找到 dsh 可执行文件',
      channels: {
        compc: {
          provider: 'compc',
          model: 'DeepSeek-V4.1-Flash',
          endpoint: '172.31.184.162:38080',
          reachable: compcOnline,
          isDefault: true,
        },
        wb: {
          provider: 'wb',
          model: 'deepseek-v4.1-flash',
          endpoint: '127.0.0.1:8788',
          reachable: wbOnline,
          isDefault: false,
        },
      },
    };
  }

  async listModels({ refresh = false } = {}) {
    return getDshModels({ refresh });
  }

  validateOptions(options = {}) {
    return validateDshOptions(options);
  }

  spawn(job, runOptions) {
    return runDshProcess(job, runOptions);
  }
}

export {
  resolveDshExecutable,
  parseDshProvidersFromPatch,
  fetchRemoteModelIds,
  getDshModels,
  summarizeJsonlLine,
  extractJsonlSessionId,
  buildWrapUpFeedback,
  parseDshResumeRetriesParam,
  resolveDshMaxResumeRetries,
  buildResumeRetryFeedback,
  parseDshIntegerParam,
  normalizeDshTimeouts,
  parseDshBoolean,
  resolveAutoSelfHealOption,
  buildDshEnv,
  resolveRunDshScript,
  runDshProcess,
};
