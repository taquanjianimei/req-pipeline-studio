import fs from 'node:fs/promises';
import { defaultRuntime } from './runtime.mjs';
import { killProcessTree } from '../infra/process.mjs';
import path from 'node:path';
import { PIPELINE_EVENT_LIMIT } from '../config/constants.mjs';
import { isSafeTaskId, readTextSafe, resolveInside, writeJsonAtomic } from '../infra/fs-safe.mjs';

const { activeJobs, activePipelines } = defaultRuntime;

function pipelineStateFilePath(reqRoot) {
  return path.join(reqRoot, 'runs', 'pipeline-state.json');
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

function pushPipelineEvent(run, event) {
  if (!run) return;
  const item = {
    ts: new Date().toISOString(),
    source: event.source || 'pipeline',
    level: event.level || 'info',
    kind: event.kind || 'log',
    text: String(event.text ?? ''),
    phase: event.phase || run.phase,
  };
  if (event.taskId) item.taskId = event.taskId;
  if (event.status) item.status = event.status;
  run.events.push(item);
  if (run.events.length > PIPELINE_EVENT_LIMIT) run.events.shift();
  run.lastActivityAt = item.ts;
  const payload = `data: ${JSON.stringify(item)}\n\n`;
  for (const res of [...run.clients]) {
    try {
      res.write(payload);
    } catch {
      run.clients.delete(res);
    }
  }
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
    const child = run.activeChild;
    run.activeChild = null;
    if (child?.handle) {
      try { await child.handle.kill(); } catch { /* already exited */ }
    }
    if (child?.job) {
      child.job.killRequested = true;
      if (child.job.child?.pid) {
        try { await killProcessTree(child.job.child.pid); } catch { /* already exited */ }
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
  closePipelineClients,
  finalizePipeline,
  setPipelinePhase,
  assertPipelineActive,
  listPipelineTaskIds,
  extractReworkTaskIds,
};
