#!/usr/bin/env node
// 面板外 CLI：给 Gemini 等无桌面能力的客户端回填需求产物、触发流水线与验收。
// 零依赖，仅用 Node 18+ 内置 fetch；成功 stdout 单行 JSON，失败 stderr `error: <code>: <message>`。
import fs from 'node:fs/promises';
import process from 'node:process';

const DEFAULT_PORT = 3842;

const USAGE = `用法：
  reqp req list --work-dir <dir>
  reqp req detail --work-dir <dir> --req <reqDir>
  reqp req new --work-dir <dir> --name <slug> [--title <名称>]
  reqp pipeline start --work-dir <dir> --req <reqDir> [--mode full|tasks_only]
  reqp pipeline status --work-dir <dir> --req <reqDir> [--run <runId>]
  reqp pipeline stop --work-dir <dir> --req <reqDir> --run <runId> --yes
  reqp task attach --work-dir <dir> --req <reqDir> --task <Txx> [--target report|research|prd|plan|verify] [--file <path>|--stdin] [--no-mark-passed]
  reqp verify run --work-dir <dir> --req <reqDir> [--task <Txx>] [--cmd "<命令>"]...
  reqp events tail --work-dir <dir> --req <reqDir> --run <runId> [--since <seq>] [--limit <n>] [--timeout <ms>]

--req-dir/--run-id/--content 为等价长别名，位置参数写法也兼容。

全局：--port <端口>（默认 ${DEFAULT_PORT}，或环境变量 PIPELINE_PANEL_PORT）、--base <http://127.0.0.1:3842>
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (!key) throw new UsageError('空参数');
    if (eq !== -1) {
      flags[key] = token.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      if (key === 'cmd') {
        flags.cmd = Array.isArray(flags.cmd) ? [...flags.cmd, next] : [next];
      } else {
        flags[key] = next;
      }
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function pickFlag(flags, ...names) {
  for (const name of names) {
    const value = flags[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (typeof value !== 'string' || !value.trim()) {
    throw new UsageError(`缺少 --${name}`);
  }
  return value.trim();
}

function resolveBase(flags) {
  if (typeof flags.base === 'string' && flags.base.trim()) {
    return flags.base.trim().replace(/\/+$/, '');
  }
  const port = String(flags.port || process.env.PIPELINE_PANEL_PORT || DEFAULT_PORT).trim();
  if (!/^\d+$/.test(port)) throw new UsageError(`非法的端口: ${port}`);
  return `http://127.0.0.1:${port}`;
}

async function readContent(flags) {
  if (flags.stdin === true) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  if (typeof flags.file === 'string') {
    return fs.readFile(flags.file, 'utf8');
  }
  if (typeof flags.content === 'string') return flags.content;
  throw new UsageError('需要 --file <path>、--stdin 或 --content <文本>');
}

async function request(base, method, pathname, { query = null, body = null } = {}) {
  const url = new URL(`${base}${pathname}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
  }
  const headers = { Origin: base };
  if (body !== null) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    const failure = new Error(`无法连接面板 ${base}：${err?.message || err}`);
    failure.code = 'unreachable';
    throw failure;
  }
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { ok: false, error: text.slice(0, 500) || `HTTP ${response.status}` };
  }
  if (!response.ok || payload?.ok === false) {
    const failure = new Error(payload?.error || `HTTP ${response.status}`);
    failure.code = payload?.errorCode || `http_${response.status}`;
    failure.httpStatus = response.status;
    throw failure;
  }
  return payload;
}

async function readEventStream(base, query, { limit = 50, timeoutMs = 5000 } = {}) {
  const url = new URL(`${base}/api/pipeline/stream`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || 5000));
  timer.unref?.();
  const response = await fetch(url, { headers: { Origin: base }, signal: controller.signal });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const failure = new Error(text.slice(0, 500) || `HTTP ${response.status}`);
    failure.code = `http_${response.status}`;
    throw failure;
  }
  const events = [];
  const seen = new Set();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  try {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          let event;
          try {
            event = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }
          const key = event.seq !== undefined ? `seq:${event.seq}` : JSON.stringify(event);
          if (seen.has(key)) continue;
          seen.add(key);
          events.push(event);
          if (events.length >= limit) {
            done = true;
            break;
          }
        }
        if (done) break;
        index = buffer.indexOf('\n\n');
      }
      if (done) break;
    }
  } catch (err) {
    if (err?.name !== 'AbortError') throw err;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const lastSeq = events.reduce((max, event) => (Number(event.seq) > max ? Number(event.seq) : max), 0);
  return { events, lastSeq };
}

async function runCommand(base, argv) {
  const { positionals, flags } = parseArgs(argv);
  const [group, action, ...rest] = positionals;

  if (!group || group === 'help' || flags.help === true) {
    process.stdout.write(USAGE);
    return undefined;
  }

  if (group === 'req' && action === 'list') {
    const workDir = requireFlag(flags, 'work-dir');
    return request(base, 'GET', '/api/reqs', { query: { workDir } });
  }

  if (group === 'req' && action === 'detail') {
    const reqDir = pickFlag(flags, 'req', 'req-dir') || rest[0];
    if (!reqDir) throw new UsageError('缺少 --req');
    const workDir = requireFlag(flags, 'work-dir');
    return request(base, 'GET', '/api/reqs/detail', { query: { workDir, reqDir } });
  }

  if (group === 'req' && action === 'new') {
    const reqDir = pickFlag(flags, 'name', 'req', 'req-dir') || rest[0];
    if (!reqDir) throw new UsageError('缺少 --name');
    const workDir = requireFlag(flags, 'work-dir');
    const title = typeof flags.title === 'string' && flags.title.trim() ? flags.title.trim() : reqDir;
    return request(base, 'POST', '/api/reqs/init', { body: { workDir, reqDir, title } });
  }

  if (group === 'pipeline' && action === 'start') {
    const workDir = requireFlag(flags, 'work-dir');
    const reqDir = pickFlag(flags, 'req', 'req-dir');
    if (!reqDir) throw new UsageError('缺少 --req');
    return request(base, 'POST', '/api/pipeline/start', {
      body: { workDir, reqDir, mode: typeof flags.mode === 'string' ? flags.mode : 'full' },
    });
  }

  if (group === 'pipeline' && action === 'status') {
    const workDir = requireFlag(flags, 'work-dir');
    const reqDir = pickFlag(flags, 'req', 'req-dir');
    if (!reqDir) throw new UsageError('缺少 --req');
    return request(base, 'GET', '/api/pipeline/status', {
      query: { workDir, reqDir, runId: pickFlag(flags, 'run', 'run-id') },
    });
  }

  if (group === 'pipeline' && action === 'stop') {
    const workDir = requireFlag(flags, 'work-dir');
    const reqDir = pickFlag(flags, 'req', 'req-dir');
    if (!reqDir) throw new UsageError('缺少 --req');
    const runId = pickFlag(flags, 'run', 'run-id');
    if (!runId) throw new UsageError('缺少 --run');
    if (flags.yes !== true) throw new UsageError('stop 会终止正在运行的流水线，需要 --yes 确认');
    return request(base, 'POST', '/api/pipeline/stop', { body: { workDir, reqDir, runId } });
  }

  if (group === 'task' && action === 'attach') {
    const taskId = pickFlag(flags, 'task') || rest[0];
    if (!taskId) throw new UsageError('缺少 --task（示例: T01）');
    const workDir = requireFlag(flags, 'work-dir');
    const reqDir = pickFlag(flags, 'req', 'req-dir');
    if (!reqDir) throw new UsageError('缺少 --req');
    const content = await readContent(flags);
    return request(base, 'POST', '/api/reqs/task-attach', {
      body: {
        workDir,
        reqDir,
        taskId,
        target: typeof flags.target === 'string' ? flags.target : 'report',
        content,
        markPassed: flags['no-mark-passed'] !== true,
      },
    });
  }

  if (group === 'verify' && action === 'run') {
    const workDir = requireFlag(flags, 'work-dir');
    const reqDir = pickFlag(flags, 'req', 'req-dir');
    if (!reqDir) throw new UsageError('缺少 --req');
    const extraCommands = Array.isArray(flags.cmd) ? flags.cmd : (typeof flags.cmd === 'string' ? [flags.cmd] : []);
    return request(base, 'POST', '/api/reqs/verify-run', {
      body: { workDir, reqDir, taskId: flags.task, extraCommands },
    });
  }

  if (group === 'events' && action === 'tail') {
    const workDir = requireFlag(flags, 'work-dir');
    const reqDir = pickFlag(flags, 'req', 'req-dir');
    if (!reqDir) throw new UsageError('缺少 --req');
    const runId = pickFlag(flags, 'run', 'run-id');
    if (!runId) throw new UsageError('缺少 --run');
    const since = Number.parseInt(String(flags.since ?? '0'), 10);
    if (!Number.isInteger(since) || since < 0) throw new UsageError('非法的 --since');
    const limit = Number.parseInt(String(flags.limit ?? '50'), 10);
    if (!Number.isInteger(limit) || limit < 1) throw new UsageError('非法的 --limit');
    const { events, lastSeq } = await readEventStream(base, { workDir, reqDir, runId, since }, {
      limit,
      timeoutMs: Number(flags.timeout || 5000),
    });
    return { ok: true, runId, events, lastSeq };
  }

  throw new UsageError(`未知命令: ${positionals.join(' ')}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const seed = parseArgs(argv);
  const base = resolveBase(seed.flags);
  const result = await runCommand(base, argv);
  if (result === undefined) return;
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((err) => {
  if (err instanceof UsageError) {
    process.stderr.write(`error: usage: ${err.message}\n`);
    process.exitCode = 2;
    return;
  }
  process.stderr.write(`error: ${err?.code || 'failed'}: ${err?.message || err}\n`);
  process.exitCode = 1;
});
