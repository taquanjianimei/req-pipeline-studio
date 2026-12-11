import fs from 'node:fs/promises';
import { defaultRuntime } from './runtime.mjs';
import { killProcessTree } from '../infra/process.mjs';
import path from 'node:path';
import { PIPELINE_EVENT_LIMIT, PIPELINE_EVENT_TEXT_LIMIT, PIPELINE_EVENTS_JSONL_KEEP, PIPELINE_EVENTS_JSONL_MAX_BYTES } from '../config/constants.mjs';
import { isSafeTaskId, readTextSafe, resolveInside, writeJsonAtomic } from '../infra/fs-safe.mjs';

const { activeJobs, activePipelines } = defaultRuntime;

function pipelineStateFilePath(reqRoot) {
  return path.join(reqRoot, 'runs', 'pipeline-state.json');
}

function pipelineEventsFilePath(reqRoot, runId) {
  return path.join(reqRoot, 'runs', `${runId}-events.jsonl`);
}

async function writePipelineStateAtomic(reqRoot, stateObj) {
  await writeJsonAtomic(pipelineStateFilePath(reqRoot), stateObj);
}

function buildPipelineSnapshot(run) {
  return {
    runId: run.runId,
    workDir: run.workDir,
    reqDir: run.reqDir,
    mode: run.mode,
    status: run.status,
    phase: run.phase,
    currentPhase: run.phase,
    currentTaskId: run.currentTaskId || null,
    reworkRound: run.reworkRound,
    maxReworkRounds: run.maxReworkRounds,
    verifyingCount: run.verifyingCount,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt || null,
    lastActivityAt: run.lastActivityAt,
    error: run.lastError || null,
    tasks: Object.values(run.taskStates),
    taskStates: run.taskStates,
    lastSeq: run.nextSeq ? run.nextSeq - 1 : 0,
  };
}

async function readPipelineState(workDir, reqDir) {
  const reqRoot = resolveInside(path.join(path.resolve(workDir), '.workflow', 'reqs'), reqDir);
  const readStateFile = async () => {
    try {
      const value = JSON.parse(await fs.readFile(pipelineStateFilePath(reqRoot), 'utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  };
  let parsed = await readStateFile();
  if (!parsed) return null;
  const live = activePipelines.get(parsed.runId);
  if (live?.finalized) {
    await live.persistChain?.catch(() => {});
    parsed = await readStateFile();
    if (!parsed) return null;
  }
  if (parsed.status === 'running' && !activePipelines.has(parsed.runId)) {
    parsed.status = 'INTERRUPTED';
    parsed.finishedAt = parsed.finishedAt || new Date().toISOString();
    parsed.error = parsed.error || '检测到服务重启后的 running 残留状态，已收敛为 INTERRUPTED';
    await writePipelineStateAtomic(reqRoot, parsed);
  }
  return parsed;
}

function persistPipelineState(run, { force = false } = {}) {
  if (!run) return Promise.resolve();
  if (run.finalized && !force) return Promise.resolve();
  const write = (run.persistChain || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (run.finalized && !force) return;
      await writePipelineStateAtomic(run.reqRoot, buildPipelineSnapshot(run));
    });
  run.persistChain = write;
  return write;
}

function appendPipelineEventJsonl(run, item) {
  if (!run?.reqRoot || !run?.runId) return;
  const file = pipelineEventsFilePath(run.reqRoot, run.runId);
  run.eventWriteChain = (run.eventWriteChain || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const stat = await fs.stat(file).catch(() => null);
      if (stat && stat.size > PIPELINE_EVENTS_JSONL_MAX_BYTES) {
        if (run.eventsJsonlTruncated) return;
        run.eventsJsonlTruncated = true;
        const marker = { ...item, level: 'warn', kind: 'events_truncated', text: '事件日志超过 20MB，后续事件仅保留内存' };
        await fs.appendFile(file, `${JSON.stringify(marker)}\n`, 'utf8').catch(() => {});
        return;
      }
      await fs.appendFile(file, `${JSON.stringify(item)}\n`, 'utf8').catch(() => {});
    });
}

function pushPipelineEvent(run, event) {
  if (!run) return;
  const seq = run.nextSeq || 1;
  run.nextSeq = seq + 1;
  const rawText = String(event.text ?? '');
  const item = {
    seq,
    ts: new Date().toISOString(),
    source: event.source || 'pipeline',
    level: event.level || 'info',
    kind: event.kind || 'log',
    text: rawText.length > PIPELINE_EVENT_TEXT_LIMIT
      ? `${rawText.slice(0, PIPELINE_EVENT_TEXT_LIMIT)}…[truncated]`
      : rawText,
    phase: event.phase || run.phase,
  };
  if (event.taskId) item.taskId = event.taskId;
  if (event.status) item.status = event.status;
  run.events.push(item);
  if (run.events.length > PIPELINE_EVENT_LIMIT) run.events.shift();
  run.lastActivityAt = item.ts;
  appendPipelineEventJsonl(run, item);
  const payload = `id: ${seq}\ndata: ${JSON.stringify(item)}\n\n`;
  for (const res of [...run.clients]) {
    try {
      res.write(payload);
    } catch {
      run.clients.delete(res);
    }
  }
}

async function readPipelineEventsSince(reqRoot, runId, sinceSeq = 0) {
  const since = Number.isFinite(Number(sinceSeq)) ? Math.max(0, Math.floor(Number(sinceSeq))) : 0;
  const run = activePipelines.get(runId);
  const sameRun = run && run.runId === runId && path.resolve(run.reqRoot) === path.resolve(reqRoot);
  if (sameRun) {
    const earliest = run.events[0]?.seq;
    if (!earliest || since >= earliest - 1) {
      return run.events.filter((event) => event.seq > since);
    }
  }
  const file = pipelineEventsFilePath(reqRoot, runId);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  if (!text) return sameRun ? run.events.filter((event) => event.seq > since) : [];
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (Number.isInteger(parsed.seq) && parsed.seq > since) events.push(parsed);
    } catch { /* 跳过损坏行 */ }
  }
  return events;
}

async function pruneRunsJsonl(runsDir, { keep = PIPELINE_EVENTS_JSONL_KEEP } = {}) {
  const entries = await fs.readdir(runsDir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.jsonl$/i.test(entry.name)) continue;
    const filePath = path.join(runsDir, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    if (stat) files.push({ filePath, mtimeMs: stat.mtimeMs });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const removed = [];
  for (const file of files.slice(Math.max(0, keep))) {
    await fs.rm(file.filePath, { force: true }).catch(() => {});
    removed.push(path.basename(file.filePath));
  }
  return { kept: files.slice(0, keep).map((file) => path.basename(file.filePath)), removed };
}

function closePipelineClients(run) {
  if (run.heartbeat) {
    clearInterval(run.heartbeat);
    run.heartbeat = null;
  }
  for (const res of [...run.clients]) {
    try { res.end(); } catch { /* client gone */ }
  }
  run.clients.clear();
}

function finalizePipeline(run, status, { text = '', error = '' } = {}) {
  if (!run) return Promise.resolve();
  if (run.finalizePromise) return run.finalizePromise;
  if (run.finalized) return Promise.resolve();
  run.finalized = true;
  run.status = status;
  run.phase = status;
  run.finishedAt = new Date().toISOString();
  run.lastActivityAt = run.finishedAt;
  if (error) run.lastError = error;

  run.finalizePromise = (async () => {
    const children = [];
    if (run.activeChild) children.push(run.activeChild);
    if (run.activeChildren instanceof Map) children.push(...run.activeChildren.values());
    run.activeChild = null;
    if (run.activeChildren instanceof Map) run.activeChildren.clear();

    // 流水线结束必须把所有仍在跑的子进程收干净，避免 live 状态与真实进程脱节。
    for (const child of children) {
      if (child?.handle) {
        try { await child.handle.kill(); } catch { /* already exited */ }
      }
      if (child?.job) {
        child.job.killRequested = true;
        if (child.job.child?.pid) {
          try { await killProcessTree(child.job.child.pid); } catch { /* already exited */ }
        }
      }
    }

    pushPipelineEvent(run, {
      level: status === 'PASSED' ? 'success' : (status === 'CANCELLED' ? 'warn' : 'error'),
      kind: 'terminal',
      status,
      text: text || `流水线已结束：${status}`,
    });
    try {
      await persistPipelineState(run, { force: true });
    } catch (err) {
      console.error(`[pipeline] 终态持久化失败: ${err?.message || err}`);
    }
    closePipelineClients(run);
  })();
  return run.finalizePromise;
}

async function setPipelinePhase(run, phase, text) {
  if (run.finalized || run.cancelRequested) return;
  run.phase = phase;
  run.lastActivityAt = new Date().toISOString();
  pushPipelineEvent(run, { kind: 'phase', level: 'info', text: text || `进入 ${phase} 阶段`, phase });
  await persistPipelineState(run);
}

function assertPipelineActive(run) {
  if (!run.cancelRequested && !run.finalized) return;
  const err = new Error('流水线已取消');
  err.pipelineCancelled = true;
  throw err;
}

async function listPipelineTaskIds(reqRoot) {
  const entries = await fs.readdir(path.join(reqRoot, 'tasks'), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((ent) => ent.isFile() && /^T.*\.md$/i.test(ent.name))
    .map((ent) => path.basename(ent.name, path.extname(ent.name)))
    .filter(isSafeTaskId)
    .sort((a, b) => {
      const numA = Number((a.match(/\d+/) || [0])[0]);
      const numB = Number((b.match(/\d+/) || [0])[0]);
      return numA - numB || a.localeCompare(b, 'en');
    });
}

function extractReworkTaskIds(verifyText, taskIds) {
  const mentioned = taskIds.filter((taskId) => {
    const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i').test(verifyText);
  });
  return mentioned.length > 0 ? mentioned : taskIds;
}



export {
  pipelineStateFilePath,
  writePipelineStateAtomic,
  buildPipelineSnapshot,
  readPipelineState,
  persistPipelineState,
  pushPipelineEvent,
  readPipelineEventsSince,
  pruneRunsJsonl,
  closePipelineClients,
  finalizePipeline,
  setPipelinePhase,
  assertPipelineActive,
  listPipelineTaskIds,
  extractReworkTaskIds,
};
