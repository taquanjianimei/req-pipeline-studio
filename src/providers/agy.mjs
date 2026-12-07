import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  AGY_EFFORTS,
  AGY_MAX_RETRIES_DEFAULT,
  AGY_MAX_RETRIES_LIMIT,
  AGY_MODES,
  AGY_TIMEOUT_DEFAULT_MINUTES,
  AGY_TIMEOUT_MAX_MINUTES,
  AGY_VERSION_TIMEOUT_MS,
  HEALTH_CACHE_FAILURE_TTL_MS,
  HEALTH_CACHE_SUCCESS_TTL_MS,
} from '../config/constants.mjs';
import { normalizeConfigInteger, normalizeConfigString } from '../config/req-config.mjs';
import { createHttpError } from '../infra/http.mjs';
import { isDirectorySync } from '../infra/fs-safe.mjs';
import { buildSpawnSpec, killProcessTree, runProcess } from '../infra/process.mjs';
import { BaseAgentProvider } from './contract.mjs';

const agyHealthCache = { key: null, value: null, expiresAt: 0 };
const agyHealthInflight = new Map();

function buildAgyHealthCacheKey(resolution) {
  return [
    process.env.AGY_BIN || '',
    resolution.binPath || '',
    resolution.explicitMissing ? 'missing' : 'resolved',
    process.env.LOCALAPPDATA || '',
    process.env.PATH || '',
  ].join('\0');
}


function agyId(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function agyText(value) {
  return typeof value === 'string' ? value : '';
}

function agyTimestamp(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }
  return null;
}

function resolveAgyExecutable() {
  const envBin = typeof process.env.AGY_BIN === 'string' ? process.env.AGY_BIN.trim() : '';
  if (envBin) {
    const resolved = path.resolve(envBin);
    if (fsSync.existsSync(resolved)) {
      return { binPath: resolved, explicitMissing: false };
    }
    return {
      binPath: null,
      explicitMissing: true,
      error: `AGY_BIN path not found: ${resolved}`,
    };
  }

  if (process.env.LOCALAPPDATA) {
    const defaultPath = path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    if (fsSync.existsSync(defaultPath)) {
      return { binPath: defaultPath, explicitMissing: false };
    }
  }

  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  const pathEntries = (process.env.PATH || '').split(path.delimiter);
  for (const entry of pathEntries) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fsSync.existsSync(candidate)) {
        return { binPath: candidate, explicitMissing: false };
      }
    }
  }

  return { binPath: null, explicitMissing: false };
}

async function probeAgyVersion(binPath) {
  try {
    const result = await runProcess(binPath, ['--version'], { timeoutMs: AGY_VERSION_TIMEOUT_MS });
    const output = `${result.stdout}\n${result.stderr}`.trim();
    if (result.timedOut) {
      return { available: false, version: null, error: `agy --version 超时（${AGY_VERSION_TIMEOUT_MS}ms）` };
    }
    if (result.code !== 0) {
      const firstLine = output.split(/\r?\n/).find((line) => line.trim()) || '';
      return {
        available: false,
        version: null,
        error: firstLine
          ? `agy --version 失败（退出码 ${result.code}）：${firstLine.trim()}`
          : `agy --version 失败（退出码 ${result.code}）`,
      };
    }
    const match = output.match(/\d+\.\d+\.\d+(?:[-.\w]+)?/);
    const firstLine = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
    return {
      available: true,
      version: match ? match[0] : (firstLine || null),
      error: null,
    };
  } catch (err) {
    return { available: false, version: null, error: err?.message || String(err) };
  }
}

async function computeAgyHealth(resolution) {
  try {
    if (!resolution.binPath) {
      return {
        available: false,
        binPath: null,
        version: null,
        error: resolution.error || '未找到 agy 可执行文件（已检查 LOCALAPPDATA 与 PATH）',
      };
    }
    const probe = await probeAgyVersion(resolution.binPath);
    return {
      available: probe.available,
      binPath: resolution.binPath,
      version: probe.version,
      error: probe.error,
    };
  } catch (err) {
    return { available: false, binPath: null, version: null, error: err?.message || String(err) };
  }
}

async function getAgyHealth({ refresh = false } = {}) {
  const resolution = resolveAgyExecutable();
  const key = buildAgyHealthCacheKey(resolution);
  const now = Date.now();
  if (!refresh && agyHealthCache.key === key && agyHealthCache.expiresAt > now) {
    return agyHealthCache.value;
  }

  const pending = agyHealthInflight.get(key);
  if (pending) return pending;

  const task = computeAgyHealth(resolution)
    .then((health) => {
      agyHealthCache.key = key;
      agyHealthCache.value = health;
      agyHealthCache.expiresAt = Date.now()
        + (health.available ? HEALTH_CACHE_SUCCESS_TTL_MS : HEALTH_CACHE_FAILURE_TTL_MS);
      return health;
    })
    .finally(() => {
      if (agyHealthInflight.get(key) === task) agyHealthInflight.delete(key);
    });
  agyHealthInflight.set(key, task);
  return task;
}

function validateAgyOptions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};

  const rawMode = opts.agyMode;
  if (rawMode !== undefined && rawMode !== null && typeof rawMode !== 'string') {
    throw createHttpError(400, 'agyMode 必须是字符串');
  }
  const agyMode = typeof rawMode === 'string' && rawMode.trim()
    ? rawMode.trim()
    : 'dangerously-skip-permissions';
  if (!AGY_MODES.includes(agyMode)) {
    throw createHttpError(400, `agyMode 非法，允许值：${AGY_MODES.join(', ')}`);
  }

  const rawEffort = opts.agyEffort;
  if (rawEffort !== undefined && rawEffort !== null && typeof rawEffort !== 'string') {
    throw createHttpError(400, 'agyEffort 必须是字符串');
  }
  const agyEffort = typeof rawEffort === 'string' ? rawEffort.trim() : '';
  if (agyEffort && !AGY_EFFORTS.includes(agyEffort)) {
    throw createHttpError(400, `agyEffort 非法，允许值：${AGY_EFFORTS.join(', ')}`);
  }

  const rawTimeout = opts.agyTimeoutMinutes;
  if (rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== ''
    && typeof rawTimeout !== 'number' && typeof rawTimeout !== 'string') {
    throw createHttpError(400, 'agyTimeoutMinutes 必须是 1..120 的整数');
  }
  if (typeof rawTimeout === 'string' && rawTimeout.trim() !== '' && !/^\d+$/.test(rawTimeout.trim())) {
    throw createHttpError(400, 'agyTimeoutMinutes 必须是 1..120 的整数');
  }
  const agyTimeoutMinutes = rawTimeout === undefined || rawTimeout === null || rawTimeout === ''
    ? AGY_TIMEOUT_DEFAULT_MINUTES
    : Number(rawTimeout);
  if (!Number.isInteger(agyTimeoutMinutes) || agyTimeoutMinutes < 1 || agyTimeoutMinutes > AGY_TIMEOUT_MAX_MINUTES) {
    throw createHttpError(400, 'agyTimeoutMinutes 必须是 1..120 的整数');
  }

  const agyMaxRetries = normalizeConfigInteger(opts.agyMaxRetries, 'agyMaxRetries', {
    min: 0,
    max: AGY_MAX_RETRIES_LIMIT,
  }) ?? AGY_MAX_RETRIES_DEFAULT;

  const agyModel = normalizeConfigString(opts.agyModel, 'agyModel', { maxLength: 120 });

  return {
    agyMode,
    agyModel,
    agyEffort,
    agyTimeoutMinutes,
    agyMaxRetries,
  };
}

function buildAgyArgs(prompt, options) {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--print-timeout', `${options.agyTimeoutMinutes}m`];
  if (options.agyMode === 'dangerously-skip-permissions') {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--mode', options.agyMode);
  }
  if (options.agyModel) args.push('--model', options.agyModel);
  if (options.agyEffort) args.push('--effort', options.agyEffort);
  return args;
}

function parseAgyStreamLine(line) {
  if (typeof line !== 'string') return null;
  const raw = line.trim();
  if (!raw) return null;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = undefined;
  }
  if (payload === undefined || payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      source: 'agy',
      level: 'info',
      kind: 'text',
      text: raw,
      eventType: null,
      messageId: null,
      timestamp: null,
      conversationId: null,
      finishedReason: null,
      usage: null,
    };
  }

  const eventType = typeof payload.event === 'string'
    ? payload.event
    : typeof payload.type === 'string' ? payload.type : null;
  if (!eventType) return null;

  const body = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data
    : (eventType === 'step_update' && payload.step_update && typeof payload.step_update === 'object' && !Array.isArray(payload.step_update)
      ? payload.step_update
      : payload);
  const conversationId = agyId(
    body.conversation_id ?? body.conversationId ?? body.session_id ?? body.sessionId
    ?? payload.conversation_id ?? payload.conversationId ?? payload.session_id ?? payload.sessionId,
  );
  const base = {
    source: 'agy',
    level: 'info',
    kind: 'text',
    text: '',
    eventType,
    messageId: agyId(body.message_id ?? body.messageId ?? payload.message_id ?? payload.messageId),
    timestamp: agyTimestamp(body.timestamp ?? payload.timestamp),
    conversationId,
    finishedReason: null,
    usage: null,
  };

  if (eventType === 'init' || eventType === 'session') {
    return {
      ...base,
      kind: 'init',
      text: conversationId ? `会话已初始化：${conversationId}` : '会话已初始化',
    };
  }

  if (eventType === 'step_update') {
    const delta = body.text_delta ?? body.textDelta;
    if (typeof delta === 'string' && delta) {
      return { ...base, kind: 'text', text: delta };
    }
    if (body.step_type === 'tool') {
      const toolName = agyText(body.tool_name ?? body.toolName ?? body.tool_info?.name) || null;
      const stepState = agyText(body.state).trim().toUpperCase();
      if (stepState === 'ACTIVE') {
        return {
          ...base,
          level: 'muted',
          kind: 'tool_call',
          text: toolName ? `调用工具：${toolName}` : '调用工具',
          toolName,
        };
      }
      if (stepState === 'ERROR') {
        const errMsg = agyText(body.tool_info?.error?.message ?? body.error?.message).split(/\r?\n/)[0].slice(0, 180);
        return {
          ...base,
          level: 'error',
          kind: 'tool_result',
          text: `工具失败${toolName ? `：${toolName}` : ''}${errMsg ? ` - ${errMsg}` : ''}`,
          toolName,
          ok: false,
        };
      }
      if (stepState === 'DONE') {
        return {
          ...base,
          level: 'muted',
          kind: 'tool_result',
          text: toolName ? `工具完成：${toolName}` : '工具完成',
          toolName,
          ok: true,
        };
      }
    }
    return null;
  }

  if (eventType === 'text') {
    const text = body.text ?? body.delta ?? body.content;
    if (typeof text !== 'string' || !text) return null;
    return { ...base, kind: 'text', text };
  }

  if (eventType === 'tool_call') {
    const toolName = agyText(body.name ?? body.tool ?? body.tool_name ?? body.toolName) || null;
    return {
      ...base,
      kind: 'tool_call',
      text: toolName ? `调用工具：${toolName}` : '调用工具',
      toolName,
      toolInput: body.input ?? body.arguments ?? body.args ?? null,
    };
  }

  if (eventType === 'tool_result') {
    const toolName = agyText(body.name ?? body.tool ?? body.tool_name ?? body.toolName) || null;
    const ok = body.ok === undefined ? body.success !== false : body.ok !== false;
    return {
      ...base,
      level: ok ? 'info' : 'error',
      kind: 'tool_result',
      text: `${ok ? '工具完成' : '工具失败'}${toolName ? `：${toolName}` : ''}`,
      toolName,
      ok,
    };
  }

  if (eventType === 'status') {
    const status = (agyText(body.status) || '').trim().toLowerCase() || null;
    return {
      ...base,
      kind: 'status',
      level: status === 'error' ? 'error' : 'info',
      text: agyText(body.message ?? body.text ?? body.status),
      status,
    };
  }

  if (eventType === 'error') {
    const errorValue = body.error ?? payload.error;
    const errorText = typeof errorValue === 'string'
      ? errorValue
      : agyText(errorValue?.message) || agyText(body.message) || agyText(payload.message);
    return {
      ...base,
      level: 'error',
      kind: 'error',
      text: errorText || 'agy 报告错误',
      error: errorText || null,
    };
  }

  if (eventType === 'result' || eventType === 'final') {
    const resultPayload = body.result && typeof body.result === 'object' && !Array.isArray(body.result)
      ? body.result
      : body;
    const status = agyText(resultPayload.status).trim().toLowerCase()
      || (resultPayload.ok === false ? 'error' : 'success');
    const responseText = agyText(resultPayload.response) || agyText(resultPayload.text);
    const finishedReason = (agyText(resultPayload.finished_reason)
      || agyText(resultPayload.finishedReason)
      || agyText(body.finished_reason)
      || agyText(body.finishedReason)
      || '').trim().toLowerCase() || null;
    const usageValue = resultPayload.usage ?? body.usage;
    const usage = usageValue && typeof usageValue === 'object' ? usageValue : null;
    const errorValue = resultPayload.error ?? body.error;
    const errorText = typeof errorValue === 'string'
      ? errorValue
      : agyText(errorValue?.message) || agyText(body.message);
    const rawDenied = resultPayload.denied_actions ?? resultPayload.deniedActions
      ?? body.denied_actions ?? body.deniedActions;
    const deniedActions = Array.isArray(rawDenied)
      ? rawDenied
        .map((item) => agyText(item?.display_name ?? item?.displayName ?? item?.action ?? item?.name))
        .filter(Boolean)
      : [];
    const deniedError = deniedActions.length > 0
      ? `无头 agy 权限被拒绝（${deniedActions.join(', ')}），请将「agy 权限模式」设为 dangerously-skip-permissions 后重试`
      : '';
    const effectiveErrorText = errorText || deniedError;
    const reasonFailed = ['print_timeout', 'interrupted', 'error', 'failed'].includes(finishedReason);
    const ok = resultPayload.ok === false || deniedActions.length > 0
      ? false
      : !reasonFailed && (status === 'success' || status === 'completed' || status === 'ok');
    return {
      ...base,
      level: ok ? 'info' : 'error',
      kind: 'result',
      text: responseText || (ok ? '执行完成' : (effectiveErrorText || '执行失败')),
      conversationId: conversationId || agyId(
        resultPayload.conversation_id ?? resultPayload.conversationId
        ?? body.conversation_id ?? body.conversationId,
      ),
      finishedReason,
      usage,
      status,
      ok,
      responseText,
      deniedActions,
      error: ok ? null : (effectiveErrorText || responseText || '执行失败'),
    };
  }

  return null;
}

function spawnAgyProcess(workDir, prompt, options = {}) {
  const normalized = validateAgyOptions(options);
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw createHttpError(400, 'prompt 不能为空');
  }
  if (typeof workDir !== 'string' || !isDirectorySync(workDir)) {
    throw createHttpError(400, '无效的 workDir');
  }
  const resolvedWorkDir = path.resolve(workDir);
  const resolution = resolveAgyExecutable();
  if (!resolution.binPath) {
    throw createHttpError(503, resolution.error || '未找到 agy 可执行文件');
  }

  const spec = buildSpawnSpec(resolution.binPath, buildAgyArgs(prompt, normalized));
  const child = spawn(spec.command, spec.args, {
    cwd: resolvedWorkDir,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: 'true', NO_COLOR: '1' },
  });

  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
  const timeoutMs = normalized.agyTimeoutMinutes * 60_000;
  let stdoutBuffer = '';
  let stderrLineBuffer = '';
  let streamedText = '';
  let finalResponseText = '';
  let stderr = '';
  let conversationId = null;
  let finishedReason = null;
  let usage = null;
  let resultStatus = null;
  let sawError = false;
  let lastErrorMessage = null;
  let spawnError = null;
  let killedByUser = false;
  let timedOut = false;
  let settled = false;
  let exitCode = null;
  let guardTimer = null;
  let killFallbackTimer = null;
  let resolvePromise = null;

  const promise = new Promise((resolve) => { resolvePromise = resolve; });

  const emitStderrLine = (raw) => {
    const line = raw.trim();
    if (!onEvent || !line) return;
    try {
      onEvent({
        source: 'agy',
        level: /warning|denied|error/i.test(line) ? 'warn' : 'muted',
        kind: 'stderr',
        text: line.slice(0, 300),
      });
    } catch {
      // ignore listener errors
    }
  };

  const settle = (code) => {
    if (settled) return;
    settled = true;
    if (guardTimer) clearTimeout(guardTimer);
    if (killFallbackTimer) clearTimeout(killFallbackTimer);
    if (stdoutBuffer.trim()) processLine(stdoutBuffer);
    if (stderrLineBuffer.trim()) {
      emitStderrLine(stderrLineBuffer);
      stderrLineBuffer = '';
    }
    const normalizedCode = Number.isInteger(code) ? code : 1;
    const normalizedFinishedReason = typeof finishedReason === 'string'
      ? finishedReason.trim().toLowerCase()
      : finishedReason;
    if (normalizedFinishedReason === 'print_timeout' || normalizedCode === 3) timedOut = true;
    const effectiveReason = normalizedFinishedReason
      || (timedOut ? 'print_timeout' : null)
      || (killedByUser ? 'interrupted' : null);
    const normalizedStatus = typeof resultStatus === 'string'
      ? resultStatus.trim().toLowerCase()
      : resultStatus;
    const statusOk = normalizedStatus === null
      || normalizedStatus === 'success' || normalizedStatus === 'completed' || normalizedStatus === 'ok';
    const normalizedReason = typeof effectiveReason === 'string'
      ? effectiveReason.trim().toLowerCase()
      : effectiveReason;
    const reasonOk = normalizedReason === null
      || normalizedReason === 'success' || normalizedReason === 'completed';
    const ok = !timedOut && !killedByUser && !sawError && !spawnError
      && normalizedCode === 0 && statusOk && reasonOk;
    const error = spawnError
      || (timedOut ? `agy 执行超时（${effectiveReason || 'print_timeout'}）` : null)
      || (killedByUser ? 'agy 进程已被终止' : null)
      || (sawError ? (lastErrorMessage || 'agy 报告错误') : null)
      || (normalizedCode !== 0
        ? (stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ') || `agy 退出码 ${normalizedCode}`)
        : null)
      || (ok ? null : 'agy 执行未成功完成');
    resolvePromise({
      ok,
      exitCode: normalizedCode,
      timedOut,
      conversationId,
      finishedReason: effectiveReason,
      responseText: finalResponseText || streamedText.trim(),
      usage,
      error,
      stderr: stderr.trim(),
    });
  };

  const processLine = (line) => {
    const event = parseAgyStreamLine(line);
    if (!event) return;
    if (event.kind === 'init' && event.conversationId) conversationId = event.conversationId;
    if (event.kind === 'text' && event.text) streamedText += event.text;
    if (event.kind === 'result') {
      if (event.conversationId) conversationId = event.conversationId;
      if (event.finishedReason) finishedReason = event.finishedReason;
      if (event.finishedReason === 'print_timeout') timedOut = true;
      if (event.usage) usage = event.usage;
      if (event.status) resultStatus = event.status;
      if (event.responseText) finalResponseText = event.responseText;
      if (event.ok === false) {
        sawError = true;
        if (!lastErrorMessage) lastErrorMessage = event.error || event.text || 'agy 执行未成功';
      }
    }
    if (event.kind === 'error') {
      sawError = true;
      lastErrorMessage = event.text;
    }
    if (event.kind === 'status' && event.status === 'error') {
      sawError = true;
      if (!lastErrorMessage) lastErrorMessage = event.text;
    }
    if (onEvent) {
      try {
        onEvent(event);
      } catch (err) {
        stderr += `\n[onEvent] ${err?.message || String(err)}`;
      }
    }
  };

  const readLines = (chunk) => {
    stdoutBuffer += chunk;
    let newlineIndex = stdoutBuffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim()) processLine(line);
      newlineIndex = stdoutBuffer.indexOf('\n');
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', readLines);
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    if (!onEvent) return;
    stderrLineBuffer += chunk;
    let nl = stderrLineBuffer.indexOf('\n');
    while (nl >= 0) {
      emitStderrLine(stderrLineBuffer.slice(0, nl));
      stderrLineBuffer = stderrLineBuffer.slice(nl + 1);
      nl = stderrLineBuffer.indexOf('\n');
    }
  });

  child.on('error', (err) => {
    spawnError = err?.message || String(err);
    settle(1);
  });
  child.on('close', (code) => {
    exitCode = code;
    settle(code);
  });

  guardTimer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child.pid);
    killFallbackTimer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(exitCode ?? 1);
    }, 1500);
  }, timeoutMs + 5000);

  const kill = () => {
    if (settled) return Promise.resolve(false);
    killedByUser = true;
    if (guardTimer) clearTimeout(guardTimer);
    if (killFallbackTimer) clearTimeout(killFallbackTimer);
    killFallbackTimer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(exitCode ?? 1);
    }, 1500);
    return killProcessTree(child.pid);
  };

  return { pid: child.pid ?? null, kill, promise };
}


export class AgyProvider extends BaseAgentProvider {
  constructor() {
    super({
      id: 'agy',
      name: 'Google Antigravity (agy CLI)',
      capabilities: {
        supportsResume: false,
        supportsEffort: true,
        supportsModelList: false,
        supportsPermissions: true,
        streamFormat: 'stream-json',
      },
    });
  }

  async health({ refresh = false } = {}) {
    return getAgyHealth({ refresh });
  }

  validateOptions(options = {}) {
    return validateAgyOptions(options);
  }

  spawn({ workDir, prompt, options = {}, onEvent = null }) {
    return spawnAgyProcess(workDir, prompt, {
      ...options,
      onEvent,
    });
  }
}

export {
  buildAgyHealthCacheKey,
  resolveAgyExecutable,
  probeAgyVersion,
  computeAgyHealth,
  getAgyHealth,
  validateAgyOptions,
  buildAgyArgs,
  parseAgyStreamLine,
  spawnAgyProcess,
};
