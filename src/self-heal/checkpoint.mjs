import fs from 'node:fs/promises';
import { writeFileAtomic, writeJsonAtomic } from '../infra/fs-safe.mjs';
import { persistPipelineState, pushPipelineEvent } from '../orchestrator/state.mjs';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PIPELINE_DEFAULT_MAX_REWORK_ROUNDS,
  PORT,
  RESUME_CHECKPOINT_VERSION,
} from '../config/constants.mjs';
import { isRegisteredWorkspace, loadConfig } from '../config/store.mjs';
import { readReqConfig, resolveEffectiveTaskDsh } from '../config/req-config.mjs';
import { isSafeReqDirName, isSafeTaskId, resolveInside } from '../infra/fs-safe.mjs';
import { defaultRuntime } from '../orchestrator/runtime.mjs';
import { createPipelineRun, runPipeline } from '../orchestrator/pipeline.mjs';
import { readSessionsFile } from './diagnose.mjs';
import {
  buildSelfHealResumePrompt,
  resumeCheckpointPath,
  resumeClaimingPath,
  resumePendingPath,
  validateResumeSelfHealBudget,
} from './repair.mjs';
import { startDshJob } from './job-runner.mjs';

const { activePipelines, getActivePipelineForWorkspace } = defaultRuntime;

async function loadCheckpointFile(file) {
  try {
    return { ok: true, checkpoint: JSON.parse(await fs.readFile(file, 'utf8')) };
  } catch (err) {
    return { ok: false, reason: `检查点 JSON 无法解析：${err?.message || err}` };
  }
}

// 版本/过期/工作区/需求目录/任务书校验：认领闸门与正式认领共用，避免两处口径漂移。
async function resolveCheckpointEnvelope(checkpoint) {
  if (checkpoint?.version !== RESUME_CHECKPOINT_VERSION) {
    return { ok: false, reason: `检查点版本不支持：${checkpoint?.version}` };
  }
  const expiresAt = Date.parse(checkpoint.expiresAt);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return { ok: false, reason: `检查点已过期（expiresAt=${checkpoint.expiresAt}）` };
  }
  const workDir = typeof checkpoint.workDir === 'string' ? path.resolve(checkpoint.workDir) : '';
  if (!workDir || !isRegisteredWorkspace(await loadConfig(), workDir)) {
    return { ok: false, reason: `工作区未注册：${checkpoint.workDir}` };
  }
  if (!isSafeReqDirName(checkpoint.reqDir)) return { ok: false, reason: `非法 reqDir：${checkpoint.reqDir}` };
  if (!isSafeTaskId(checkpoint.taskId)) return { ok: false, reason: `非法 taskId：${checkpoint.taskId}` };

  let reqRoot;
  try {
    reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), checkpoint.reqDir);
  } catch (err) {
    return { ok: false, reason: `reqDir 越界：${err?.message || err}` };
  }
  if (!fsSync.existsSync(reqRoot) || !fsSync.statSync(reqRoot).isDirectory()) {
    return { ok: false, reason: `需求目录不存在：${checkpoint.reqDir}` };
  }
  if (!fsSync.existsSync(resolveInside(reqRoot, path.join('tasks', `${checkpoint.taskId}.md`)))) {
    return { ok: false, reason: `任务书不存在：${checkpoint.taskId}.md` };
  }
  return { ok: true, workDir, reqRoot };
}

async function readPendingResume(port = PORT, resumeDir) {
  try {
    return JSON.parse(await fs.readFile(resumePendingPath(port, resumeDir), 'utf8'));
  } catch {
    return null;
  }
}

async function cleanupPendingResume(port, resumeDir) {
  await fs.rm(resumePendingPath(port, resumeDir), { force: true }).catch(() => {});
}

async function processResumeCheckpointOnStartup({ port = PORT, resumeDir, restartService, force = false } = {}) {
  const checkpointFile = resumeCheckpointPath(port, resumeDir);
  const claimingFile = resumeClaimingPath(port, resumeDir);
  if (!fsSync.existsSync(checkpointFile)) return { claimed: false };

  // confirm 闸门：只在未显式 force 的启动路径生效，确认后保留原认领流程。
  if (!force) {
    const loaded = await loadCheckpointFile(checkpointFile);
    if (!loaded.ok) {
      await fs.rm(checkpointFile, { force: true }).catch(() => {});
      console.warn(`[Req Pipeline Studio] 忽略自愈恢复检查点：${loaded.reason}`);
      return { claimed: false, reason: loaded.reason };
    }
    const envelope = await resolveCheckpointEnvelope(loaded.checkpoint);
    if (!envelope.ok) {
      await fs.rm(checkpointFile, { force: true }).catch(() => {});
      console.warn(`[Req Pipeline Studio] 忽略自愈恢复检查点：${envelope.reason}`);
      return { claimed: false, reason: envelope.reason };
    }
    const reqConfig = await readReqConfig(envelope.reqRoot);
    if (reqConfig.selfHealResumeMode === 'confirm') {
      await writeJsonAtomic(resumePendingPath(port, resumeDir), {
        ...loaded.checkpoint,
        pendingAt: new Date().toISOString(),
      });
      return {
        claimed: false,
        pendingConfirm: true,
        taskId: loaded.checkpoint.taskId,
        reqDir: loaded.checkpoint.reqDir,
        repairRound: loaded.checkpoint.repairRound,
      };
    }
  }

  try {
    await fs.rename(checkpointFile, claimingFile);
  } catch (err) {
    // 已被并发实例认领或已被清理，静默退出。
    if (err?.code === 'ENOENT') return { claimed: false };
    return { claimed: false, reason: `认领检查点失败：${err?.message || err}` };
  }
  await cleanupPendingResume(port, resumeDir);

  const reject = async (reason) => {
    console.warn(`[Req Pipeline Studio] 忽略自愈恢复检查点：${reason}`);
    await fs.rm(claimingFile, { force: true }).catch(() => {});
    return { claimed: false, reason };
  };

  const loaded = await loadCheckpointFile(claimingFile);
  if (!loaded.ok) return reject(loaded.reason);
  const checkpoint = loaded.checkpoint;
  const envelope = await resolveCheckpointEnvelope(checkpoint);
  if (!envelope.ok) return reject(envelope.reason);
  const { workDir, reqRoot } = envelope;

  const runsDir = path.join(reqRoot, 'runs');
  const budget = validateResumeSelfHealBudget((await readSessionsFile(runsDir))[checkpoint.taskId], checkpoint.repairRound);
  if (!budget.ok) return reject(budget.reason);

  await fs.rm(claimingFile, { force: true }).catch(() => {});
  const resumeName = `${checkpoint.taskId}-selfheal-resume-${checkpoint.repairRound}.md`;
  const resumeRel = `.workflow/reqs/${checkpoint.reqDir}/runs/${resumeName}`;
  const resumeContent = buildSelfHealResumePrompt({
    reqDir: checkpoint.reqDir,
    taskId: checkpoint.taskId,
    round: checkpoint.repairRound,
  });
  await fs.mkdir(runsDir, { recursive: true });
  await writeFileAtomic(path.join(runsDir, resumeName), resumeContent);

  const wantsPipeline = checkpoint.triggerSource === 'pipeline';
  const reply = {
    ok: true,
    claimed: true,
    triggerSource: checkpoint.triggerSource || 'manual_job',
    taskId: checkpoint.taskId,
    reqDir: checkpoint.reqDir,
    repairRound: checkpoint.repairRound,
    resumeFile: resumeRel,
    dispatched: false,
  };

  try {
    if (wantsPipeline) {
      const existing = getActivePipelineForWorkspace(workDir);
      if (existing) return { ...reply, reason: `工作区已有运行中的流水线 ${existing.runId}，跳过自动恢复` };
      const runId = typeof checkpoint.pipelineRunId === 'string' && checkpoint.pipelineRunId
        ? checkpoint.pipelineRunId
        : crypto.randomUUID();
      const run = createPipelineRun({
        workDir,
        reqDir: checkpoint.reqDir,
        reqRoot,
        mode: 'resume',
        maxReworkRounds: Number.isInteger(checkpoint.maxReworkRounds) ? checkpoint.maxReworkRounds : 0,
        runId,
        options: {
          agyMode: checkpoint.agyMode,
          agyModel: checkpoint.agyModel,
          agyEffort: checkpoint.agyEffort,
          agyTimeoutMinutes: checkpoint.agyTimeoutMinutes,
          agyMaxRetries: checkpoint.agyMaxRetries,
          idleTimeoutSeconds: checkpoint.idleTimeoutSeconds,
          hardTimeoutSeconds: checkpoint.hardTimeoutSeconds,
          autoWrapUp: checkpoint.autoWrapUp,
          autoSelfHeal: checkpoint.autoSelfHeal !== false,
          dshMaxResumeRetries: checkpoint.dshMaxResumeRetries,
          provider: checkpoint.provider,
          model: checkpoint.model,
          dshEffort: checkpoint.dshEffort,
          dshExplicit: checkpoint.dshExplicit,
          permissionMode: checkpoint.permissionMode,
          approvalPolicy: checkpoint.approvalPolicy,
          port,
          resumeDir,
          restartService,
        },
      });
      run.selfHealResumeFeedbackByTask = {
        [checkpoint.taskId]: { rel: resumeRel, content: resumeContent },
      };
      activePipelines.set(runId, run);
      pushPipelineEvent(run, {
        kind: 'self_heal_resume',
        level: 'warn',
        taskId: checkpoint.taskId,
        text: `已认领自愈检查点（第 ${checkpoint.repairRound} 轮修复），自动续跑任务 ${checkpoint.taskId}`,
      });
      await persistPipelineState(run);
      void runPipeline(run);
      return { ...reply, dispatched: true, runId };
    }

    const job = startDshJob({
      workDir,
      reqDir: checkpoint.reqDir,
      taskId: checkpoint.taskId,
      sessionId: checkpoint.sessionId || '',
      feedback: resumeContent,
      provider: checkpoint.provider,
      model: checkpoint.model,
      dshEffort: checkpoint.dshEffort,
      permissionMode: checkpoint.permissionMode,
      approvalPolicy: checkpoint.approvalPolicy,
      idleTimeoutSeconds: checkpoint.idleTimeoutSeconds,
      hardTimeoutSeconds: checkpoint.hardTimeoutSeconds,
      autoWrapUp: checkpoint.autoWrapUp,
      dshMaxResumeRetries: checkpoint.dshMaxResumeRetries,
      autoSelfHeal: checkpoint.autoSelfHeal !== false,
      resetSelfHealOnNewSession: false,
      triggerSource: 'manual_job',
      port,
      resumeDir,
      restartService,
    });
    return { ...reply, dispatched: true, jobId: job.jobId };
  } catch (err) {
    return { ...reply, reason: `恢复派发失败：${err?.message || err}` };
  }
}

// 人工确认续跑：pending 文件只是展示/确认凭据，真正认领仍走检查点本体的 force 通道。
async function claimPendingResume({ port = PORT, resumeDir, restartService } = {}) {
  const pending = await readPendingResume(port, resumeDir);
  if (!pending) return { claimed: false, reason: '没有待确认的自愈续跑检查点' };
  if (!fsSync.existsSync(resumeCheckpointPath(port, resumeDir))) {
    await cleanupPendingResume(port, resumeDir);
    return { claimed: false, reason: '检查点已失效，请忽略该待确认记录' };
  }
  const result = await processResumeCheckpointOnStartup({ port, resumeDir, restartService, force: true });
  if (result.claimed) await cleanupPendingResume(port, resumeDir);
  return result;
}

export {
  processResumeCheckpointOnStartup,
  claimPendingResume,
  readPendingResume,
};
