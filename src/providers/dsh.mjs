import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CONFIG_FILE,
  DSH_CANDIDATES,
  DSH_DEFAULT_CHANNELS,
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

function invalidateDshModelsCache() {
  dshModelsCache = { expiresAt: 0, value: null };
}

function maskApiKey(key) {
  const raw = typeof key === 'string' ? key.trim() : '';
  if (!raw) return '';
  if (raw.length <= 8) return '****';
  return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

function loadDshChannelOverridesSync() {
  try {
    const raw = fsSync.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.dshChannels === 'object' && !Array.isArray(parsed.dshChannels)) {
      return parsed.dshChannels;
    }
  } catch {
    // ignore missing or malformed config
  }
  return {};
}

const DSH_CHANNEL_PROTOCOLS = new Set(['openai-chat', 'openai-responses', 'anthropic', 'gemini']);

function resolveDshChannelsConfigSync() {
  const merged = {};
  for (const [name, def] of Object.entries(DSH_DEFAULT_CHANNELS)) {
    merged[name] = {
      displayName: def.displayName || name,
      protocol: def.protocol || 'openai-chat',
      baseURL: def.baseURL || '',
      apiKeyEnv: def.apiKeyEnv || '',
      apiKey: '',
      models: [...(def.models || [])],
    };
  }
  try {
    const patchText = fsSync.readFileSync(HEADLESS_PATCH, 'utf8');
    const fromPatch = parseDshProvidersFromPatch(patchText);
    for (const [name, p] of Object.entries(fromPatch)) {
      if (!merged[name]) {
        merged[name] = { baseURL: '', apiKeyEnv: '', apiKey: '', models: [] };
      }
      if (p.baseURL) merged[name].baseURL = p.baseURL;
      if (p.apiKeyEnv) merged[name].apiKeyEnv = p.apiKeyEnv;
      if (Array.isArray(p.models) && p.models.length) merged[name].models = [...p.models];
    }
  } catch {
    // 配置缺失时退回内置默认
  }
  for (const [name, models] of Object.entries(DSH_PROVIDER_MODELS)) {
    if (!merged[name]) merged[name] = { baseURL: '', apiKeyEnv: '', apiKey: '', models: [] };
    if (!merged[name].models.length) merged[name].models = [...models];
  }
  const overrides = loadDshChannelOverridesSync();
  for (const [name, ov] of Object.entries(overrides)) {
    if (!ov || typeof ov !== 'object') continue;
    if (!merged[name]) {
      merged[name] = {
        displayName: name,
        protocol: 'openai-chat',
        baseURL: '',
        apiKeyEnv: `${name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`,
        apiKey: '',
        models: [],
      };
    }
    if (typeof ov.displayName === 'string' && ov.displayName.trim()) merged[name].displayName = ov.displayName.trim();
    if (typeof ov.protocol === 'string' && DSH_CHANNEL_PROTOCOLS.has(ov.protocol.trim())) merged[name].protocol = ov.protocol.trim();
    if (typeof ov.baseURL === 'string' && ov.baseURL.trim()) merged[name].baseURL = ov.baseURL.trim();
    if (typeof ov.apiKeyEnv === 'string' && ov.apiKeyEnv.trim()) merged[name].apiKeyEnv = ov.apiKeyEnv.trim();
    if (typeof ov.apiKey === 'string' && ov.apiKey.trim()) merged[name].apiKey = ov.apiKey.trim();
    if (Array.isArray(ov.models) && ov.models.length) {
      merged[name].models = [...new Set(ov.models.map((m) => String(m || '').trim()).filter(Boolean))];
    }
  }
  return merged;
}

function normalizeChannelModelsInput(modelsInput) {
  if (Array.isArray(modelsInput)) {
    return [...new Set(modelsInput.map((m) => String(m || '').trim()).filter(Boolean))];
  }
  if (typeof modelsInput === 'string') {
    return [...new Set(modelsInput.split(/[,，\r\n]+/).map((m) => m.trim()).filter(Boolean))];
  }
  return null;
}

function validateDshChannelUpdate(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createHttpError(400, '请求体必须是 JSON 对象');
  }
  const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
  if (!channel || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(channel)) {
    throw createHttpError(400, '通道名称仅支持字母、数字、点、下划线和短横线');
  }
  const result = { channel };
  if (body.displayName !== undefined) {
    result.displayName = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 80) : '';
  }
  if (body.protocol !== undefined) {
    const proto = typeof body.protocol === 'string' ? body.protocol.trim() : '';
    if (proto && !DSH_CHANNEL_PROTOCOLS.has(proto)) {
      throw createHttpError(400, 'protocol 仅支持 openai-chat / openai-responses / anthropic / gemini');
    }
    if (proto) result.protocol = proto;
  }
  if (body.baseURL !== undefined) {
    const rawUrl = typeof body.baseURL === 'string' ? body.baseURL.trim() : '';
    if (rawUrl) {
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw createHttpError(400, 'baseURL 必须是合法的 http/https 地址');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw createHttpError(400, 'baseURL 仅支持 http/https 协议');
      }
    }
    result.baseURL = rawUrl;
  }
  if (body.apiKeyEnv !== undefined) {
    const envName = typeof body.apiKeyEnv === 'string' ? body.apiKeyEnv.trim() : '';
    if (envName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
      throw createHttpError(400, 'apiKeyEnv 必须是合法的环境变量名（字母或下划线开头）');
    }
    result.apiKeyEnv = envName;
  }
  if (body.clearApiKey === true) {
    result.clearApiKey = true;
  } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
    result.apiKey = body.apiKey.trim();
  }
  if (body.models !== undefined) {
    const models = normalizeChannelModelsInput(body.models);
    if (models !== null) result.models = models;
  }
  return result;
}

function parseEndpointHostPort(baseURL) {
  if (!baseURL) return null;
  try {
    const u = new URL(baseURL);
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    if (!u.hostname || !Number.isInteger(port) || port <= 0) return null;
    return { host: u.hostname, port, endpoint: `${u.hostname}:${port}` };
  } catch {
    return null;
  }
}

async function probeDshChannelsHealth() {
  const configured = resolveDshChannelsConfigSync();
  const entries = await Promise.all(Object.entries(configured).map(async ([name, ch]) => {
    const ep = parseEndpointHostPort(ch.baseURL);
    const reachable = ep ? await probeTcpPort(ep.host, ep.port, name === 'wb' ? 600 : 900) : false;
    const effectiveKey = ch.apiKey || (ch.apiKeyEnv ? process.env[ch.apiKeyEnv] || '' : '');
    return [name, {
      provider: name,
      displayName: ch.displayName || name,
      protocol: ch.protocol || 'openai-chat',
      model: ch.models[0] || '',
      models: [...ch.models],
      baseURL: ch.baseURL || '',
      apiKeyEnv: ch.apiKeyEnv || '',
      hasApiKey: Boolean(effectiveKey),
      apiKeyMasked: maskApiKey(effectiveKey),
      apiKeySource: ch.apiKey ? 'panel' : (ch.apiKeyEnv && process.env[ch.apiKeyEnv] ? 'env' : 'none'),
      endpoint: ep ? ep.endpoint : (ch.baseURL || '-'),
      reachable,
      isDefault: name === 'compc',
    }];
  }));
  return Object.fromEntries(entries);
}

async function fetchRemoteModelIds(provider) {
  if (!provider.baseURL) return { ids: [], error: 'no_base_url' };
  const base = provider.baseURL.replace(/\/+$/, '');
  const protocol = provider.protocol || 'openai-chat';
  const key = provider.apiKey || (provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : '');
  const headers = {};
  let urls;

  if (protocol === 'anthropic') {
    urls = /\/v\d+$/.test(base) ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
    if (key) headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (protocol === 'gemini') {
    const rawUrls = /\/v\d+(beta)?$/.test(base) ? [`${base}/models`] : [`${base}/v1beta/models`, `${base}/models`];
    urls = key ? rawUrls.map((u) => `${u}?key=${encodeURIComponent(key)}`) : rawUrls;
  } else {
    urls = /\/v\d+$/.test(base) ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`];
    if (key) headers.Authorization = `Bearer ${key}`;
  }

  let error = '';
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
      if (res.status === 401 || res.status === 403) { error = key ? `auth_rejected(${res.status})` : `missing_api_key(${provider.apiKeyEnv || 'unknown'})`; continue; }
      if (!res.ok) { error = error || `http_${res.status}`; continue; }
      const json = await res.json();
      const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
      const ids = list
        .map((m) => (typeof m === 'string' ? m : m?.id || (typeof m?.name === 'string' ? m.name.replace(/^models\//, '') : '')))
        .filter(Boolean)
        .map(String);
      if (ids.length) return { ids: [...new Set(ids)], error: '' };
    } catch { error = error || 'unreachable'; }
  }
  return { ids: [], error: error || 'empty' };
}

async function getDshModels({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && dshModelsCache.value && dshModelsCache.expiresAt > now) return dshModelsCache.value;
  const configured = resolveDshChannelsConfigSync();
  const entries = await Promise.all(Object.entries(configured).map(async ([name, p]) => {
    const { ids: remote, error } = await fetchRemoteModelIds(p);
    const models = [...new Set([...p.models, ...remote])];
    const effectiveKey = p.apiKey || (p.apiKeyEnv ? process.env[p.apiKeyEnv] || '' : '');
    return [name, {
      models,
      configured: p.models,
      baseURL: p.baseURL || '',
      apiKeyEnv: p.apiKeyEnv || '',
      hasApiKey: Boolean(effectiveKey),
      apiKeyMasked: maskApiKey(effectiveKey),
      apiKeySource: p.apiKey ? 'panel' : (p.apiKeyEnv && process.env[p.apiKeyEnv] ? 'env' : 'none'),
      remoteCount: remote.length,
      remoteError: remote.length ? '' : error,
    }];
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
  const channels = resolveDshChannelsConfigSync();
  for (const ch of Object.values(channels)) {
    if (ch?.apiKey && ch?.apiKeyEnv) {
      env[ch.apiKeyEnv] = ch.apiKey;
    }
  }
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


const STREAM_BUFFER_LIMIT = 256 * 1024;

// 长时间任务的输出只保留尾部，避免整段 stdout/stderr 常驻内存。
function appendTail(current, chunk, limit = STREAM_BUFFER_LIMIT) {
  const next = current + chunk;
  return next.length > limit ? next.slice(next.length - limit) : next;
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
    let failsafeTimer = null;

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

    // close/error 可能先后到达（例如 spawn 失败后 close 仍会触发），统一走幂等收尾。
    let finished = false;
    const finish = (code, extra = {}) => {
      if (finished) return;
      finished = true;
      settled = true;
      stopTimeoutTimers();
      if (tailTimer) {
        clearInterval(tailTimer);
        tailTimer = null;
      }
      if (failsafeTimer) {
        clearTimeout(failsafeTimer);
        failsafeTimer = null;
      }
      drainLog();
      const exitCode = Number.isInteger(code) ? code : 1;
      job.exitCode = exitCode;
      job.finishedAt = new Date().toISOString();
      const parsed = parseLastJsonLine(stdoutBuf);
      if (parsed?.session_id) job.sessionId = job.sessionId || parsed.session_id;
      resolve({ exitCode, parsed, stdout: stdoutBuf, stderr: stderrBuf, timeoutKind: phaseTimeoutKind, ...extra });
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
      // 杀掉进程树后 close 未必及时到达（句柄被占用时尤其明显），兜底收尾防止流水线永久挂起。
      if (!failsafeTimer) {
        failsafeTimer = setTimeout(() => {
          failsafeTimer = null;
          try {
            child.kill('SIGKILL');
          } catch {
            // 已退出
          }
          finish(1, { stderr: `${stderrBuf}\n[timeout] 进程未在兜底窗口内退出，已强制收尾` });
        }, 1500);
      }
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
      stdoutBuf = appendTail(stdoutBuf, chunk.toString('utf8'));
      // run-dsh.ps1 的标准输出只在收尾吐结果，但长任务里 pwsh 侧活动同样是存活信号。
      if (chunk && chunk.length > 0) resetIdle();
    });

    child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      stderrBuf = appendTail(stderrBuf, txt);
      resetIdle();
      for (const line of txt.split(/\r?\n/)) {
        if (line.trim()) emit({ level: 'error', kind: 'stderr', text: line.trim().slice(0, 300) });
      }
    });

    child.on('exit', () => stopTimeoutTimers());
    child.on('error', (err) => {
      stderrBuf = appendTail(stderrBuf, `\n[spawn error] ${err.message}`);
      emit({ level: 'error', kind: 'spawn_error', text: err.message });
      // spawn 失败不会有可用的子进程，立即收尾而不是等 close/计时器。
      finish(1, { stderr: stderrBuf });
    });

    child.on('close', (code) => finish(code));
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
    const channels = await probeDshChannelsHealth();
    return {
      available: Boolean(dshPath),
      binPath: dshPath,
      version: null,
      error: dshPath ? null : '未找到 dsh 可执行文件',
      channels,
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
  invalidateDshModelsCache,
  resolveDshChannelsConfigSync,
  validateDshChannelUpdate,
  probeDshChannelsHealth,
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
