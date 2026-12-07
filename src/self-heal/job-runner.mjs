import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DSH_RESUME_MIN_REMAINING_SECONDS,
  DSH_RESUME_MIN_SHORT_BUDGET_SECONDS,
  DSH_TIMEOUT_MARGIN_SECONDS,
  DSH_WRAPUP_TIMEOUT_SECONDS,
  MAX_CONSECUTIVE_REPAIRS,
  PORT,
  RESUME_CHECKPOINT_TTL_MS,
  RESUME_CHECKPOINT_VERSION,
} from '../config/constants.mjs';
import { validateDshOptions } from '../config/req-config.mjs';
import { createHttpError } from '../infra/http.mjs';
import { resolveInside } from '../infra/fs-safe.mjs';
import {
  buildResumeRetryFeedback,
  buildWrapUpFeedback,
  normalizeDshTimeouts,
  parseDshBoolean,
  parseDshResumeRetriesParam,
  resolveRunDshScript,
  runDshProcess,
} from '../providers/dsh.mjs';
import { defaultRuntime } from '../orchestrator/runtime.mjs';
import {
  buildFallbackReport,
  buildSelfHealTimeoutFeedback,
  diagnoseTaskFailure,
  getTaskSelfHealState,
  readNonEmptyText,
  readSessionsFile,
  resetTaskSelfHealState,
  updateRepairHistoryEntry,
  updateTaskSelfHealState,
  writeSessionsFileAtomic,
} from './diagnose.mjs';
import {
  executeSelfHealRepair,
  triggerDetachedServiceRestart,
  writeResumeCheckpointAtomic,
} from './repair.mjs';

const { activeJobs, restartingPorts } = defaultRuntime;

function startDshJob({ workDir, reqDir, taskId, sessionId, feedback, provider, model, dshEffort, permissionMode, approvalPolicy, timeoutSeconds, idleTimeoutSeconds, hardTimeoutSeconds, autoWrapUp, dshMaxResumeRetries, autoSelfHeal, resetSelfHealOnNewSession = false, isCancelled: isCancelledFn, onEvent, triggerSource = 'manual_job', port = PORT, resumeDir, restartService, pipelineRun = null }) {
  const dshOptions = validateDshOptions({ provider, model, dshEffort });
  const normalizedProvider = dshOptions.provider;
  const normalizedModel = dshOptions.model;
  const normalizedDshEffort = dshOptions.dshEffort;
  const timeouts = normalizeDshTimeouts({ idleTimeoutSeconds, hardTimeoutSeconds, timeoutSeconds });
  const idleMs = timeouts.idleTimeoutSeconds * 1000;
  const hardMs = timeouts.hardTimeoutSeconds * 1000;
  const autoWrapUpEnabled = parseDshBoolean(autoWrapUp, true);
  const autoSelfHealEnabled = parseDshBoolean(autoSelfHeal, true, 'autoSelfHeal');
  const resumeRetriesExplicit = dshMaxResumeRetries !== undefined && dshMaxResumeRetries !== null && dshMaxResumeRetries !== '';
  const maxResumeRetries = parseDshResumeRetriesParam(dshMaxResumeRetries);

  const resolvedWorkDir = path.resolve(workDir);
  const reqRoot = resolveInside(path.join(resolvedWorkDir, '.workflow', 'reqs'), reqDir);
  const taskRel = `.workflow/reqs/${reqDir}/tasks/${taskId}.md`;
  const taskFull = resolveInside(reqRoot, path.join('tasks', `${taskId}.md`));
  if (!fsSync.existsSync(taskFull)) {
    throw createHttpError(400, `任务书不存在: ${taskRel}`);
  }

  const runsDir = path.join(reqRoot, 'runs');
  fsSync.mkdirSync(runsDir, { recursive: true });
  const reportName = `${taskId}-report.md`;
  const reportFull = path.join(runsDir, reportName);
  const reportRel = `.workflow/reqs/${reqDir}/runs/${reportName}`;

  const baseArgs = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', resolveRunDshScript(),
    '-WorkDir', resolvedWorkDir,
    '-ReqDir', reqDir,
    '-TaskId', taskId,
    '-TaskFile', taskRel,
    '-PermissionMode', permissionMode || 'danger-full-access',
    '-ApprovalPolicy', approvalPolicy || 'never',
  ];

  const buildArgs = ({ feedbackRel = '', resumeSessionId = '', hardSeconds }) => {
    const args = [...baseArgs, '-TimeoutSeconds', String(hardSeconds + DSH_TIMEOUT_MARGIN_SECONDS)];
    if (resumeSessionId) args.push('-SessionId', resumeSessionId);
    if (feedbackRel) args.push('-FeedbackFile', feedbackRel);
    if (normalizedProvider && normalizedProvider !== 'default') args.push('-Provider', normalizedProvider);
    if (normalizedModel) args.push('-Model', normalizedModel);
    if (normalizedDshEffort) args.push('-ReasoningEffort', normalizedDshEffort);
    return args;
  };

  let feedbackFileRel = '';
  if (feedback && feedback.trim()) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const fbName = `${taskId}-feedback-${stamp}.md`;
    const fbFull = path.join(runsDir, fbName);
    fsSync.writeFileSync(fbFull, feedback, 'utf8');
    feedbackFileRel = `.workflow/reqs/${reqDir}/runs/${fbName}`;
  }

  const jobId = `job-${crypto.randomBytes(4).toString('hex')}`;
  const job = {
    jobId,
    workDir: resolvedWorkDir,
    reqDir,
    taskId,
    provider: normalizedProvider || 'compc',
    model: normalizedModel,
    dshEffort: normalizedDshEffort,
    status: 'running',
    phase: 'initial',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    result: null,
    events: [],
    clients: new Set(),
    child: null,
    watchedLogFile: null,
    watchedOffset: 0,
    logFiles: [],
    lastActivityAt: Date.now(),
    timeoutKind: 'none',
    killRequested: false,
    wrapupAttempted: false,
    wrapupSucceeded: false,
    reportSource: 'missing',
    sessionId: (sessionId || '').trim(),
    resumeRetries: 0,
    processAttempts: 0,
    repairRounds: 0,
    selfHealBlockedReason: '',
    triggerSource,
    port,
    resumeDir,
    restartService,
    pipelineRun,
    // 自愈重启请求已落盘：后续收尾逻辑不得再覆盖报告或改写终态。
    restartPending: false,
    restartCheckpoint: '',
    initialResult: null,
    wrapupResult: null,
    donePromise: null,
  };

  const pushEvent = (ev) => {
    const item = { ts: new Date().toISOString(), ...ev, source: 'dsh' };
    job.events.push(item);
    if (job.events.length > 500) job.events.shift();
    const payload = `data: ${JSON.stringify(item)}\n\n`;
    for (const res of job.clients) {
      try { res.write(payload); } catch { /* client gone */ }
    }
    if (typeof onEvent === 'function') {
      try { onEvent(item); } catch { /* pipeline bridge must not break dsh */ }
    }
  };

  pushEvent({
    level: 'info',
    kind: 'start',
    text: `已启动 ${taskId} (通道: ${normalizedProvider || 'default(compc)'}, 权限: ${permissionMode || 'danger-full-access'}${job.sessionId ? ', 续接会话' : ''})`,
  });

  job.donePromise = (async () => {
    const isCancelled = () => job.killRequested || (typeof isCancelledFn === 'function' && isCancelledFn() === true);

    const persistSelfHeal = async (mutate) => {
      const sessions = await readSessionsFile(runsDir);
      mutate(sessions);
      await writeSessionsFileAtomic(runsDir, sessions);
    };

    // 单轮底层执行：初跑 → 空闲同会话续接 → 自动收尾 → 兜底报告。
    // 自愈续跑会重新进入本函数，从而重新拿到完整的原始 idle/hard 预算。
    const executeSingleDshRun = async ({ initialFeedbackRel, initialSessionId }) => {
      const deadlineMs = Date.now() + hardMs;
      job.timeoutKind = 'none';
      job.wrapupAttempted = false;
      job.wrapupSucceeded = false;
      job.reportSource = 'missing';
      job.resumeRetries = 0;

      const runAttempt = ({ feedbackRel, resumeSessionId, attemptIdleMs, attemptHardMs }) => runDshProcess(job, {
        args: buildArgs({ feedbackRel, resumeSessionId, hardSeconds: Math.round(attemptHardMs / 1000) }),
        phase: 'initial',
        idleMs: attemptIdleMs,
        hardMs: attemptHardMs,
        runsDir,
        emit: pushEvent,
        dshEffort: normalizedDshEffort,
      });

      job.initialResult = await runAttempt({
        feedbackRel: initialFeedbackRel,
        resumeSessionId: initialSessionId,
        attemptIdleMs: idleMs,
        attemptHardMs: hardMs,
      });
      job.timeoutKind = job.initialResult.timeoutKind;
      let lastAttempt = job.initialResult;

    // 空闲超时只说明这一轮没动静，不代表任务失败：同一会话续接，预算用完再走收尾。
    while (job.resumeRetries < maxResumeRetries) {
      if (job.killRequested || job.timeoutKind !== 'idle') break;
      const resumeId = job.sessionId
        || lastAttempt?.parsed?.session_id
        || (await readSessionsFile(runsDir))[taskId]?.session_id
        || '';
      if (!resumeId) break;
      if (await readNonEmptyText(reportFull)) break;
      const remainingHardSeconds = Math.floor((deadlineMs - Date.now()) / 1000);
      const shortBudgetResume = resumeRetriesExplicit
        && timeouts.hardTimeoutSeconds < DSH_RESUME_MIN_REMAINING_SECONDS
        && remainingHardSeconds >= DSH_RESUME_MIN_SHORT_BUDGET_SECONDS;
      if (remainingHardSeconds < DSH_RESUME_MIN_REMAINING_SECONDS && !shortBudgetResume) break;
      job.resumeRetries += 1;
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const resumeName = `${taskId}-resume-${job.resumeRetries}-${stamp}.md`;
      fsSync.writeFileSync(
        path.join(runsDir, resumeName),
        buildResumeRetryFeedback(reqDir, taskId, job.resumeRetries),
        'utf8'
      );
      pushEvent({
        level: 'warn',
        kind: 'resume_retry',
        text: `任务 ${taskId} 空闲超时且未生成报告，第 ${job.resumeRetries}/${maxResumeRetries} 次续接（会话 ${resumeId}，剩余预算 ${remainingHardSeconds}s）`,
      });
      lastAttempt = await runAttempt({
        feedbackRel: `.workflow/reqs/${reqDir}/runs/${resumeName}`,
        resumeSessionId: resumeId,
        attemptIdleMs: Math.min(idleMs, remainingHardSeconds * 1000),
        attemptHardMs: remainingHardSeconds * 1000,
      });
      job.timeoutKind = lastAttempt.timeoutKind;
    }

    let hasReport = Boolean(await readNonEmptyText(reportFull));
    const shouldWrapUp = !hasReport
      && job.timeoutKind !== 'none'
      && autoWrapUpEnabled
      && !job.killRequested;

    if (shouldWrapUp) {
      const resumeId = job.sessionId
        || lastAttempt?.parsed?.session_id
        || (await readSessionsFile(runsDir))[taskId]?.session_id
        || '';
      if (resumeId) {
        job.wrapupAttempted = true;
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const wrapName = `${taskId}-wrapup-${stamp}.md`;
        const wrapFull = path.join(runsDir, wrapName);
        const wrapRel = `.workflow/reqs/${reqDir}/runs/${wrapName}`;
        fsSync.writeFileSync(wrapFull, buildWrapUpFeedback(reqDir, taskId, job.timeoutKind), 'utf8');
        pushEvent({
          level: 'warn',
          kind: 'wrapup',
          text: `初跑未生成报告，开始自动收尾（会话 ${resumeId}）`,
        });
        job.wrapupResult = await runDshProcess(job, {
          args: buildArgs({
            feedbackRel: wrapRel,
            resumeSessionId: resumeId,
            hardSeconds: DSH_WRAPUP_TIMEOUT_SECONDS,
          }),
          phase: 'wrapup',
          idleMs: 0,
          hardMs: DSH_WRAPUP_TIMEOUT_SECONDS * 1000,
          runsDir,
          emit: pushEvent,
          dshEffort: normalizedDshEffort,
        });
        hasReport = Boolean(await readNonEmptyText(reportFull));
        job.wrapupSucceeded = hasReport && job.wrapupResult.exitCode === 0 && !job.killRequested;
      }
    }

    const lastResult = job.wrapupAttempted ? job.wrapupResult : lastAttempt;
    const lastParsed = lastResult?.parsed || null;
    let reportText = await readNonEmptyText(reportFull);

    // 自愈开启且未中止时，中间轮次不写兜底报告：终态失败统一补写，避免污染后续轮次的报告判定。
    if (!reportText && !job.killRequested && (!autoSelfHealEnabled || isCancelled())) {
      const fallbackText = await buildFallbackReport({
        workDir: resolvedWorkDir,
        reqDir,
        taskId,
        timeoutKind: job.timeoutKind,
        exitCode: lastResult?.exitCode ?? 1,
        finalReason: lastParsed?.final_reason || '',
        logFile: job.watchedLogFile,
      });
      try {
        await fs.writeFile(reportFull, fallbackText, 'utf8');
        reportText = fallbackText;
        job.reportSource = 'fallback';
      } catch (err) {
        pushEvent({ level: 'error', kind: 'report_error', text: `兜底报告写入失败: ${err.message}` });
      }
    } else if (reportText) {
      job.reportSource = job.wrapupSucceeded ? 'wrapup' : 'agent';
    }

    const exitCode = lastResult?.exitCode ?? 1;
    const phaseOk = lastParsed ? lastParsed.ok === true : exitCode === 0;
    // 收尾成功即视为恢复；纯超时兜底不算成功，避免失败任务被计入通过数。
    const ok = !job.killRequested && (job.wrapupSucceeded || (job.timeoutKind === 'none' && phaseOk));
    const timedOut = job.timeoutKind !== 'none' && !job.wrapupSucceeded;
    return { lastResult, lastParsed, exitCode, ok, timedOut };
    };

    // 失败自愈编排：只读诊断 → 超时类断点续跑（分支 A）；非超时类记录后显式失败（分支 B，T03 接入）。
    // 连续修复上限 2 次，第 3 次失败直接熔断，不再诊断/续跑/重启。
    const runSelfHealLoop = async (failedRound) => {
      let current = failedRound;
      while (!current.ok && autoSelfHealEnabled && !isCancelled()) {
        const state = getTaskSelfHealState(await readSessionsFile(runsDir), taskId);
        if (state.consecutive_repair_count >= MAX_CONSECUTIVE_REPAIRS) {
          job.selfHealBlockedReason = `连续修复 ${state.consecutive_repair_count} 次仍未通过，已触发熔断（上限 ${MAX_CONSECUTIVE_REPAIRS} 次）`;
          await persistSelfHeal((sessions) => updateTaskSelfHealState(sessions, taskId, { repair_exhausted: true }));
          pushEvent({
            level: 'error',
            kind: 'self_heal_exhausted',
            text: `任务 ${taskId} 连续修复 ${state.consecutive_repair_count} 次仍未通过，触发熔断，停止自愈`,
          });
          return current;
        }
        const repairRound = state.consecutive_repair_count + 1;
        job.repairRounds = repairRound;
        const startedAt = new Date().toISOString();
        // 先自增并原子落盘，再进行诊断：进程中途崩溃也不会丢失计数。
        await persistSelfHeal((sessions) => {
          updateTaskSelfHealState(sessions, taskId, {
            consecutive_repair_count: repairRound,
            repair_exhausted: false,
            repair_history: [
              ...getTaskSelfHealState(sessions, taskId).repair_history,
              { round: repairRound, category: '', action: 'diagnose', summary: '', startedAt, finishedAt: null, ok: false },
            ],
          });
        });
        pushEvent({
          level: 'warn',
          kind: 'self_heal_start',
          text: `任务 ${taskId} 第 ${repairRound}/${MAX_CONSECUTIVE_REPAIRS} 轮自愈开始，执行只读诊断`,
        });

        const failedResult = {
          timed_out: current.timedOut,
          timeout_kind: job.timeoutKind,
          exit_code: current.exitCode,
          final_reason: current.lastParsed?.final_reason || '',
          stream_error: current.lastParsed?.stream_error || '',
          session_id: job.sessionId,
          log_file: job.watchedLogFile || '',
        };
        const diagnosed = await diagnoseTaskFailure({
          workDir: resolvedWorkDir,
          reqDir,
          runsDir,
          taskId,
          round: repairRound,
          failedResult,
          provider: normalizedProvider,
          model: normalizedModel,
          dshEffort: normalizedDshEffort,
        });
        await persistSelfHeal((sessions) => {
          updateTaskSelfHealState(sessions, taskId, { last_failure_category: diagnosed.diagnosis.category });
        });
        pushEvent({
          level: 'warn',
          kind: 'self_heal_diagnose',
          text: `任务 ${taskId} 第 ${repairRound} 轮诊断完成：${diagnosed.diagnosis.category}`
            + `${diagnosed.diagnosis.is_timeout ? '（超时类）' : '（非超时类）'} — ${diagnosed.diagnosis.summary}`,
        });
        if (isCancelled()) return current;

        if (!diagnosed.diagnosis.is_timeout) {
          const repair = await executeSelfHealRepair({
            workDir: resolvedWorkDir,
            reqDir,
            runsDir,
            taskId,
            round: repairRound,
            diagnosis: diagnosed.diagnosis,
            failedResult,
            provider: normalizedProvider,
            model: normalizedModel,
            dshEffort: normalizedDshEffort,
            permissionMode,
            approvalPolicy,
            hardTimeoutSeconds: timeouts.hardTimeoutSeconds,
            isCancelled,
            emit: pushEvent,
          });
          await persistSelfHeal((sessions) => {
            updateRepairHistoryEntry(sessions, taskId, repairRound, {
              category: repair.category,
              action: 'non_timeout_repair',
              summary: repair.summary,
              finishedAt: new Date().toISOString(),
              ok: repair.ok,
            });
          });

          // 取消优先于一切：既不写检查点，也不触发重启。
          if (repair.cancelled || isCancelled()) return current;

          if (!repair.ok) {
            job.selfHealBlockedReason = repair.reason;
            pushEvent({ level: 'error', kind: 'self_heal_repair_failed', text: `任务 ${taskId} ${repair.reason}` });
            // 还有剩余轮次则进入下一轮诊断；用尽后立即熔断收口，不再回到循环头部。
            if (repairRound < MAX_CONSECUTIVE_REPAIRS) continue;
            job.selfHealBlockedReason = `连续修复 ${repairRound} 次仍未通过，已触发熔断（上限 ${MAX_CONSECUTIVE_REPAIRS} 次）`;
            await persistSelfHeal((sessions) => updateTaskSelfHealState(sessions, taskId, { repair_exhausted: true }));
            pushEvent({
              level: 'error',
              kind: 'self_heal_exhausted',
              text: `任务 ${taskId} 连续修复 ${repairRound} 次仍未通过，触发熔断，停止自愈`,
            });
            return current;
          }

          // 修复成功：原子落盘检查点 → 触发脱离式重启，本进程不再继续执行剩余任务。
          const written = await writeResumeCheckpointAtomic(job.port, {
            triggerSource: job.triggerSource,
            workDir: resolvedWorkDir,
            reqDir,
            taskId,
            pipelineRunId: pipelineRun?.runId || '',
            pipelineMode: pipelineRun?.mode || '',
            sessionId: job.sessionId || '',
            repairRound,
            provider: normalizedProvider,
            model: normalizedModel,
            dshEffort: normalizedDshEffort,
            permissionMode: permissionMode || '',
            approvalPolicy: approvalPolicy || '',
            idleTimeoutSeconds: timeouts.idleTimeoutSeconds,
            hardTimeoutSeconds: timeouts.hardTimeoutSeconds,
            autoWrapUp: autoWrapUpEnabled,
            dshMaxResumeRetries: maxResumeRetries,
            autoSelfHeal: autoSelfHealEnabled,
            agyMode: pipelineRun?.agyMode,
            agyModel: pipelineRun?.agyModel,
            agyEffort: pipelineRun?.agyEffort,
            agyTimeoutMinutes: pipelineRun?.agyTimeoutMinutes,
            agyMaxRetries: pipelineRun?.agyMaxRetries,
            maxReworkRounds: pipelineRun ? pipelineRun.maxReworkRounds : 0,
            dshExplicit: pipelineRun?.dshExplicit,
          }, job.resumeDir);

          job.restartPending = true;
          job.restartCheckpoint = written.filePath;
          job.selfHealBlockedReason = '';
          restartingPorts.add(job.port);
          if (job.pipelineRun) {
            job.pipelineRun.restarting = true;
            job.pipelineRun.restartReason = `任务 ${taskId} 第 ${repairRound} 轮修复完成，等待服务重启后断点续跑`;
          }
          pushEvent({
            level: 'warn',
            kind: 'service_restarting',
            text: `任务 ${taskId} 第 ${repairRound} 轮修复完成，已写入恢复检查点 ${path.basename(written.filePath)}，请求脱离式重启服务（端口 ${job.port}）`,
          });
          try {
            await (typeof job.restartService === 'function'
              ? job.restartService(job.port)
              : triggerDetachedServiceRestart(job.port));
          } catch (err) {
            pushEvent({
              level: 'error',
              kind: 'self_heal_restart_failed',
              text: `服务重启触发失败（检查点已保留，可手工重启续跑）：${err?.message || err}`,
            });
          }
          return current;
        }

        const feedback = buildSelfHealTimeoutFeedback(reqDir, taskId, repairRound, diagnosed.diagnosis);
        fsSync.writeFileSync(path.join(runsDir, feedback.name), feedback.content, 'utf8');
        await persistSelfHeal((sessions) => {
          updateRepairHistoryEntry(sessions, taskId, repairRound, {
            category: 'timeout',
            action: 'timeout_resume',
            summary: diagnosed.diagnosis.summary,
          });
        });
        pushEvent({
          level: 'warn',
          kind: 'self_heal_timeout_resume',
          text: `任务 ${taskId} 判定为超时类失败，第 ${repairRound} 轮携带原会话续跑`
            + `（session: ${job.sessionId || '-'}, idle: ${timeouts.idleTimeoutSeconds}s, hard: ${timeouts.hardTimeoutSeconds}s）`,
        });
        current = await executeSingleDshRun({
          initialFeedbackRel: feedback.rel,
          initialSessionId: job.sessionId || failedResult.session_id,
        });
        const resumedOk = current.ok === true;
        await persistSelfHeal((sessions) => {
          updateRepairHistoryEntry(sessions, taskId, repairRound, {
            finishedAt: new Date().toISOString(),
            ok: resumedOk,
          });
        });
        if (resumedOk) await persistSelfHeal((sessions) => resetTaskSelfHealState(sessions, taskId));
      }
      return current;
    };

    if (resetSelfHealOnNewSession) {
      await persistSelfHeal((sessions) => resetTaskSelfHealState(sessions, taskId));
    }

    const round = await runSelfHealLoop(
      await executeSingleDshRun({ initialFeedbackRel: feedbackFileRel, initialSessionId: job.sessionId })
    );
    const { lastResult, lastParsed, exitCode, ok, timedOut } = round;

    // 终态缺报告才补兜底：中间轮次与自愈重启态保持报告缺省，避免污染自愈判定。
    if (!job.killRequested && !job.restartPending && !(await readNonEmptyText(reportFull))) {
      const fallbackText = await buildFallbackReport({
        workDir: resolvedWorkDir,
        reqDir,
        taskId,
        timeoutKind: job.timeoutKind,
        exitCode,
        finalReason: lastParsed?.final_reason || '',
        logFile: job.watchedLogFile,
      });
      try {
        await fs.writeFile(reportFull, fallbackText, 'utf8');
        job.reportSource = 'fallback';
      } catch (err) {
        pushEvent({ level: 'error', kind: 'report_error', text: `兜底报告写入失败: ${err.message}` });
      }
    }

    const sessions = await readSessionsFile(runsDir);
    const existing = sessions[taskId] && typeof sessions[taskId] === 'object' ? sessions[taskId] : {};
    const usage = lastParsed?.usage || existing.last_usage || null;
    sessions[taskId] = {
      ...existing,
      session_id: job.sessionId || lastParsed?.session_id || existing.session_id || '',
      attempts: Math.max(Number(existing.attempts) || 0, job.processAttempts || 1),
      resume_retries: job.resumeRetries,
      ok,
      last_exit_code: exitCode,
      timed_out: timedOut,
      final_reason: lastParsed?.final_reason || existing.final_reason || (job.timeoutKind !== 'none' ? `timeout:${job.timeoutKind}` : ''),
      provider: lastParsed?.provider || existing.provider || 'default(compc)',
      model: lastParsed?.model || existing.model || 'default(DeepSeek-V4.1-Flash)',
      last_usage: usage,
      cumulative_total_tokens: Number(existing.cumulative_total_tokens) || Number(usage?.total_tokens) || 0,
      changed_files: Array.isArray(lastParsed?.changed_files)
        ? lastParsed.changed_files
        : (Array.isArray(existing.changed_files) ? existing.changed_files : []),
      out_of_scope_files: Array.isArray(lastParsed?.out_of_scope_files)
        ? lastParsed.out_of_scope_files
        : (Array.isArray(existing.out_of_scope_files) ? existing.out_of_scope_files : []),
      last_log_file: lastParsed?.log_file || job.watchedLogFile || existing.last_log_file || '',
      timeout_kind: job.timeoutKind,
      wrapup_attempted: job.wrapupAttempted,
      wrapup_succeeded: job.wrapupSucceeded,
      report_source: job.reportSource,
      report_file: reportRel,
      updated_at: new Date().toISOString(),
    };
    if (ok) resetTaskSelfHealState(sessions, taskId);
    else updateTaskSelfHealState(sessions, taskId, {});
    const selfHealState = getTaskSelfHealState(sessions, taskId);
    try {
      await writeSessionsFileAtomic(runsDir, sessions);
    } catch (err) {
      pushEvent({ level: 'error', kind: 'sessions_error', text: `sessions.json 写入失败: ${err.message}` });
    }

    job.result = {
      ...(lastParsed || {
        ok: false,
        exit_code: exitCode,
        error: (lastResult?.stderr || '').trim() || (lastResult?.stdout || '').trim() || `Process exited with code ${exitCode}`,
      }),
      ok,
      exit_code: exitCode,
      timed_out: timedOut,
      timeout_kind: job.timeoutKind,
      wrapup_attempted: job.wrapupAttempted,
      wrapup_succeeded: job.wrapupSucceeded,
      resume_retries: job.resumeRetries,
      report_source: job.reportSource,
      report_file: reportRel,
      session_id: sessions[taskId].session_id,
      log_file: sessions[taskId].last_log_file,
      repair_rounds: job.repairRounds || selfHealState.consecutive_repair_count,
      repair_exhausted: selfHealState.repair_exhausted,
      last_failure_category: selfHealState.last_failure_category,
      self_heal_blocked_reason: job.selfHealBlockedReason,
      restart_pending: job.restartPending,
      restart_checkpoint: job.restartCheckpoint || '',
    };
    job.finishedAt = new Date().toISOString();
    job.status = job.killRequested ? 'killed' : (job.restartPending ? 'restarting' : (ok ? 'succeeded' : 'failed'));
    job.result.status = job.status;
    pushEvent({
      level: job.restartPending ? 'warn' : (ok ? 'success' : 'error'),
      kind: 'done',
      text: job.restartPending
        ? `任务 ${taskId} 自愈修复完成，服务重启后将从检查点自动断点续跑`
        : ok
          ? `任务 ${taskId} 执行成功 (session: ${job.result.session_id || '-'}${job.reportSource === 'wrapup' ? ', 自动收尾完成' : ''})`
          : `任务 ${taskId} 失败: ${job.result.stream_error || job.result.error || job.result.final_reason || 'exit ' + exitCode}`
            + `${job.selfHealBlockedReason ? `（${job.selfHealBlockedReason}）` : ''}`,
      result: job.result,
    });
    for (const res of job.clients) {
      try { res.end(); } catch { /* ignore */ }
    }
    job.clients.clear();
    return job;
  })().catch((err) => {
    // donePromise 永不 reject，T03 可直接 await。
    job.finishedAt = new Date().toISOString();
    job.status = 'failed';
    job.result = { ok: false, exit_code: job.exitCode ?? 1, error: err?.message || String(err), source: 'dsh' };
    pushEvent({ level: 'error', kind: 'done', text: `任务 ${taskId} 异常结束: ${job.result.error}`, result: job.result });
    for (const res of job.clients) {
      try { res.end(); } catch { /* ignore */ }
    }
    job.clients.clear();
    return job;
  });

  activeJobs.set(jobId, job);
  return job;
}



export { startDshJob };
