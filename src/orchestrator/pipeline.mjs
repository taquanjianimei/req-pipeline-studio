import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AGY_MAX_RETRIES_DEFAULT,
  AGY_RETRY_DELAY_DEFAULT_MS,
  AGY_TIMEOUT_DEFAULT_MINUTES,
  PORT,
} from '../config/constants.mjs';
import { readReqConfig, resolveEffectiveTaskDsh } from '../config/req-config.mjs';
import { readTextSafe, resolveInside, writeFileAtomic } from '../infra/fs-safe.mjs';
import { killProcessTree } from '../infra/process.mjs';
import { formatDagPlanSummary, loadTaskDagPlan, parseTaskSpecMetadata } from './dag.mjs';
import { captureChangedFiles, evaluateTaskScope } from './scope-guard.mjs';
import { defaultProviderRegistry } from '../providers/registry.mjs';
import { generateSummarySafely, parseStatus } from '../workspace/requirements.mjs';
import { readSessionsFile, writeSessionsFileAtomic } from '../self-heal/diagnose.mjs';
import { resumeCheckpointPath } from '../self-heal/repair.mjs';
import { startDshJob } from '../self-heal/job-runner.mjs';
import {
  buildPlanningPrompt,
  buildPlanningRetryPrompt,
  buildVerificationPrompt,
  buildVerificationRetryPrompt,
} from './prompts.mjs';
import { formatVerifyFailureFeedback, runVerificationCommands } from './verify-runner.mjs';
import {
  assertPipelineActive,
  extractReworkTaskIds,
  finalizePipeline,
  listPipelineTaskIds,
  persistPipelineState,
  pushPipelineEvent,
  setPipelinePhase,
} from './state.mjs';

async function runAgyStage(run, { role, prompt, stage = role === '验收' ? 'verify' : 'planning' }) {
  assertPipelineActive(run);
  const reqConfig = await readReqConfig(run.reqRoot).catch(() => ({}));
  const { providerId, provider, stageConfig } = defaultProviderRegistry.resolveForStage(stage, reqConfig);
  const handle = provider.spawn({
    workDir: run.workDir,
    prompt,
    options: {
      agyMode: stageConfig.mode || run.agyMode,
      agyModel: stageConfig.model || run.agyModel,
      agyEffort: stageConfig.effort || run.agyEffort,
      agyTimeoutMinutes: run.agyTimeoutMinutes,
      mode: stageConfig.mode || run.agyMode,
      model: stageConfig.model || run.agyModel,
      effort: stageConfig.effort || run.agyEffort,
    },
    timeoutMs: (run.agyTimeoutMinutes || AGY_TIMEOUT_DEFAULT_MINUTES) * 60_000,
    onEvent: (event) => {
      pushPipelineEvent(run, {
        source: event.source || providerId,
        level: event.level,
        kind: event.kind,
        text: event.text,
        phase: run.phase,
      });
    },
  });
  run.activeChild = { type: providerId, handle };
  pushPipelineEvent(run, {
    source: 'pipeline',
    level: 'info',
    kind: 'agy_start',
    text: `启动 ${role} ${providerId} 会话`,
  });
  let result;
  try {
    result = await handle.promise;
  } finally {
    if (run.activeChild?.handle === handle) run.activeChild = null;
  }
  assertPipelineActive(run);
  pushPipelineEvent(run, {
    source: 'agy',
    level: result.ok ? 'success' : 'error',
    kind: 'agy_done',
    text: result.ok
      ? `${role} agy 会话完成`
      : `${role} agy 会话失败：${result.error || `exit ${result.exitCode}`}`,
  });
  return result;
}

async function checkPlanningArtifacts(reqRoot) {
  const planText = await readTextSafe(path.join(reqRoot, '03-plan.md'));
  if (!planText || !planText.trim()) return { ok: false, taskIds: [] };
  const taskIds = [];
  for (const taskId of await listPipelineTaskIds(reqRoot)) {
    const text = await readTextSafe(path.join(reqRoot, 'tasks', `${taskId}.md`));
    if (text && text.trim()) taskIds.push(taskId);
  }
  return { ok: taskIds.length > 0, taskIds };
}

async function checkVerificationArtifact(reqRoot) {
  const text = await readTextSafe(path.join(reqRoot, '04-verify.md'));
  if (!text || !text.trim()) return { ok: false, text: '', status: null };
  const status = parseStatus(text);
  return { ok: ['PASSED', 'FAILED', 'BLOCKED'].includes(status), text, status };
}

function agyRetryDelayMs() {
  const raw = process.env.AGY_RETRY_DELAY_MS;
  const num = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : AGY_RETRY_DELAY_DEFAULT_MS;
}

// 重试退避期间仍响应 STOP：取消后立即返回，由上层 assertPipelineActive 收口。
async function sleepMs(ms, run = null) {
  const deadline = Date.now() + Math.max(0, Number(ms) || 0);
  while (Date.now() < deadline) {
    if (run && run.cancelRequested) return;
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(100, deadline - Date.now()));
    });
  }
}

async function executePlanning(run) {
  const maxRetries = Number.isInteger(run.agyMaxRetries) ? run.agyMaxRetries : AGY_MAX_RETRIES_DEFAULT;
  await setPipelinePhase(run, 'PLANNING', '开始规划拆解（agy 全新会话）');
  for (let attempt = 0; ; attempt += 1) {
    const result = await runAgyStage(run, {
      role: '规划',
      prompt: attempt === 0 ? buildPlanningPrompt(run.reqDir) : buildPlanningRetryPrompt(run.reqDir),
    });
    const artifacts = await checkPlanningArtifacts(run.reqRoot);
    if (result.timedOut === true) {
      if (artifacts.ok) {
        pushPipelineEvent(run, {
          level: 'warn',
          kind: 'agy_artifact_recovered',
          text: `规划 agy 会话超时，但已生成有效的 03-plan.md 与 ${artifacts.taskIds.length} 个任务书，不再重跑规划`,
        });
      } else if (attempt < maxRetries) {
        pushPipelineEvent(run, {
          level: 'warn',
          kind: 'agy_retry',
          text: `规划 agy 会话超时且未生成有效交付物，第 ${attempt + 1}/${maxRetries} 次重试`,
        });
        await sleepMs(agyRetryDelayMs(), run);
        assertPipelineActive(run);
        continue;
      } else {
        throw new Error('规划阶段失败：agy 会话超时，且未生成有效的 03-plan.md 与任务书');
      }
    } else if (!result.ok) {
      throw new Error(`规划阶段失败：${result.error || `agy 退出码 ${result.exitCode}`}`);
    } else if (!artifacts.ok) {
      throw new Error('规划阶段未生成有效的 03-plan.md 或 tasks/T*.md 任务书');
    }
    pushPipelineEvent(run, {
      kind: 'plan_ready',
      level: 'success',
      text: `规划完成：03-plan.md 与 ${artifacts.taskIds.length} 个任务书已生成`,
    });
    return artifacts.taskIds;
  }
}

async function executeVerification(run, taskIds) {
  const maxRetries = Number.isInteger(run.agyMaxRetries) ? run.agyMaxRetries : AGY_MAX_RETRIES_DEFAULT;
  run.verifyingCount += 1;
  await persistPipelineState(run);

  // 先跑任务书声明的客观验收命令：失败即短路返工，不再消耗一次 agy 独立验收。
  const taskSpecs = [];
  for (const taskId of taskIds) {
    const text = await fs.readFile(path.join(run.reqRoot, 'tasks', `${taskId}.md`), 'utf8').catch(() => '');
    if (text) taskSpecs.push(parseTaskSpecMetadata(taskId, text, taskIds));
  }
  const evidence = await runVerificationCommands({
    workDir: run.workDir,
    reqRoot: run.reqRoot,
    taskSpecs,
    isCancelled: () => run.cancelRequested === true,
    onEvent: (event) => pushPipelineEvent(run, { ...event, phase: run.phase }),
  });
  assertPipelineActive(run);
  const passedCount = evidence.results.filter((item) => item.passed).length;
  pushPipelineEvent(run, {
    kind: 'verify_commands_done',
    level: evidence.commandsStatus === 'FAILED' ? 'warn' : 'info',
    text: `客观验收命令：${evidence.commandsStatus}（通过 ${passedCount}/${evidence.results.length}）`,
    status: evidence.commandsStatus,
  });
  if (evidence.commandsStatus === 'FAILED') {
    const feedback = formatVerifyFailureFeedback(evidence);
    run.lastVerifyText = feedback;
    return { verdict: 'FAILED', source: 'verify_commands', failedTaskIds: evidence.failedTaskIds, feedback };
  }

  for (let attempt = 0; ; attempt += 1) {
    const result = await runAgyStage(run, {
      role: '验收',
      prompt: attempt === 0
        ? buildVerificationPrompt(run.reqDir, taskIds)
        : buildVerificationRetryPrompt(run.reqDir, taskIds),
    });
    const artifact = await checkVerificationArtifact(run.reqRoot);
    if (result.timedOut === true) {
      if (artifact.ok) {
        pushPipelineEvent(run, {
          level: 'warn',
          kind: 'agy_artifact_recovered',
          text: `验收 agy 会话超时，但已生成合法的 04-verify.md（status=${artifact.status}），按该结论继续`,
        });
      } else if (attempt < maxRetries) {
        pushPipelineEvent(run, {
          level: 'warn',
          kind: 'agy_retry',
          text: `验收 agy 会话超时且未生成合法的 04-verify.md，第 ${attempt + 1}/${maxRetries} 次重试`,
        });
        await sleepMs(agyRetryDelayMs(), run);
        assertPipelineActive(run);
        continue;
      } else {
        throw new Error('验收阶段失败：agy 会话超时，且未生成合法的 04-verify.md');
      }
    } else if (!result.ok) {
      throw new Error(`验收阶段失败：${result.error || `agy 退出码 ${result.exitCode}`}`);
    } else if (!artifact.ok) {
      throw new Error('验收阶段未生成合法的 04-verify.md（缺少 status 或 status 非法）');
    }
    run.lastVerifyText = artifact.text;
    const verdict = artifact.status;
    pushPipelineEvent(run, {
      kind: 'verify_result',
      level: verdict === 'PASSED' ? 'success' : 'warn',
      text: `独立验收结论：${verdict}`,
      status: verdict,
    });
    return verdict;
  }
}

function buildCodingPrompt(run, taskId, feedbackText) {
  const reqBase = `.workflow/reqs/${run.reqDir}`;
  const parts = [
    `请执行任务书 ${reqBase}/tasks/${taskId}.md。`,
    `先阅读任务书与 ${reqBase}/02-prd.md，按任务书要求完成代码修改并自测。`,
    `完成后将执行报告写入 ${reqBase}/runs/${taskId}-report.md，注明改动的文件与自测命令结果。`,
  ];
  if (feedbackText) parts.push(`返工反馈：\n${feedbackText}`);
  return parts.join('\n\n');
}

async function runProviderCodingTask(run, taskId, routing, feedbackText) {
  const { providerId, provider, stageConfig } = routing;
  const runsDir = path.join(run.reqRoot, 'runs');
  const reportRel = `.workflow/reqs/${run.reqDir}/runs/${taskId}-report.md`;
  const reportFull = resolveInside(run.reqRoot, `runs/${taskId}-report.md`);
  const options = {
    ...(stageConfig.mode ? { mode: stageConfig.mode } : {}),
    ...(stageConfig.model ? { model: stageConfig.model } : {}),
    ...(stageConfig.effort ? { effort: stageConfig.effort } : {}),
  };
  const handle = provider.spawn({
    workDir: run.workDir,
    prompt: buildCodingPrompt(run, taskId, feedbackText),
    options,
    timeoutMs: Math.max(1, Number(run.hardTimeoutSeconds) || 3600) * 1000,
    onEvent: (event) => {
      pushPipelineEvent(run, {
        source: providerId,
        level: event.level,
        kind: event.kind,
        text: event.text,
        taskId,
        phase: run.phase,
      });
    },
  });
  run.activeChild = { type: providerId, handle };
  if (run.activeChildren instanceof Map) run.activeChildren.set(taskId, { type: providerId, handle });
  let result;
  try {
    result = await handle.promise;
  } finally {
    if (run.activeChild?.handle === handle) run.activeChild = null;
    if (run.activeChildren instanceof Map && run.activeChildren.get(taskId)?.handle === handle) {
      run.activeChildren.delete(taskId);
    }
  }
  assertPipelineActive(run);

  if (result?.ok === true) {
    const existingReport = await readTextSafe(reportFull);
    if (!String(existingReport || '').trim()) {
      const body = String(result.finalText || '').trim()
        || `任务 ${taskId} 已执行完成，但外部 Provider 未返回报告正文。`;
      await writeFileAtomic(reportFull, `${body}\n`);
    }
    const sessions = await readSessionsFile(runsDir).catch(() => ({}));
    const existing = sessions[taskId] && typeof sessions[taskId] === 'object' ? sessions[taskId] : {};
    sessions[taskId] = {
      ...existing,
      session_id: result.sessionId || existing.session_id || '',
      ok: true,
      provider: providerId,
      model: stageConfig.model || existing.model || '',
      report_source: 'external',
      report_file: reportRel,
      updated_at: new Date().toISOString(),
    };
    await writeSessionsFileAtomic(runsDir, sessions);
  }
  return { ...result, report_source: 'external' };
}

async function executeSinglePipelineTask(run, taskId, sessions, { rework = false } = {}) {
  assertPipelineActive(run);
  const existing = run.taskStates[taskId] || {};
  const sessionRecord = sessions[taskId] && typeof sessions[taskId] === 'object' ? sessions[taskId] : {};
  const sessionId = sessionRecord.session_id || existing.sessionId || '';
  const resumeFeedback = run.selfHealResumeFeedbackByTask?.[taskId];
  if (resumeFeedback) delete run.selfHealResumeFeedbackByTask[taskId];

  if (!rework && sessionRecord.ok === true) {
    run.taskStates[taskId] = {
      ...existing,
      taskId,
      status: 'skipped',
      ok: true,
      sessionId,
      finishedAt: new Date().toISOString(),
    };
    run.currentTaskId = taskId;
    pushPipelineEvent(run, {
      kind: 'task_skip',
      level: 'muted',
      taskId,
      text: `任务 ${taskId} 已通过，续跑跳过`,
    });
    await persistPipelineState(run);
    return;
  }

  run.currentTaskId = taskId;
  run.taskStates[taskId] = {
    ...existing,
    taskId,
    status: 'running',
    ok: null,
    sessionId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  pushPipelineEvent(run, {
    kind: 'task_start',
    level: 'info',
    taskId,
    text: `开始执行任务 ${taskId}${rework ? '（返工）' : ''}`,
  });
  await persistPipelineState(run);

  const taskConfig = await readReqConfig(run.reqRoot);
  const feedbackText = resumeFeedback?.content || (rework ? (run.lastVerifyText || '') : '');
  const taskSpecText = await fs.readFile(path.join(run.reqRoot, 'tasks', `${taskId}.md`), 'utf8').catch(() => '');
  const taskSpec = taskSpecText ? parseTaskSpecMetadata(taskId, taskSpecText, null) : null;
  const scopeGlobs = Array.isArray(taskSpec?.allowedGlobs) ? taskSpec.allowedGlobs : [];
  const scopeBaseline = scopeGlobs.length > 0 ? await captureChangedFiles(run.workDir) : null;
  // 显式 provider 只有命中已注册的 Agent Provider 时才作为首选（compc/wb 等是 DSH 渠道名，不参与路由）。
  const explicitAgentProvider = run.dshExplicit?.provider && defaultProviderRegistry.has(run.dshExplicit.provider)
    ? run.dshExplicit.provider
    : undefined;
  const routing = defaultProviderRegistry.resolveForStage('coding', taskConfig, {
    providerId: explicitAgentProvider,
  });
  let finishedJob;
  if (routing.providerId === 'dsh') {
    const effectiveDsh = resolveEffectiveTaskDsh(taskConfig, taskId, run.dshExplicit);
    const job = startDshJob({
      workDir: run.workDir,
      reqDir: run.reqDir,
      taskId,
      sessionId,
      feedback: feedbackText,
      provider: effectiveDsh.dshOptions.provider,
      model: effectiveDsh.dshOptions.model,
      dshEffort: effectiveDsh.dshOptions.dshEffort,
      permissionMode: run.permissionMode,
      approvalPolicy: run.approvalPolicy,
      idleTimeoutSeconds: run.idleTimeoutSeconds,
      hardTimeoutSeconds: run.hardTimeoutSeconds,
      autoWrapUp: run.autoWrapUp,
      dshMaxResumeRetries: run.dshMaxResumeRetries,
      autoSelfHeal: run.autoSelfHeal !== false,
      resetSelfHealOnNewSession: !resumeFeedback && !String(sessionId || '').trim(),
      triggerSource: 'pipeline',
      port: run.port ?? PORT,
      resumeDir: run.resumeDir,
      restartService: run.restartService,
      pipelineRun: run,
      isCancelled: () => run.cancelRequested === true,
      onEvent: (event) => {
        pushPipelineEvent(run, {
          source: 'dsh',
          level: event.level,
          kind: event.kind,
          text: event.text,
          taskId,
          phase: run.phase,
        });
      },
    });
    run.activeChild = { type: 'dsh', job };
    if (run.activeChildren instanceof Map) run.activeChildren.set(taskId, { type: 'dsh', job });
    try {
      finishedJob = await job.donePromise;
    } finally {
      if (run.activeChild?.job === job) run.activeChild = null;
      if (run.activeChildren instanceof Map && run.activeChildren.get(taskId)?.job === job) {
        run.activeChildren.delete(taskId);
      }
    }
  } else {
    finishedJob = {
      result: await runProviderCodingTask(run, taskId, routing, feedbackText),
      exitCode: 0,
    };
  }

  if (finishedJob.restartPending === true) {
    run.taskStates[taskId] = {
      ...run.taskStates[taskId],
      status: 'restarting',
      ok: false,
      sessionId: finishedJob.result?.session_id || sessionId,
      finishedAt: new Date().toISOString(),
      error: '自愈修复完成，等待服务重启后断点续跑',
    };
    await persistPipelineState(run);
    const restartError = new Error(`任务 ${taskId} 自愈修复完成，等待服务重启后断点续跑`);
    restartError.pipelineRestarting = true;
    throw restartError;
  }
  assertPipelineActive(run);

  if (finishedJob.result?.ok !== true) {
    const reason = finishedJob.result?.stream_error
      || finishedJob.result?.error
      || finishedJob.result?.final_reason
      || `exit ${finishedJob.result?.exit_code ?? finishedJob.exitCode ?? 1}`;
    run.taskStates[taskId] = {
      ...run.taskStates[taskId],
      status: 'failed',
      ok: false,
      sessionId: finishedJob.result?.session_id || sessionId,
      finishedAt: new Date().toISOString(),
      error: reason,
    };
    pushPipelineEvent(run, {
      kind: 'task_failed',
      level: 'error',
      taskId,
      text: `任务 ${taskId} 执行失败：${reason}`,
    });
    await persistPipelineState(run);
    throw new Error(`任务 ${taskId} 执行失败：${reason}`);
  }

  if (scopeBaseline) {
    const scope = await evaluateTaskScope({
      workDir: run.workDir,
      reqDir: run.reqDir,
      allowedGlobs: scopeGlobs,
      beforeSnapshot: scopeBaseline,
      ignoreGlobs: Array.isArray(taskConfig.scopeIgnoreGlobs) ? taskConfig.scopeIgnoreGlobs : [],
    });
    if (scope.checked && scope.violations.length > 0) {
      const strict = (taskConfig.scopeEnforcement || 'warn') === 'strict';
      run.taskStates[taskId] = {
        ...run.taskStates[taskId],
        scopeViolations: scope.violations,
        scopeChecked: true,
      };
      pushPipelineEvent(run, {
        kind: 'scope_violation',
        level: strict ? 'error' : 'warn',
        taskId,
        text: `任务 ${taskId} 修改越界（${scope.violations.length} 个文件）：${scope.violations.join('、')}`,
      });
      if (strict) {
        run.taskStates[taskId] = {
          ...run.taskStates[taskId],
          status: 'failed',
          ok: false,
          finishedAt: new Date().toISOString(),
          error: `变更范围越界：${scope.violations.join('、')}`,
        };
        pushPipelineEvent(run, {
          kind: 'task_failed',
          level: 'error',
          taskId,
          text: `任务 ${taskId} 修改越界，strict 模式已阻断`,
        });
        await persistPipelineState(run);
        throw new Error(`任务 ${taskId} 修改越界：${scope.violations.join('、')}`);
      }
    }
  }

  run.taskStates[taskId] = {
    ...run.taskStates[taskId],
    status: 'passed',
    ok: true,
    sessionId: finishedJob.result?.session_id || sessionId,
    finishedAt: new Date().toISOString(),
    reportSource: finishedJob.result?.report_source || 'missing',
  };
  pushPipelineEvent(run, {
    kind: 'task_passed',
    level: 'success',
    taskId,
    text: `任务 ${taskId} 执行通过`,
  });
  await persistPipelineState(run);
}

async function abortRunningSiblings(run) {
  if (!(run.activeChildren instanceof Map)) return;
  for (const child of run.activeChildren.values()) {
    if (child?.job) {
      child.job.killRequested = true;
      if (child.job.child?.pid) {
        try { await killProcessTree(child.job.child.pid); } catch { /* ignore */ }
      }
    } else if (child?.handle?.kill) {
      try { await child.handle.kill(); } catch { /* ignore */ }
    }
  }
}

async function executePipelineTasks(run, taskIds, { rework = false } = {}) {
  const sessions = await readSessionsFile(path.join(run.reqRoot, 'runs')).catch(() => ({}));
  const maxConcurrency = Math.max(1, Number(run.maxParallelTasks) || 1);
  const plan = await loadTaskDagPlan(run.reqRoot, taskIds, { maxConcurrency });

  if (maxConcurrency > 1 || plan.waves.some((w) => w.length > 1)) {
    pushPipelineEvent(run, {
      kind: 'dag_plan',
      level: 'info',
      text: formatDagPlanSummary(plan),
    });
  }

  for (let waveIdx = 0; waveIdx < plan.waves.length; waveIdx += 1) {
    const wave = plan.waves[waveIdx];
    assertPipelineActive(run);
    if (wave.length === 1) {
      await executeSinglePipelineTask(run, wave[0], sessions, { rework });
      continue;
    }

    pushPipelineEvent(run, {
      kind: 'wave_start',
      level: 'info',
      text: `并行执行 Wave ${waveIdx + 1}/${plan.waves.length}：${wave.join(' || ')}`,
    });
    const settled = await Promise.allSettled(
      wave.map((taskId) => executeSinglePipelineTask(run, taskId, sessions, { rework })),
    );
    const rejected = settled.find((r) => r.status === 'rejected');
    if (rejected) {
      await abortRunningSiblings(run);
      throw rejected.reason;
    }
  }
}

// 自愈重启态收口：事件已由 job 的 service_restarting 桥接过来，这里只改状态并落盘。
async function markPipelineRestarting(run, text) {
  run.restarting = true;
  run.status = 'RESTARTING';
  run.phase = 'RESTARTING';
  run.lastError = null;
  run.restartReason = text;
  await persistPipelineState(run, { force: true });
}

// 用户取消时清掉本运行残留的检查点，避免下次启动把已取消的任务又拉起来。
async function removeResumeCheckpointForRun(run) {
  const filePath = resumeCheckpointPath(run.port ?? PORT, run.resumeDir);
  const parsed = JSON.parse(await fs.readFile(filePath, 'utf8').catch(() => 'null'));
  if (parsed && parsed.pipelineRunId === run.runId) await fs.rm(filePath, { force: true });
}

async function runPipeline(run) {
  try {
    if (run.mode === 'full' || run.mode === 'plan_only'
      || (run.mode === 'resume' && !(await checkPlanningArtifacts(run.reqRoot)).ok)) {
      await executePlanning(run);
      assertPipelineActive(run);
      if (run.mode === 'plan_only') {
        await finalizePipeline(run, 'PASSED', { text: '仅规划模式完成：03-plan.md 与任务书已生成' });
        return;
      }
    }

    let taskIds = await listPipelineTaskIds(run.reqRoot);
    if (run.mode === 'full' || run.mode === 'tasks_only' || run.mode === 'resume') {
      if (taskIds.length === 0) {
        throw new Error('未找到可执行任务（tasks/T*.md）');
      }
      await setPipelinePhase(run, 'EXECUTING_TASKS', '开始串行执行任务');
      await executePipelineTasks(run, taskIds, { rework: false });
      assertPipelineActive(run);
      taskIds = await listPipelineTaskIds(run.reqRoot);
      if (run.mode === 'tasks_only') {
        await generateSummarySafely(run, 'TASKS_ONLY_PASSED');
        await finalizePipeline(run, 'PASSED', { text: '仅执行子任务模式完成：所有任务已通过' });
        return;
      }
    }

    for (;;) {
      assertPipelineActive(run);
      await setPipelinePhase(
        run,
        'VERIFYING',
        run.reworkRound > 0 ? `第 ${run.reworkRound} 轮返工后复验` : '开始独立验收',
      );
      const verdictResult = await executeVerification(run, taskIds);
      assertPipelineActive(run);
      const verdict = typeof verdictResult === 'string' ? verdictResult : verdictResult.verdict;

      if (verdict === 'PASSED') {
        await generateSummarySafely(run, 'PASSED');
        await finalizePipeline(run, 'PASSED', { text: '独立验收通过，流水线放行' });
        return;
      }
      if (verdict === 'BLOCKED') {
        await finalizePipeline(run, 'BLOCKED', { text: '独立验收熔断：BLOCKED' });
        return;
      }
      if (!['full', 'resume'].includes(run.mode) || run.reworkRound >= run.maxReworkRounds) {
        await finalizePipeline(run, 'FAILED', {
          text: run.maxReworkRounds > 0
            ? `独立验收失败，返工轮次已用尽（${run.reworkRound}/${run.maxReworkRounds}）`
            : '独立验收失败，未启用自动返工',
          error: 'VERIFYING: FAILED',
        });
        return;
      }

      run.reworkRound += 1;
      await setPipelinePhase(
        run,
        'REWORK_LOOP',
        `独立验收失败，开始第 ${run.reworkRound}/${run.maxReworkRounds} 轮返工`,
      );
      const targets = Array.isArray(verdictResult?.failedTaskIds) && verdictResult.failedTaskIds.length > 0
        ? verdictResult.failedTaskIds
        : extractReworkTaskIds(run.lastVerifyText || '', taskIds);
      pushPipelineEvent(run, {
        kind: 'rework_targets',
        level: 'warn',
        text: `返工目标：${targets.join('、')}`,
      });
      await executePipelineTasks(run, targets, { rework: true });
      assertPipelineActive(run);
      taskIds = await listPipelineTaskIds(run.reqRoot);
    }
  } catch (err) {
    // 自愈重启态优先级最高：即便随后收到取消信号，也必须保留 RESTARTING 供新进程续跑。
    if (err?.pipelineRestarting || run.restarting === true) {
      await markPipelineRestarting(run, run.restartReason || err?.message || '自愈修复完成，等待服务重启后断点续跑');
      return;
    }
    if (run.cancelRequested || err?.pipelineCancelled) {
      await removeResumeCheckpointForRun(run);
      await finalizePipeline(run, 'CANCELLED', { text: '流水线已被用户中止' });
      return;
    }
    const message = err?.message || String(err);
    run.lastError = message;
    pushPipelineEvent(run, {
      kind: 'error',
      level: 'error',
      text: `流水线异常终止：${message}`,
    });
    await finalizePipeline(run, 'FAILED', { text: `流水线失败：${message}`, error: message });
  }
}

function createPipelineRun({ workDir, reqDir, reqRoot, mode, options, maxReworkRounds, runId }) {
  const startedAt = new Date().toISOString();
  return {
    runId,
    workDir,
    reqDir,
    reqRoot,
    mode,
    status: 'running',
    phase: 'PREFLIGHT',
    currentTaskId: null,
    reworkRound: 0,
    maxReworkRounds,
    verifyingCount: 0,
    startedAt,
    finishedAt: null,
    lastActivityAt: startedAt,
    lastError: null,
    lastVerifyText: '',
    events: [],
    nextSeq: 1,
    eventWriteChain: Promise.resolve(),
    eventsJsonlTruncated: false,
    clients: new Set(),
    heartbeat: null,
    activeChild: null,
    activeChildren: new Map(),
    maxParallelTasks: Math.max(1, Number(options.maxParallelTasks) || 1),
    cancelRequested: false,
    finalized: false,
    persistChain: Promise.resolve(),
    taskStates: {},
    agyMode: options.agyMode,
    agyModel: options.agyModel,
    agyEffort: options.agyEffort,
    agyTimeoutMinutes: options.agyTimeoutMinutes,
    agyMaxRetries: options.agyMaxRetries,
    idleTimeoutSeconds: options.idleTimeoutSeconds,
    hardTimeoutSeconds: options.hardTimeoutSeconds,
    autoWrapUp: options.autoWrapUp,
    autoSelfHeal: options.autoSelfHeal !== false,
    dshMaxResumeRetries: options.dshMaxResumeRetries,
    provider: options.provider,
    model: options.model,
    dshEffort: options.dshEffort,
    dshExplicit: options.dshExplicit,
    permissionMode: options.permissionMode,
    approvalPolicy: options.approvalPolicy,
    // 自愈重启上下文：由 handleApi 从 createAppServer 选项透传，B2 重启时使用。
    port: options.port,
    resumeDir: options.resumeDir,
    restartService: options.restartService,
  };
}



export {
  runAgyStage,
  checkPlanningArtifacts,
  checkVerificationArtifact,
  agyRetryDelayMs,
  sleepMs,
  executePlanning,
  executeVerification,
  executePipelineTasks,
  markPipelineRestarting,
  removeResumeCheckpointForRun,
  runPipeline,
  createPipelineRun,
};
