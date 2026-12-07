import fs from 'node:fs/promises';
import { writeFileAtomic } from '../infra/fs-safe.mjs';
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
  validateResumeSelfHealBudget,
} from './repair.mjs';
import { startDshJob } from './job-runner.mjs';

const { activePipelines, getActivePipelineForWorkspace } = defaultRuntime;

async function processResumeCheckpointOnStartup({ port = PORT, resumeDir, restartService } = {}) {
  const checkpointFile = resumeCheckpointPath(port, resumeDir);
  const claimingFile = resumeClaimingPath(port, resumeDir);
  if (!fsSync.existsSync(checkpointFile)) return { claimed: false };

  try {
    await fs.rename(checkpointFile, claimingFile);
  } catch (err) {
    // 已被并发实例认领或已被清理，静默退出。
    if (err?.code === 'ENOENT') return { claimed: false };
    return { claimed: false, reason: `认领检查点失败：${err?.message || err}` };
  }

  const reject = async (reason) => {
    console.warn(`[Req Pipeline Studio] 忽略自愈恢复检查点：${reason}`);
    await fs.rm(claimingFile, { force: true }).catch(() => {});
    return { claimed: false, reason };
  };

  let checkpoint;
  try {
    checkpoint = JSON.parse(await fs.readFile(claimingFile, 'utf8'));
  } catch (err) {
    return reject(`检查点 JSON 无法解析：${err?.message || err}`);
  }
  if (checkpoint?.version !== RESUME_CHECKPOINT_VERSION) {
    return reject(`检查点版本不支持：${checkpoint?.version}`);
  }
  const expiresAt = Date.parse(checkpoint.expiresAt);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return reject(`检查点已过期（expiresAt=${checkpoint.expiresAt}）`);
  }

  const workDir = typeof checkpoint.workDir === 'string' ? path.resolve(checkpoint.workDir) : '';
  if (!workDir || !isRegisteredWorkspace(await loadConfig(), workDir)) {
    return reject(`工作区未注册：${checkpoint.workDir}`);
  }
  if (!isSafeReqDirName(checkpoint.reqDir)) return reject(`非法 reqDir：${checkpoint.reqDir}`);
  if (!isSafeTaskId(checkpoint.taskId)) return reject(`非法 taskId：${checkpoint.taskId}`);

  let reqRoot;
  try {
    reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), checkpoint.reqDir);
  } catch (err) {
    return reject(`reqDir 越界：${err?.message || err}`);
  }
  if (!fsSync.existsSync(reqRoot) || !fsSync.statSync(reqRoot).isDirectory()) {
    return reject(`需求目录不存在：${checkpoint.reqDir}`);
  }
  if (!fsSync.existsSync(resolveInside(reqRoot, path.join('tasks', `${checkpoint.taskId}.md`)))) {
    return reject(`任务书不存在：${checkpoint.taskId}.md`);
  }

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




export { processResumeCheckpointOnStartup };
