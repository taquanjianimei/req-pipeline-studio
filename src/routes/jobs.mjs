import path from 'node:path';
import { validateDshOptions } from '../config/req-config.mjs';
import { isSamePath } from '../infra/fs-safe.mjs';
import { PORT } from '../config/constants.mjs';
import { isRegisteredWorkspace, loadConfig } from '../config/store.mjs';
import { readReqConfig, resolveEffectiveTaskDsh } from '../config/req-config.mjs';
import { readJsonBody, sendJson } from '../infra/http.mjs';
import { isSafeReqDirName, isSafeTaskId, resolveInside } from '../infra/fs-safe.mjs';
import { killProcessTree } from '../infra/process.mjs';
import {
  normalizeDshTimeouts,
  parseDshBoolean,
  resolveAutoSelfHealOption,
  resolveDshMaxResumeRetries,
} from '../providers/dsh.mjs';
import { defaultRuntime } from '../orchestrator/runtime.mjs';
import { startDshJob } from '../self-heal/job-runner.mjs';

const { activeJobs, activePipelines } = defaultRuntime;

export async function handleJobRoutes(req, res, url, { getPort = () => PORT, getResumeContext = () => ({}) } = {}) {
  const { pathname } = url;
  if (req.method === 'POST' && pathname === '/api/jobs/run-dsh') {
    const body = await readJsonBody(req);
    const { workDir, reqDir, taskId, sessionId, feedback, provider, model, dshEffort, permissionMode, approvalPolicy, timeoutSeconds, idleTimeoutSeconds, hardTimeoutSeconds, autoWrapUp, autoSelfHeal, dshMaxResumeRetries } = body;
    if (!workDir || !isSafeReqDirName(reqDir) || !isSafeTaskId(taskId)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir、reqDir 或 taskId' });
    }
    const cfg = await loadConfig();
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqConfig = await readReqConfig(
      resolveInside(path.join(path.resolve(workDir), '.workflow', 'reqs'), reqDir)
    );
    const explicitDsh = validateDshOptions({ provider, model, dshEffort });
    const effectiveDsh = resolveEffectiveTaskDsh(reqConfig, taskId, explicitDsh);
    const resumeRetriesOption = resolveDshMaxResumeRetries(dshMaxResumeRetries ?? reqConfig.dshMaxResumeRetries);
    const runningJob = [...activeJobs.values()].find(
      (item) => item.status === 'running' && isSamePath(item.workDir, workDir)
    );
    const runningPipeline = [...activePipelines.values()].find(
      (item) => (!item.status || item.status === 'running') && isSamePath(item.workDir, workDir)
    );
    const busy = runningJob || runningPipeline;
    if (busy) {
      return sendJson(res, 409, {
        ok: false,
        error: `工作区正在运行任务 ${busy.taskId || busy.runId || busy.pipelineId || ''}，请等待结束或先终止`,
      });
    }
    const job = startDshJob({
      workDir,
      reqDir,
      taskId,
      sessionId,
      feedback,
      provider: effectiveDsh.dshOptions.provider,
      model: effectiveDsh.dshOptions.model,
      dshEffort: effectiveDsh.dshOptions.dshEffort,
      permissionMode,
      approvalPolicy,
      timeoutSeconds,
      idleTimeoutSeconds,
      hardTimeoutSeconds,
      autoWrapUp,
      dshMaxResumeRetries: resumeRetriesOption,
      autoSelfHeal: resolveAutoSelfHealOption(autoSelfHeal, reqConfig.autoSelfHeal),
      // 显式指定新会话（空 sessionId）视为重新开始，清空历史自愈计数。
      resetSelfHealOnNewSession: !String(sessionId || '').trim(),
      triggerSource: 'manual_job',
      port: getPort(),
      resumeDir: getResumeContext().resumeDir,
      restartService: getResumeContext().restartService,
    });
    return sendJson(res, 200, { ok: true, jobId: job.jobId, status: job.status });
  }

  if (req.method === 'GET' && pathname === '/api/jobs/stream') {
    const jobId = url.searchParams.get('jobId');
    const job = activeJobs.get(jobId);
    if (!job) {
      return sendJson(res, 404, { ok: false, error: 'Job not found' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    for (const ev of job.events) {
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
    if (job.status !== 'running') {
      res.end();
      return;
    }
    job.clients.add(res);
    req.on('close', () => {
      job.clients.delete(res);
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/jobs/kill') {
    const body = await readJsonBody(req);
    const job = activeJobs.get(body.jobId);
    if (!job) return sendJson(res, 404, { ok: false, error: 'Job not found' });
    if (job.status === 'running') {
      job.killRequested = true;
      if (job.child?.pid) {
        job.status = 'killed';
        killProcessTree(job.child.pid);
      }
    }
    return sendJson(res, 200, { ok: true, status: job.status });
  }

  return false;
}
