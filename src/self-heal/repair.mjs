import fs from 'node:fs/promises';
import { resolvePowerShellExecutable } from '../infra/process.mjs';
import { readNonEmptyText } from './diagnose.mjs';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DSH_HARD_TIMEOUT_DEFAULT,
  DSH_TIMEOUT_MARGIN_SECONDS,
  MAX_CONSECUTIVE_REPAIRS,
  RESUME_CHECKPOINT_TTL_MS,
  RESUME_CHECKPOINT_VERSION,
  ROOT_DIR,
  SELF_HEAL_REPAIR_CANCEL_POLL_MS,
  SELF_HEAL_REPAIR_MIN_TIMEOUT_SECONDS,
  TOGGLE_SCRIPT_PATH,
} from '../config/constants.mjs';
import { resolveInside, writeFileAtomic, writeJsonAtomic } from '../infra/fs-safe.mjs';
import { killProcessTree, parseLastJsonLine, runProcess } from '../infra/process.mjs';
import { buildDshEnv, resolveRunDshScript } from '../providers/dsh.mjs';
import { collectSelfHealDiagnosisContext, readTextTailLines } from './diagnose.mjs';
import { captureWorkspaceSnapshot } from './snapshot.mjs';

function resolveResumeDir(dir) {
  const raw = typeof dir === 'string' && dir.trim() ? dir.trim() : (process.env.PANEL_RESUME_DIR || '').trim();
  return raw ? path.resolve(raw) : ROOT_DIR;
}

function resumeCheckpointPath(port, dir) {
  return path.join(resolveResumeDir(dir), `.panel-resume-${port}.json`);
}

function resumeClaimingPath(port, dir) {
  return path.join(resolveResumeDir(dir), `.panel-resume-${port}.claiming.json`);
}

// confirm 闸门下的“待人工确认”副本：检查点本体保留，只有 pending 文件用于状态展示与认领。
function resumePendingPath(port, dir) {
  return path.join(resolveResumeDir(dir), `.panel-resume-${port}.pending.json`);
}

// createdAt/expiresAt 只在这一处生成，TTL 语义不会散落到调用方。
async function writeResumeCheckpointAtomic(port, payload, dir) {
  const createdAt = Date.now();
  const checkpoint = {
    version: RESUME_CHECKPOINT_VERSION,
    ...payload,
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(createdAt + RESUME_CHECKPOINT_TTL_MS).toISOString(),
  };
  const filePath = resumeCheckpointPath(port, dir);
  await writeJsonAtomic(filePath, checkpoint);
  return { filePath, checkpoint };
}

// B1：修复提示词走 -TaskFile（run-dsh.ps1 在无 -SessionId 时会忽略 -FeedbackFile）。
function buildSelfHealRepairPrompt({ reqDir, taskId, round, diagnosis, failedResult, context }) {
  const repairTaskId = `${taskId}-repair-${round}`;
  return [
    `# 子任务失败修复（${taskId}，第 ${round} 轮）`,
    '',
    '你正在执行一次**受限修复**：只修导致失败的根因，禁止顺手重构或扩大改动范围。',
    '',
    '## 失败信息',
    `- 任务：${taskId}`,
    `- 失败分类：${diagnosis.category}`,
    `- 退出码：${failedResult.exit_code}`,
    `- 超时类型：${failedResult.timeout_kind || 'none'}`,
    `- 结束原因：${failedResult.final_reason || '-'}`,
    `- 流错误：${failedResult.stream_error || '-'}`,
    '',
    '## 诊断结论',
    `- 根因摘要：${diagnosis.summary}`,
    `- 修复建议：${diagnosis.repair_plan || '（诊断未给出具体步骤，请按下方日志自行定位）'}`,
    '',
    '## 失败日志尾部（.jsonl 最近若干行）',
    '```',
    ...(context.jsonlTail.length ? context.jsonlTail : ['（无日志）']),
    '```',
    '',
    '## 失败日志尾部（.err.log 最近若干行）',
    '```',
    ...(context.errTail.length ? context.errTail : ['（无日志）']),
    '```',
    '',
    '## 工作区变更（git status --short）',
    '```',
    context.gitStatus || '（无变更）',
    '```',
    '',
    '## 强制安全边界（违反即视为本轮修复失败）',
    '1. 禁止 `git commit`、`git push`、`git reset --hard` 等改写历史的操作。',
    '2. 禁止安装全局依赖，禁止引入新的第三方依赖。',
    '3. 只允许修改该需求任务书允许范围内的文件，禁止越界改动。',
    '4. 禁止重启服务、禁止结束其他进程（重启由面板负责）。',
    '5. 改完必须做基本自检（如 `node --check`），并把命令与结果写进报告。',
    '',
    '## 输出要求',
    `把本轮修复结论写入 \`.workflow/reqs/${reqDir}/runs/${repairTaskId}-report.md\`，必须包含：根因、改动文件清单、自测命令与结果。`,
  ].join('\n');
}

// 修复轮次使用独立 TaskId（<taskId>-repair-<round>）隔离报告与 sessions 键，
// 从而不覆盖原任务记录；取消（killRequested/cancelRequested）时立即杀进程树并返回失败。
async function executeSelfHealRepair({
  workDir, reqDir, runsDir, taskId, round, diagnosis, failedResult,
  provider, model, dshEffort, permissionMode, approvalPolicy, hardTimeoutSeconds, isCancelled, emit,
}) {
  const repairTaskId = `${taskId}-repair-${round}`;
  const promptName = `${taskId}-repair-${round}.md`;
  const promptRel = `.workflow/reqs/${reqDir}/runs/${promptName}`;
  const reportRel = `.workflow/reqs/${reqDir}/runs/${repairTaskId}-report.md`;
  const reportFull = path.join(runsDir, `${repairTaskId}-report.md`);

  const context = await collectSelfHealDiagnosisContext({ workDir, runsDir, taskId });
  await fs.writeFile(
    path.join(runsDir, promptName),
    buildSelfHealRepairPrompt({ reqDir, taskId, round, diagnosis, failedResult, context }),
    'utf8'
  );

  const timeoutSeconds = Math.max(
    Number.isFinite(Number(hardTimeoutSeconds)) ? Number(hardTimeoutSeconds) : 0,
    SELF_HEAL_REPAIR_MIN_TIMEOUT_SECONDS
  );
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', resolveRunDshScript(),
    '-WorkDir', workDir,
    '-ReqDir', reqDir,
    '-TaskId', repairTaskId,
    '-TaskFile', promptRel,
    '-PermissionMode', permissionMode || 'danger-full-access',
    '-ApprovalPolicy', approvalPolicy || 'never',
    '-TimeoutSeconds', String(timeoutSeconds + DSH_TIMEOUT_MARGIN_SECONDS),
  ];
  if (provider && provider !== 'default') args.push('-Provider', provider);
  if (model) args.push('-Model', model);
  if (dshEffort) args.push('-ReasoningEffort', dshEffort);

  // 启动修复进程前先落确定性快照：失败也继续自愈，只是回滚能力受限（不阻塞）。
  try {
    const snapshot = await captureWorkspaceSnapshot({ workDir, runsDir, snapshotId: repairTaskId });
    emit({
      level: 'info',
      kind: 'self_heal_snapshot_captured',
      text: `已记录自愈前快照 ${repairTaskId}（已修改 ${snapshot.preExistingDirty.length} 个、未跟踪 ${snapshot.preExistingUntracked.length} 个文件${snapshot.truncated ? '，超出上限部分未备份' : ''}）`,
    });
  } catch (err) {
    emit({
      level: 'warn',
      kind: 'self_heal_snapshot_failed',
      text: `自愈前快照记录失败（${err?.message || err}），回滚可能不完整`,
    });
  }

  emit({
    level: 'warn',
    kind: 'self_heal_repair_start',
    text: `任务 ${taskId} 第 ${round} 轮非超时修复开始（分类 ${diagnosis.category}，修复任务 ${repairTaskId}）`,
  });

  let cancelled = false;
  let watcher = null;
  const proc = await runProcess('pwsh', args, {
    cwd: workDir,
    timeoutMs: timeoutSeconds * 1000,
    env: buildDshEnv(dshEffort || ''),
    onChild: (child) => {
      watcher = setInterval(() => {
        if (!isCancelled()) return;
        cancelled = true;
        clearInterval(watcher);
        watcher = null;
        killProcessTree(child.pid);
      }, SELF_HEAL_REPAIR_CANCEL_POLL_MS);
      watcher.unref?.();
    },
  });
  if (watcher) clearInterval(watcher);

  const reportText = cancelled ? '' : await readNonEmptyText(reportFull);
  const ok = !cancelled && proc.code === 0 && Boolean(reportText);
  const reason = ok
    ? ''
    : cancelled
      ? `第 ${round} 轮修复被中止（用户取消）`
      : `第 ${round} 轮修复未成功（exit ${proc.code}${reportText ? '' : '，未产出修复报告'}）：${(proc.stderr || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 200) || diagnosis.summary}`;

  emit({
    level: ok ? 'info' : 'warn',
    kind: 'self_heal_repair_done',
    text: ok
      ? `任务 ${taskId} 第 ${round} 轮修复完成，已产出 ${reportRel}`
      : `任务 ${taskId} ${reason}`,
  });

  return {
    ok,
    cancelled,
    repairTaskId,
    snapshotId: repairTaskId,
    reportRel,
    reason,
    category: diagnosis.category,
    summary: diagnosis.summary,
  };
}

// B2：脱离式重启。stdio:'ignore' + detached + unref，父进程退出后由 toggle.ps1 接管拉起新实例。
async function triggerDetachedServiceRestart(port) {
  if (!fsSync.existsSync(TOGGLE_SCRIPT_PATH)) {
    throw new Error(`缺少重启脚本：${TOGGLE_SCRIPT_PATH}`);
  }
  const pwshPath = resolvePowerShellExecutable() || (process.platform === 'win32' ? 'pwsh.exe' : 'pwsh');
  const child = spawn(pwshPath, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', TOGGLE_SCRIPT_PATH,
    '-Action', 'restart',
    '-Port', String(port),
    '-NoBrowser',
    '-Quiet',
  ], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
  });
  child.unref();
  return { pid: child.pid ?? null };
}

function buildSelfHealResumePrompt({ reqDir, taskId, round }) {
  const reportRel = `.workflow/reqs/${reqDir}/runs/${taskId}-report.md`;
  return [
    `# 自愈重启后断点续跑（${taskId}，第 ${round} 轮修复已完成）`,
    '',
    `服务已按自愈流程重启，请继续完成 \`.workflow/reqs/${reqDir}/tasks/${taskId}.md\` 中尚未完成的步骤。`,
    '',
    '## 要求',
    '1. 先检查工作区当前进度，已完成的部分不要重做。',
    '2. 只修改任务书允许范围内的文件，禁止引入新的第三方依赖。',
    `3. 完成后把结果写入 \`${reportRel}\`，并在其中说明已完成项、自测命令与结果。`,
    '4. 禁止 `git commit` / `git push`，禁止全局安装依赖，禁止再次重启服务。',
  ].join('\n');
}

// B3：认领前先验证自愈预算，避免重启绕过熔断上限。
function validateResumeSelfHealBudget(record, repairRound) {
  const count = Number.isInteger(record?.consecutive_repair_count) ? record.consecutive_repair_count : 0;
  if (record?.repair_exhausted === true) {
    return { ok: false, reason: '自愈已熔断（repair_exhausted=true）' };
  }
  if (count > MAX_CONSECUTIVE_REPAIRS) {
    return { ok: false, reason: `consecutive_repair_count=${count} 超过上限 ${MAX_CONSECUTIVE_REPAIRS}` };
  }
  if (!Number.isInteger(repairRound) || repairRound < 1 || repairRound > MAX_CONSECUTIVE_REPAIRS) {
    return { ok: false, reason: `检查点 repairRound=${repairRound} 越界` };
  }
  if (count >= MAX_CONSECUTIVE_REPAIRS && repairRound < MAX_CONSECUTIVE_REPAIRS) {
    return { ok: false, reason: `陈旧检查点：已修复 ${count} 次但检查点为第 ${repairRound} 轮` };
  }
  if (repairRound > count) {
    return { ok: false, reason: `检查点第 ${repairRound} 轮尚未落盘修复计数（当前 ${count}）` };
  }
  return { ok: true, count };
}

// B3：启动认领。fs.rename 原子抢锁 → 全量校验 → 写续跑提示 → 派发 resume 流水线 / 手工任务。


export {
  resolveResumeDir,
  resumeCheckpointPath,
  resumeClaimingPath,
  resumePendingPath,
  writeResumeCheckpointAtomic,
  buildSelfHealRepairPrompt,
  executeSelfHealRepair,
  triggerDetachedServiceRestart,
  buildSelfHealResumePrompt,
  validateResumeSelfHealBudget,
};
