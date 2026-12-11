import path from 'node:path';
import { writeJsonAtomic } from '../infra/fs-safe.mjs';
import { runProcess } from '../infra/process.mjs';

const DEFAULT_TIMEOUT_SECONDS = 300;
const TAIL_MAX_LINES = 80;
const TAIL_MAX_BYTES = 16 * 1024;

/** 只保留末尾若干行、且不超过 16KB，避免证据文件被命令输出撑爆。 */
function tailText(text) {
  const raw = String(text || '');
  const bytes = Buffer.byteLength(raw, 'utf8');
  const clipped = bytes > TAIL_MAX_BYTES
    ? Buffer.from(raw, 'utf8').subarray(bytes - TAIL_MAX_BYTES).toString('utf8')
    : raw;
  const lines = clipped.split(/\r?\n/);
  return lines.length > TAIL_MAX_LINES ? lines.slice(-TAIL_MAX_LINES).join('\n') : clipped;
}

function normalizeCommand(command, taskId, index) {
  const argv = Array.isArray(command?.argv)
    ? command.argv.map((part) => String(part))
    : [];
  if (argv.length === 0 || !argv[0].trim()) {
    throw new Error(`任务 ${taskId} 的第 ${index + 1} 条 verify 命令缺少 argv`);
  }
  const timeoutSeconds = Number(command?.timeout_seconds ?? command?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS);
  return {
    taskId,
    name: String(command?.name || `verify-${index + 1}`),
    argv,
    optional: command?.optional === true,
    timeoutMs: (Number.isFinite(timeoutSeconds) ? timeoutSeconds : DEFAULT_TIMEOUT_SECONDS) * 1000,
  };
}

/**
 * 依次执行任务书声明的客观验收命令，把结果原子写入 runs/verify-evidence.json。
 * 返回 evidence：commandsStatus ∈ SKIPPED / PASSED / FAILED。
 */
export async function runVerificationCommands({
  workDir,
  reqRoot,
  taskSpecs = [],
  extraCommands = [],
  onEvent = null,
  isCancelled = null,
}) {
  const commands = [];
  for (const spec of taskSpecs) {
    const taskId = spec?.taskId || 'T?';
    (Array.isArray(spec?.verify) ? spec.verify : []).forEach((command, index) => {
      commands.push(normalizeCommand(command, taskId, index));
    });
  }
  (Array.isArray(extraCommands) ? extraCommands : []).forEach((command, index) => {
    commands.push(normalizeCommand(command, 'EXTRA', index));
  });

  const results = [];
  let cancelled = false;
  for (const command of commands) {
    if (typeof isCancelled === 'function' && isCancelled()) {
      cancelled = true;
      break;
    }
    const startedAt = Date.now();
    const runResult = await runProcess(command.argv[0], command.argv.slice(1), {
      cwd: workDir,
      timeoutMs: command.timeoutMs,
    });
    const durationMs = Date.now() - startedAt;
    const record = {
      taskId: command.taskId,
      name: command.name,
      argv: command.argv,
      optional: command.optional,
      exitCode: runResult.code,
      timedOut: runResult.timedOut === true,
      durationMs,
      passed: runResult.timedOut !== true && runResult.code === 0,
      stdoutTail: tailText(runResult.stdout),
      stderrTail: tailText(runResult.stderr),
    };
    results.push(record);
    if (typeof onEvent === 'function') {
      onEvent({
        kind: 'verify_command_result',
        level: record.passed ? 'info' : 'warn',
        text: `${record.taskId} · ${record.name}：${record.timedOut ? '超时' : `exit ${record.exitCode}`}（${durationMs}ms）`,
      });
    }
  }

  const failed = results.filter((item) => !item.passed && !item.optional);
  const commandsStatus = commands.length === 0 || results.length === 0
    ? 'SKIPPED'
    : (failed.length > 0 ? 'FAILED' : 'PASSED');
  const failedTaskIds = [...new Set(failed.map((item) => item.taskId))];
  const evidence = {
    generatedAt: new Date().toISOString(),
    commandsStatus,
    failedTaskIds,
    cancelled,
    results,
  };
  await writeJsonAtomic(path.join(reqRoot, 'runs', 'verify-evidence.json'), evidence);
  return evidence;
}

/** 生成返工阶段使用的失败摘要：任务、命令、退出码、stderr/stdout 尾部。 */
export function formatVerifyFailureFeedback(evidence) {
  if (!evidence || !Array.isArray(evidence.results)) return '';
  const failed = evidence.results.filter((item) => !item.passed && !item.optional);
  if (failed.length === 0) return '';
  const lines = ['客观验收命令失败：'];
  for (const item of failed) {
    lines.push(`- 任务 ${item.taskId} / 命令 ${item.name}：${item.timedOut ? '执行超时' : `退出码 ${item.exitCode}`}`);
    if (item.stderrTail.trim()) lines.push(`  stderr:\n${item.stderrTail.trim()}`);
    if (item.stdoutTail.trim()) lines.push(`  stdout:\n${item.stdoutTail.trim()}`);
  }
  return lines.join('\n');
}
