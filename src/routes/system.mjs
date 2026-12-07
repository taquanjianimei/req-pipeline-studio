import fsSync from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SHORTCUT_NAME,
  HEADLESS_PATCH,
  HEALTH_CACHE_FAILURE_TTL_MS,
  HEALTH_CACHE_SUCCESS_TTL_MS,
  HOST,
  PORT,
  SCRIPTS,
  SERVER_STARTED_AT,
  SHORTCUT_SCRIPT_PATH,
  SKILL_DIR,
} from '../config/constants.mjs';
import { assertLocalWriteRequest, readJsonBody, sendJson } from '../infra/http.mjs';
import { probeTcpPort, runProcess } from '../infra/process.mjs';
import { buildAgyHealthCacheKey, getAgyHealth, resolveAgyExecutable } from '../providers/agy.mjs';
import { getDshModels, resolveDshExecutable } from '../providers/dsh.mjs';
import { defaultProviderRegistry } from '../providers/registry.mjs';
import { defaultRuntime } from '../orchestrator/runtime.mjs';

const { environmentHealthCache, environmentHealthInflight, getActiveCount } = defaultRuntime;

function buildEnvironmentHealthCacheKey() {
  return [
    buildAgyHealthCacheKey(resolveAgyExecutable()),
    process.env.DSH_BIN || '',
    resolveDshExecutable() || '',
  ].join('\0');
}

async function computeEnvironmentHealth(refresh) {
  const dshPath = resolveDshExecutable();
  const [agy, wbOnline, compcOnline] = await Promise.all([
    getAgyHealth({ refresh }),
    probeTcpPort('127.0.0.1', 8788, 600),
    probeTcpPort('172.31.184.162', 38080, 900),
  ]);
  return {
    host: `http://${HOST}:${PORT}`,
    nodeVersion: process.version,
    skillDir: SKILL_DIR,
    scripts: {
      init: fsSync.existsSync(SCRIPTS.init),
      status: fsSync.existsSync(SCRIPTS.status),
      runDsh: fsSync.existsSync(SCRIPTS.runDsh),
    },
    dshPath,
    agy,
    headlessPatchExists: fsSync.existsSync(HEADLESS_PATCH),
    providers: defaultProviderRegistry.list(),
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


async function getEnvironmentHealth({ refresh = false } = {}) {
  const key = buildEnvironmentHealthCacheKey();
  const now = Date.now();
  if (!refresh && environmentHealthCache.key === key && environmentHealthCache.expiresAt > now) {
    return environmentHealthCache.value;
  }

  const pending = environmentHealthInflight.get(key);
  if (pending) return pending;

  const task = computeEnvironmentHealth(refresh)
    .then((health) => {
      environmentHealthCache.key = key;
      environmentHealthCache.value = health;
      const failed = !health.agy?.available || !health.dshPath;
      environmentHealthCache.expiresAt = Date.now()
        + (failed ? HEALTH_CACHE_FAILURE_TTL_MS : HEALTH_CACHE_SUCCESS_TTL_MS);
      return health;
    })
    .finally(() => {
      if (environmentHealthInflight.get(key) === task) environmentHealthInflight.delete(key);
    });
  environmentHealthInflight.set(key, task);
  return task;
}


function resolvePowerShellExecutable() {
  const names = process.platform === 'win32' ? ['pwsh.exe', 'powershell.exe'] : ['pwsh', 'powershell'];
  const pathDirs = (process.env.PATH || '')
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) {
      pathDirs.push(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0'));
    }
    if (process.env.ProgramFiles) {
      pathDirs.push(path.join(process.env.ProgramFiles, 'PowerShell', '7'));
    }
  }
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (fsSync.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function isValidShortcutName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 64
    && !name.includes('..')
    && !/[\/\\:*?"<>|]/.test(name)
    && !/[\u0000-\u001f\u007f-\u009f]/.test(name)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

function parseShortcutCreatedPath(stdout, fallbackPath) {
  let shortcutPath = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('SHORTCUT_CREATED:')) {
      const value = line.slice('SHORTCUT_CREATED:'.length).trim().replace(/^"(.*)"$/, '$1');
      if (value) shortcutPath = value;
      continue;
    }
    if (line.startsWith('SHORTCUT_JSON:')) {
      try {
        const parsed = JSON.parse(line.slice('SHORTCUT_JSON:'.length).trim());
        const value = parsed?.shortcutPath || parsed?.path || parsed?.lnkPath;
        if (typeof value === 'string' && value.trim()) {
          shortcutPath = value.trim().replace(/^"(.*)"$/, '$1');
        }
      } catch {
        // 兼容旧脚本/额外调试输出：JSON 行解析失败时继续使用 SHORTCUT_CREATED 或回退路径。
      }
    }
  }
  return path.resolve(shortcutPath || fallbackPath);
}


export async function handleSystemRoutes(req, res, url, { onShutdown = null, getPort = () => PORT } = {}) {
  const { pathname } = url;
  if (req.method === 'GET' && pathname === '/api/ping') {
    return sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      port: getPort(),
      activeCount: getActiveCount(),
      startedAt: SERVER_STARTED_AT,
    });
  }

  if (req.method === 'GET' && pathname === '/api/dsh/models') {
    const data = await getDshModels({ refresh: url.searchParams.get('refresh') === '1' });
    return sendJson(res, 200, { ok: true, ...data });
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    const refresh = url.searchParams.get('refresh') === '1';
    const health = await getEnvironmentHealth({ refresh });
    return sendJson(res, 200, {
      ok: true,
      ...health,
      host: `http://${HOST}:${getPort()}`,
      pid: process.pid,
      activeCount: getActiveCount(),
    });
  }

  if (req.method === 'POST' && pathname === '/api/system/install-shortcut') {
    try {
      assertLocalWriteRequest(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 403, { ok: false, error: err.message });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { ok: false, error: '请求体必须是合法 JSON 对象' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { ok: false, error: '请求体必须是合法 JSON 对象' });
    }

    const action = body.action === undefined ? 'start' : body.action;
    if (action !== 'start' && action !== 'toggle') {
      return sendJson(res, 400, { ok: false, error: 'action 仅支持 start 或 toggle' });
    }

    const rawShortcutName = body.shortcutName === undefined ? DEFAULT_SHORTCUT_NAME : body.shortcutName;
    if (typeof rawShortcutName !== 'string') {
      return sendJson(res, 400, { ok: false, error: 'shortcutName 必须是字符串' });
    }
    const shortcutName = rawShortcutName.trim();
    if (!shortcutName || !isValidShortcutName(rawShortcutName) || !isValidShortcutName(shortcutName)) {
      return sendJson(res, 400, {
        ok: false,
        error: 'shortcutName 必须是 1~64 个字符的安全文件名，且不能包含 / \\ : * ? " < > |、..、控制字符或 Windows 保留设备名',
      });
    }

    const port = body.port === undefined ? getPort() : body.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return sendJson(res, 400, { ok: false, error: 'port 必须是 1~65535 的整数' });
    }

    const interpreter = resolvePowerShellExecutable();
    if (!interpreter) {
      return sendJson(res, 500, { ok: false, error: '未找到可用的 PowerShell 解释器（pwsh / powershell）' });
    }

    let scriptText;
    try {
      scriptText = await fs.readFile(SHORTCUT_SCRIPT_PATH, 'utf8');
    } catch {
      return sendJson(res, 500, { ok: false, error: '未找到 install-desktop-shortcut.ps1' });
    }

    const configuredDesktopDir = typeof process.env.PANEL_SHORTCUT_DESKTOP_DIR === 'string'
      ? process.env.PANEL_SHORTCUT_DESKTOP_DIR.trim()
      : '';
    const desktopDir = configuredDesktopDir ? path.resolve(configuredDesktopDir) : '';
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', SHORTCUT_SCRIPT_PATH,
      '-Port', String(port),
      `-ShortcutName:${shortcutName}`,
    ];
    if (desktopDir) args.push(`-DesktopDir:${desktopDir}`);
    if (/\[string\]\s*\$Action\b/.test(scriptText)) args.push(`-Action:${action}`);

    const result = await runProcess(interpreter, args, { cwd: __dirname, timeoutMs: 30000 });
    if (result.timedOut) {
      return sendJson(res, 500, { ok: false, error: '创建快捷方式超时' });
    }
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || '').trim();
      return sendJson(res, 500, { ok: false, error: detail || `创建快捷方式失败（退出码 ${result.code}）` });
    }

    const shortcutFallback = path.join(desktopDir || path.join(os.homedir(), 'Desktop'), `${shortcutName}.lnk`);
    const reportedPath = parseShortcutCreatedPath(result.stdout, shortcutFallback);
    const shortcutPath = fsSync.existsSync(reportedPath) ? reportedPath : shortcutFallback;
    if (!fsSync.existsSync(shortcutPath)) {
      return sendJson(res, 500, { ok: false, error: '快捷方式脚本未生成目标文件' });
    }
    return sendJson(res, 200, { ok: true, shortcutPath, action, shortcutName, port });
  }

  if (req.method === 'POST' && pathname === '/api/system/shutdown') {
    const activeCount = getActiveCount();
    let triggered = false;
    const trigger = () => {
      if (triggered) return;
      triggered = true;
      if (typeof onShutdown !== 'function') return;
      Promise.resolve()
        .then(() => onShutdown('API_SHUTDOWN'))
        .catch((err) => {
          console.error(`[Req Pipeline Studio] 关停回调异常：${err?.message || err}`);
        });
    };
    const fallback = setTimeout(trigger, 500);
    fallback.unref?.();
    res.once('finish', () => {
      clearTimeout(fallback);
      trigger();
    });
    return sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid, activeCount });
  }


  return false;
}

export { getEnvironmentHealth, resolvePowerShellExecutable };
