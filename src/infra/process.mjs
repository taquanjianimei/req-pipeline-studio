import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR } from '../config/constants.mjs';
import { createHttpError } from './http.mjs';

export function probeTcpPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

export function buildSpawnSpec(binPath, args) {
  const ext = path.extname(binPath).toLowerCase();
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const unsafeArg = args.find((arg) => /["\r\n\0]/.test(String(arg)));
    if (unsafeArg !== undefined) {
      throw createHttpError(400, '批处理可执行文件参数不能包含引号、换行或 NUL 字符');
    }
    const commandLine = `"${binPath}" ${args.map((arg) => `"${String(arg)}"`).join(' ')}`.trim();
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      verbatim: true,
    };
  }
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    return { command: process.execPath, args: [binPath, ...args], verbatim: false };
  }
  return { command: binPath, args, verbatim: false };
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      killer.once('error', () => resolve(false));
      killer.once('close', (code) => resolve(code === 0));
    });
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return Promise.resolve(true);
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }
}

export function runProcess(cmd, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      const spec = buildSpawnSpec(cmd, args);
      child = spawn(spec.command, spec.args, {
        cwd: options.cwd || ROOT_DIR,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(options.env || {}) },
      });
    } catch (err) {
      resolve({ code: 1, stdout: '', stderr: err?.message || String(err), timedOut: false });
      return;
    }

    if (typeof options.onChild === 'function') {
      try { options.onChild(child); } catch { /* 观察者不得影响进程本身 */ }
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let fallbackTimer = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve({ code: Number.isInteger(code) ? code : 1, stdout, stderr, timedOut });
    };

    timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killProcessTree(child.pid);
          fallbackTimer = setTimeout(() => finish(1), 1500);
        }, options.timeoutMs)
      : null;

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });

    child.on('close', (code) => finish(code));
  });
}

export function parseLastJsonLine(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // keep scanning
      }
    }
  }
  return null;
}

import fsSync from 'node:fs';

export function resolvePowerShellExecutable() {
  const candidates = process.platform === 'win32'
    ? [
        process.env.PWSH_BIN,
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ].filter(Boolean)
    : [process.env.PWSH_BIN, '/usr/bin/pwsh', '/usr/local/bin/pwsh'].filter(Boolean);
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
}
