import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BaseAgentProvider, normalizeAgentEvent, normalizeAgentResult } from './contract.mjs';
import { buildSpawnSpec, killProcessTree, runProcess } from '../infra/process.mjs';
import { isDirectorySync } from '../infra/fs-safe.mjs';
import { createHttpError } from '../infra/http.mjs';

/**
 * stdout/stderr 尾部截断：内存里只保留最近 limit 个字符，
 * 避免长任务把完整输出一直堆着（dsh 适配器复用同一实现）。
 */
export function appendTail(current, chunk, limit = 256 * 1024) {
  const next = current + chunk;
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/**
 * 通用 CLI Provider 适配器模板
 *
 * 只需提供可执行文件名、参数拼装函数和可选的行解析函数，即可在零依赖前提下
 * 接入 Claude Code、Codex、OpenCode、Gemini CLI 等任意外部编码代理。
 */
export class GenericCliProvider extends BaseAgentProvider {
  /**
   * @param {object} config
   * @param {string} config.id
   * @param {string} [config.name]
   * @param {string} config.command 可执行文件名或绝对路径
   * @param {string} [config.envBinKey] 覆盖可执行文件路径的环境变量名（如 'CLAUDE_BIN'）
   * @param {string[]} [config.versionArgs] 探活命令参数，默认 ['--version']
   * @param {(prompt: string, options: object) => string[]} config.buildArgs
   * @param {(line: string) => object|null} [config.parseLine]
   * @param {object} [config.capabilities]
   */
  constructor(config) {
    super({
      id: config.id,
      name: config.name || config.id,
      capabilities: config.capabilities,
    });
    this.command = config.command;
    this.envBinKey = config.envBinKey || '';
    this.versionArgs = Array.isArray(config.versionArgs) ? config.versionArgs : ['--version'];
    this.buildArgs = config.buildArgs;
    this.parseLine = typeof config.parseLine === 'function' ? config.parseLine : null;
  }

  resolveExecutable() {
    if (this.envBinKey) {
      const explicit = typeof process.env[this.envBinKey] === 'string' ? process.env[this.envBinKey].trim() : '';
      if (explicit) {
        const resolved = path.resolve(explicit);
        if (fsSync.existsSync(resolved)) return { binPath: resolved, error: null };
        return { binPath: null, error: `${this.envBinKey} path not found: ${resolved}` };
      }
    }
    if (path.isAbsolute(this.command)) {
      return fsSync.existsSync(this.command)
        ? { binPath: this.command, error: null }
        : { binPath: null, error: `Executable not found: ${this.command}` };
    }
    const candidates = process.platform === 'win32'
      ? [this.command, `${this.command}.exe`, `${this.command}.cmd`, `${this.command}.bat`]
      : [this.command];
    const pathEntries = (process.env.PATH || '').split(path.delimiter);
    for (const entry of pathEntries) {
      const dir = entry.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) continue;
      for (const name of candidates) {
        const full = path.join(dir, name);
        if (fsSync.existsSync(full)) return { binPath: full, error: null };
      }
    }
    return { binPath: null, error: `未在 PATH 中找到 ${this.command}` };
  }

  async health() {
    const res = this.resolveExecutable();
    if (!res.binPath) {
      return { available: false, binPath: null, version: null, error: res.error };
    }
    const probe = await runProcess(res.binPath, this.versionArgs, { timeoutMs: 10_000 });
    const out = `${probe.stdout}\n${probe.stderr}`.trim();
    if (probe.timedOut) {
      return { available: false, binPath: res.binPath, version: null, error: `${this.id} 版本探活超时` };
    }
    if (probe.code !== 0) {
      return { available: false, binPath: res.binPath, version: null, error: out || `exit ${probe.code}` };
    }
    const match = out.match(/\d+\.\d+\.\d+(?:[-.\w]+)?/);
    return {
      available: true,
      binPath: res.binPath,
      version: match ? match[0] : (out.split(/\r?\n/)[0] || null),
      error: null,
    };
  }

  spawn({ workDir, prompt, options = {}, timeoutMs = 20 * 60_000, onEvent = null }) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw createHttpError(400, 'prompt 不能为空');
    }
    if (typeof workDir !== 'string' || !isDirectorySync(workDir)) {
      throw createHttpError(400, '无效的 workDir');
    }
    const res = this.resolveExecutable();
    if (!res.binPath) {
      throw createHttpError(503, res.error || `未找到 ${this.id} 可执行文件`);
    }

    const args = this.buildArgs(prompt, this.validateOptions(options));
    const spec = buildSpawnSpec(res.binPath, args);
    const child = spawn(spec.command, spec.args, {
      cwd: path.resolve(workDir),
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true', NO_COLOR: '1' },
    });

    let stdoutBuf = '';
    let lineBuf = '';
    let stderr = '';
    let finalText = '';
    let sessionId = null;
    let timedOut = false;
    let killedByUser = false;
    let settled = false;
    let resolveDone = null;
    const promise = new Promise((resolve) => { resolveDone = resolve; });

    const emit = (ev) => {
      if (typeof onEvent !== 'function' || !ev) return;
      try { onEvent(normalizeAgentEvent(this.id, ev)); } catch { /* ignore */ }
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (child.pid) void killProcessTree(child.pid);
        }, timeoutMs)
      : null;

    const handleLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      if (this.parseLine) {
        const parsed = this.parseLine(trimmed);
        if (parsed) {
          if (parsed.sessionId) sessionId = parsed.sessionId;
          // 只用正文字段累计 finalText：init/tool_use 这类过程事件不能混进最终回答。
          if (parsed.fullText || parsed.kind === 'assistant' || parsed.kind === 'result') {
            const body = parsed.fullText ?? parsed.text ?? '';
            if (body) finalText += `${body}\n`;
          }
          emit(parsed);
          return;
        }
      }
      finalText += `${trimmed}\n`;
      emit({ level: 'info', kind: 'stdout', text: trimmed.slice(0, 300) });
    };

    child.stdout.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      stdoutBuf = appendTail(stdoutBuf, txt);
      lineBuf += txt;
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || '';
      for (const line of parts) handleLine(line);
    });

    child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      stderr = appendTail(stderr, txt);
      for (const line of txt.split(/\r?\n/)) {
        if (line.trim()) emit({ level: 'warn', kind: 'stderr', text: line.trim().slice(0, 300) });
      }
    });

    const settle = (code, spawnErr = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (lineBuf.trim()) handleLine(lineBuf);
      const exitCode = Number.isInteger(code) ? code : 1;
      const ok = !spawnErr && !timedOut && !killedByUser && exitCode === 0;
      resolveDone(normalizeAgentResult({
        ok,
        exitCode,
        timedOut,
        killedByUser,
        sessionId,
        finalText: (finalText || stdoutBuf).trim(),
        stderr: stderr.trim(),
        error: spawnErr ? spawnErr.message : (ok ? null : (timedOut ? `${this.id} 执行超时` : (stderr.trim() || `exit ${exitCode}`))),
      }));
    };

    child.on('error', (err) => settle(1, err));
    child.on('close', (code) => settle(code));

    return {
      pid: child.pid ?? null,
      promise,
      async kill() {
        killedByUser = true;
        if (child.pid) await killProcessTree(child.pid);
      },
    };
  }
}
