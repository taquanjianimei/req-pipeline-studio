import fsSync from 'node:fs';
import { listPipelineTaskIds, persistPipelineState, pushPipelineEvent } from '../orchestrator/state.mjs';
import { isSamePath } from '../infra/fs-safe.mjs';
import { getEnvironmentHealth } from './system.mjs';
import { PIPELINE_TERMINAL_STATUSES } from '../config/constants.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PIPELINE_DEFAULT_MAX_REWORK_ROUNDS,
  PIPELINE_MODES,
  PORT,
} from '../config/constants.mjs';
import { isRegisteredWorkspace, loadConfig } from '../config/store.mjs';
import { readReqConfig, validateDshOptions } from '../config/req-config.mjs';
import { assertLocalWriteRequest, readJsonBody, sendJson } from '../infra/http.mjs';
import { isSafeReqDirName, resolveInside } from '../infra/fs-safe.mjs';
import { killProcessTree } from '../infra/process.mjs';
import { validateAgyOptions } from '../providers/agy.mjs';
import { defaultProviderRegistry } from '../providers/registry.mjs';
import {
  normalizeDshTimeouts,
  parseDshBoolean,
  resolveAutoSelfHealOption,
  resolveDshMaxResumeRetries,
} from '../providers/dsh.mjs';
import { checkPrdGateNative } from '../workspace/requirements.mjs';
import { loadTaskDagPlan } from '../orchestrator/dag.mjs';
import { defaultRuntime } from '../orchestrator/runtime.mjs';
import {
  buildPipelineSnapshot,
  finalizePipeline,
  pruneRunsJsonl,
  readPipelineEventsSince,
  readPipelineState,
} from '../orchestrator/state.mjs';
import {
  createPipelineRun,
  removeResumeCheckpointForRun,
  runPipeline,
} from '../orchestrator/pipeline.mjs';
import { claimPendingResume, readPendingResume } from '../self-heal/checkpoint.mjs';

const { activeJobs, activePipelines, getActivePipelineForWorkspace } = defaultRuntime;

export async function handlePipelineRoutes(req, res, url, { getPort = () => PORT, getResumeContext = () => ({}) } = {}) {
  const { pathname } = url;
  if (pathname.startsWith('/api/pipeline/')) {
    const writeMethods = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
    if (writeMethods.has(req.method)) {
      assertLocalWriteRequest(req);
    }
  }
  if (req.method === 'POST' && pathname === '/api/pipeline/start') {
    const body = await readJsonBody(req);
    const rawWorkDir = typeof body.workDir === 'string' ? body.workDir.trim() : '';
    const reqDir = body.reqDir;
    const mode = body.mode === undefined || body.mode === null || body.mode === '' ? 'full' : body.mode;
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    if (typeof mode !== 'string' || !PIPELINE_MODES.includes(mode)) {
      return sendJson(res, 400, { ok: false, error: `mode 非法，允许值：${PIPELINE_MODES.join(', ')}` });
    }
    const cfg = await loadConfig();
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    const reqConfig = await readReqConfig(reqRoot);
    const agyOptions = validateAgyOptions({
      ...body,
      agyModel: body.agyModel !== undefined ? body.agyModel : reqConfig.agyModel,
      agyEffort: body.agyEffort !== undefined ? body.agyEffort : reqConfig.agyEffort,
      agyTimeoutMinutes: body.agyTimeoutMinutes ?? reqConfig.agyTimeoutMinutes,
      agyMaxRetries: body.agyMaxRetries ?? reqConfig.agyMaxRetries,
    });
    const dshOptions = validateDshOptions({
      provider: body.provider ?? body.dshProvider ?? reqConfig.dshProvider,
      model: body.model ?? body.dshModel ?? reqConfig.dshModel,
      dshEffort: body.dshEffort ?? reqConfig.dshEffort,
    });
    // 只有请求体显式给出的值才参与「显式优先」，需求级默认值要让位给任务级覆盖。
    const dshExplicit = {
      provider: body.provider ?? body.dshProvider ?? '',
      model: body.model ?? body.dshModel ?? '',
      dshEffort: body.dshEffort ?? '',
    };
    const timeouts = normalizeDshTimeouts({
      ...body,
      idleTimeoutSeconds: body.idleTimeoutSeconds ?? reqConfig.dshIdleTimeoutSeconds,
      hardTimeoutSeconds: body.hardTimeoutSeconds ?? reqConfig.dshHardTimeoutSeconds,
    });
    const autoWrapUp = parseDshBoolean(body.autoWrapUp, true);
    const autoSelfHeal = resolveAutoSelfHealOption(body.autoSelfHeal, reqConfig.autoSelfHeal);
    const resumeRetriesOption = resolveDshMaxResumeRetries(
      body.dshMaxResumeRetries ?? reqConfig.dshMaxResumeRetries
    );
    let maxReworkRounds = PIPELINE_DEFAULT_MAX_REWORK_ROUNDS;
    if (body.maxReworkRounds !== undefined && body.maxReworkRounds !== null) {
      const raw = body.maxReworkRounds;
      const num = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
      if (!Number.isInteger(num) || num < 0 || num > 3) {
        return sendJson(res, 400, { ok: false, error: 'maxReworkRounds 必须是 0..3 的整数' });
      }
      maxReworkRounds = num;
    }

    if (mode !== 'tasks_only') {
      const prdGate = await checkPrdGateNative(workDir, reqDir);
      if (!prdGate.ready) {
        return sendJson(res, 400, {
          ok: false,
          error: 'PRD 门禁未通过，请先补齐缺失的验收标准',
          issues: prdGate.issues,
          prdGate,
        });
      }
    } else if ((await listPipelineTaskIds(reqRoot)).length === 0) {
      return sendJson(res, 400, {
        ok: false,
        error: 'tasks_only 模式要求 tasks/T*.md 任务书已存在',
        issues: ['未找到 tasks/T01.md 等任务书'],
      });
    }
    // 已有任务书的模式先做契约预校验：非法 frontmatter 或依赖环路在启动前就返回 400，
    // 不让后台 run 起来后才失败。
    if (['tasks_only', 'verify_only', 'resume'].includes(mode)) {
      const existingTaskIds = await listPipelineTaskIds(reqRoot);
      if (existingTaskIds.length > 0) {
        try {
          await loadTaskDagPlan(reqRoot, existingTaskIds);
        } catch (err) {
          return sendJson(res, 400, {
            ok: false,
            error: `任务书契约校验失败：${err?.message || err}`,
            issues: [err?.message || String(err)],
          });
        }
      }
    }
    const health = await getEnvironmentHealth();
    // PREFLIGHT 只探活本次 mode 实际会用到的 provider，避免 tasks_only 因未配置 agy 而被拦。
    const modesToStages = {
      full: ['planning', 'coding', 'verify'],
      tasks_only: ['coding'],
      verify_only: ['verify'],
      plan_only: ['planning'],
      resume: ['coding', 'verify'],
    };
    const stageNames = modesToStages[mode] || [];
    const providerIds = new Set(
      stageNames.map((stage) => defaultProviderRegistry.resolveForStage(stage, reqConfig).providerId)
    );
    if (providerIds.has('dsh') && !health.dshPath) {
      return sendJson(res, 400, { ok: false, error: 'PREFLIGHT 失败：未找到 dsh 可执行文件' });
    }
    if (providerIds.has('agy') && !health.agy?.available) {
      return sendJson(res, 400, {
        ok: false,
        error: `PREFLIGHT 失败：agy 不可用${health.agy?.error ? `（${health.agy.error}）` : ''}`,
      });
    }
    for (const providerId of providerIds) {
      if (providerId === 'dsh' || providerId === 'agy') continue;
      const provider = defaultProviderRegistry.get(providerId);
      const providerHealth = await provider.health().catch((err) => ({
        available: false,
        error: err?.message || String(err),
      }));
      if (!providerHealth?.available) {
        return sendJson(res, 400, {
          ok: false,
          error: `PREFLIGHT 失败：provider ${providerId} 不可用${providerHealth?.error ? `（${providerHealth.error}）` : ''}`,
        });
      }
    }
    if (getActivePipelineForWorkspace(workDir)) {
      return sendJson(res, 409, { ok: false, error: '该工作区已有流水线在运行，请等待结束或先终止' });
    }
    if ([...activeJobs.values()].some(
      (item) => item.status === 'running' && isSamePath(item.workDir, workDir)
    )) {
      return sendJson(res, 409, { ok: false, error: '该工作区有任务正在运行，请等待结束或先终止' });
    }

    const runId = crypto.randomUUID();
    await pruneRunsJsonl(path.join(reqRoot, 'runs')).catch(() => {});
    const run = createPipelineRun({
      workDir,
      reqDir,
      reqRoot,
      mode,
      maxReworkRounds,
      runId,
      options: {
        ...agyOptions,
        ...timeouts,
        autoWrapUp,
        autoSelfHeal,
        maxParallelTasks: body.maxParallelTasks ?? reqConfig.maxParallelTasks ?? 1,
        dshMaxResumeRetries: resumeRetriesOption,
        provider: dshOptions.provider,
        model: dshOptions.model,
        dshEffort: dshOptions.dshEffort,
        dshExplicit,
        permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : '',
        approvalPolicy: typeof body.approvalPolicy === 'string' ? body.approvalPolicy : '',
        port: getPort(),
        resumeDir: getResumeContext().resumeDir,
        restartService: getResumeContext().restartService,
      },
    });
    activePipelines.set(runId, run);
    pushPipelineEvent(run, {
      kind: 'run_start',
      level: 'info',
      text: `流水线已启动：mode=${mode}，工作区互斥锁已获取`,
    });
    try {
      await persistPipelineState(run);
    } catch (err) {
      run.finalized = true;
      activePipelines.delete(runId);
      return sendJson(res, 500, { ok: false, error: `流水线状态初始化失败：${err?.message || err}` });
    }
    sendJson(res, 200, { ok: true, runId, status: 'running', phase: run.phase });
    void runPipeline(run);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/pipeline/status') {
    const rawWorkDir = url.searchParams.get('workDir');
    const reqDir = url.searchParams.get('reqDir');
    const runId = url.searchParams.get('runId');
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    const cfg = await loadConfig();
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    let active = runId ? activePipelines.get(runId) : getActivePipelineForWorkspace(workDir);
    if (active && (!isSamePath(active.workDir, workDir) || active.reqDir.toLowerCase() !== reqDir.toLowerCase())) {
      if (runId) return sendJson(res, 403, { ok: false, error: 'runId 不属于指定工作区或需求' });
      active = null;
    }
    if (active) await active.persistChain?.catch(() => {});
    let persisted = await readPipelineState(workDir, reqDir);
    if (runId) {
      if (persisted && persisted.runId !== runId) {
        return sendJson(res, 403, { ok: false, error: 'runId 与当前需求持久化状态不匹配' });
      }
      if (persisted && (!isSamePath(persisted.workDir, workDir)
        || String(persisted.reqDir || '').toLowerCase() !== reqDir.toLowerCase())) {
        return sendJson(res, 403, { ok: false, error: 'runId 不属于指定工作区或需求' });
      }
      if (!active && !persisted) {
        return sendJson(res, 404, { ok: false, error: 'Pipeline run not found' });
      }
    }
    const resumeContext = getResumeContext() || {};
    const pendingResume = await readPendingResume(getPort(), resumeContext.resumeDir || '');
    if (active) {
      const snapshot = buildPipelineSnapshot(active);
      if (!persisted || persisted.runId !== active.runId) persisted = snapshot;
      return sendJson(res, 200, { ok: true, activeRun: snapshot, persistedState: persisted, pendingResume });
    }
    return sendJson(res, 200, { ok: true, activeRun: null, persistedState: persisted, pendingResume });
  }

  if (req.method === 'GET' && pathname === '/api/pipeline/stream') {
    const rawWorkDir = url.searchParams.get('workDir');
    const reqDir = url.searchParams.get('reqDir');
    const runId = url.searchParams.get('runId');
    if (!runId) {
      return sendJson(res, 404, { ok: false, error: 'Pipeline run not found' });
    }
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    const cfg = await loadConfig();
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const run = activePipelines.get(runId);
    if (run && (!isSamePath(run.workDir, workDir) || run.reqDir.toLowerCase() !== reqDir.toLowerCase())) {
      return sendJson(res, 403, { ok: false, error: 'runId 不属于指定工作区或需求' });
    }
    const persisted = run ? null : await readPipelineState(workDir, reqDir);
    if (!run && !persisted) {
      return sendJson(res, 404, { ok: false, error: 'Pipeline run not found' });
    }
    if (persisted && persisted.runId !== runId) {
      return sendJson(res, 403, { ok: false, error: 'runId 与当前需求持久化状态不匹配' });
    }
    if (persisted && (!isSamePath(persisted.workDir, workDir)
      || String(persisted.reqDir || '').toLowerCase() !== reqDir.toLowerCase())) {
      return sendJson(res, 403, { ok: false, error: 'runId 不属于指定工作区或需求' });
    }

    const sinceRaw = url.searchParams.get('since') ?? req.headers['last-event-id'] ?? '0';
    const sinceSeq = Number.parseInt(String(sinceRaw), 10);
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      return sendJson(res, 400, { ok: false, error: '非法的 since 游标' });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    const backlog = await readPipelineEventsSince(reqRoot, runId, sinceSeq);
    for (const event of backlog) {
      res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    if (!run) {
      res.end();
      return;
    }
    if (run.status !== 'running' || run.finalized) {
      res.end();
      return;
    }
    run.clients.add(res);
    if (!run.heartbeat) {
      run.heartbeat = setInterval(() => {
        for (const client of [...run.clients]) {
          try { client.write(': ping\n\n'); } catch { run.clients.delete(client); }
        }
      }, 15_000);
      run.heartbeat.unref?.();
    }
    req.on('close', () => {
      run.clients.delete(res);
      if (run.clients.size === 0 && run.heartbeat) {
        clearInterval(run.heartbeat);
        run.heartbeat = null;
      }
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/pipeline/stop') {
    const body = await readJsonBody(req);
    const rawWorkDir = typeof body.workDir === 'string' ? body.workDir.trim() : '';
    const reqDir = body.reqDir;
    const runId = body.runId;
    if (!runId) {
      return sendJson(res, 404, { ok: false, error: 'Pipeline run not found' });
    }
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    const cfg = await loadConfig();
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const run = activePipelines.get(runId);
    if (run && (!isSamePath(run.workDir, workDir) || run.reqDir.toLowerCase() !== reqDir.toLowerCase())) {
      return sendJson(res, 403, { ok: false, error: 'runId 不属于指定工作区或需求' });
    }
    if (run) {
      if (run.finalized) {
        await run.finalizePromise?.catch(() => {});
        return sendJson(res, 200, { ok: true, runId, status: run.status });
      }
      run.cancelRequested = true;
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
      await finalizePipeline(run, 'CANCELLED', { text: '流水线已被用户中止' });
      return sendJson(res, 200, { ok: true, runId, status: 'CANCELLED' });
    }

    const persisted = await readPipelineState(workDir, reqDir);
    if (!persisted) {
      return sendJson(res, 404, { ok: false, error: 'Pipeline run not found' });
    }
    if (persisted.runId !== runId) {
      return sendJson(res, 403, { ok: false, error: 'runId 与当前需求持久化状态不匹配' });
    }
    if (!isSamePath(persisted.workDir, workDir)
      || String(persisted.reqDir || '').toLowerCase() !== reqDir.toLowerCase()) {
      return sendJson(res, 403, { ok: false, error: 'runId 不属于指定工作区或需求' });
    }
    if (PIPELINE_TERMINAL_STATUSES.has(persisted.status)) {
      return sendJson(res, 200, { ok: true, runId, status: persisted.status });
    }
    return sendJson(res, 409, { ok: false, error: `流水线当前状态为 ${persisted.status}，无法终止` });
  }

  if (req.method === 'POST' && pathname === '/api/pipeline/claim-resume') {
    const body = await readJsonBody(req);
    const rawWorkDir = typeof body.workDir === 'string' ? body.workDir.trim() : '';
    if (!rawWorkDir) return sendJson(res, 400, { ok: false, error: 'workDir 不能为空' });
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(await loadConfig(), workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const resumeContext = getResumeContext() || {};
    const pending = await readPendingResume(getPort(), resumeContext.resumeDir || '');
    if (!pending) return sendJson(res, 409, { ok: false, error: '没有待确认的自愈续跑检查点' });
    if (pending.workDir && !isSamePath(pending.workDir, workDir)) {
      return sendJson(res, 403, { ok: false, error: '待确认的检查点不属于该工作区' });
    }
    const result = await claimPendingResume({
      port: getPort(),
      resumeDir: resumeContext.resumeDir,
      restartService: resumeContext.restartService,
    });
    return sendJson(res, result.claimed ? 200 : 409, result);
  }

  return false;
}
