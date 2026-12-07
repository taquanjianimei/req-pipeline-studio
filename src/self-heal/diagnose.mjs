import fs from 'node:fs/promises';
import { DSH_TIMEOUT_MARGIN_SECONDS } from '../config/constants.mjs';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  MAX_CONSECUTIVE_REPAIRS,
  SELF_HEAL_CATEGORIES,
  SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS,
} from '../config/constants.mjs';
import { resolveInside, writeFileAtomic, writeJsonAtomic } from '../infra/fs-safe.mjs';
import { parseLastJsonLine, runProcess } from '../infra/process.mjs';
import {
  buildDshEnv,
  extractJsonlSessionId,
  resolveRunDshScript,
  summarizeJsonlLine,
} from '../providers/dsh.mjs';

async function readNonEmptyText(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return text.trim() ? text : '';
  } catch {
    return '';
  }
}

async function readSessionsFile(runsDir) {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(runsDir, 'sessions.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeSessionsFileAtomic(runsDir, sessions) {
  await fs.mkdir(runsDir, { recursive: true });
  await writeFileAtomic(path.join(runsDir, 'sessions.json'), JSON.stringify(sessions, null, 2));
}

// 自愈字段归一化：旧 sessions.json 缺字段时按初始值补齐，未知值一律降级为安全默认。
function getTaskSelfHealState(sessions, taskId) {
  const record = sessions?.[taskId] && typeof sessions[taskId] === 'object' ? sessions[taskId] : {};
  return {
    consecutive_repair_count: Number.isInteger(record.consecutive_repair_count) && record.consecutive_repair_count > 0
      ? record.consecutive_repair_count
      : 0,
    repair_exhausted: record.repair_exhausted === true,
    last_failure_category: typeof record.last_failure_category === 'string' ? record.last_failure_category : '',
    repair_history: Array.isArray(record.repair_history)
      ? record.repair_history.filter((entry) => entry && typeof entry === 'object')
      : [],
  };
}

function updateTaskSelfHealState(sessions, taskId, patch) {
  const record = sessions?.[taskId] && typeof sessions[taskId] === 'object' ? sessions[taskId] : {};
  const next = { ...record, ...getTaskSelfHealState(sessions, taskId), ...patch };
  sessions[taskId] = next;
  return next;
}

function resetTaskSelfHealState(sessions, taskId) {
  const state = getTaskSelfHealState(sessions, taskId);
  return updateTaskSelfHealState(sessions, taskId, {
    consecutive_repair_count: 0,
    repair_exhausted: false,
    last_failure_category: state.last_failure_category,
    repair_history: state.repair_history,
  });
}

function updateRepairHistoryEntry(sessions, taskId, round, patch) {
  const state = getTaskSelfHealState(sessions, taskId);
  updateTaskSelfHealState(sessions, taskId, {
    repair_history: state.repair_history.map((entry) => (entry.round === round ? { ...entry, ...patch } : entry)),
  });
}

async function readJsonlTail(filePath, limit) {
  if (!filePath) return [];
  let raw = '';
  try {
    const stat = await fs.stat(filePath);
    const start = Math.max(0, stat.size - 256 * 1024);
    const handle = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      await handle.read(buf, 0, buf.length, start);
      raw = buf.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('{'))
    .slice(-limit)
    .flatMap((line) => {
      try {
        const summary = summarizeJsonlLine(line);
        if (!summary) return [];
        const obj = JSON.parse(line);
        return [{ ts: obj.timestamp || obj.ts || '', text: summary.text }];
      } catch {
        return [];
      }
    });
}

async function buildFallbackReport({ workDir, reqDir, taskId, timeoutKind, exitCode, finalReason, logFile }) {
  const lines = [
    '<!-- auto-generated fallback report -->',
    '',
    `# ${taskId} 兜底报告（自动生成）`,
    '',
    `- 生成时间：${new Date().toISOString()}`,
    `- 需求：${reqDir}`,
    `- 超时类型：${timeoutKind}`,
    `- 退出码：${exitCode}`,
    `- 结束原因：${finalReason || '-'}`,
    '',
    '## 工作区变更（git status --short）',
    '',
  ];
  const git = await runProcess('git', ['-C', workDir, 'status', '--short'], { timeoutMs: 5000 });
  const changes = (git.stdout || '').trim();
  if (git.code === 0 && changes) {
    lines.push('```', changes, '```');
  } else {
    lines.push(git.code === 0 ? '（无未提交变更）' : '（非 Git 仓库或 git 不可用）');
  }
  lines.push('', '## JSONL 尾部事件（最近 10 条）', '');
  const tail = await readJsonlTail(logFile, 10);
  if (tail.length > 0) {
    for (const ev of tail) lines.push(`- ${ev.ts ? `[${ev.ts}] ` : ''}${ev.text}`);
  } else {
    lines.push('（无可用事件）');
  }
  lines.push('');
  return lines.join('\n');
}

function resolveSelfHealDiagnoseTimeoutSeconds() {
  const parsed = Number.parseInt(process.env.SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS;
  return Math.min(parsed, SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS);
}

// 只认可主执行日志：诊断/修复自身产生的 *-diagnose-*、*-repair-* 日志不得回流为下一次诊断的上下文。
// 返回绝对路径，避免调用方误把 basename 交给 readTextTailLines 导致静默读到空日志。
function findLatestRunLog(runsDir, taskId, suffix) {
  try {
    const latest = fsSync.readdirSync(runsDir)
      .filter((name) => name.startsWith(`${taskId}-`) && !name.startsWith(`${taskId}-diagnose-`) && !name.startsWith(`${taskId}-repair-`) && name.endsWith(suffix))
      .map((name) => ({ name, mtimeMs: fsSync.statSync(path.join(runsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    return latest ? path.join(runsDir, latest.name) : '';
  } catch {
    return '';
  }
}

async function readTextTailLines(filePath, limit) {
  if (!filePath) return [];
  try {
    const stat = await fs.stat(filePath);
    const start = Math.max(0, stat.size - 256 * 1024);
    const handle = await fs.open(filePath, 'r');
    let raw = '';
    try {
      const buf = Buffer.alloc(stat.size - start);
      await handle.read(buf, 0, buf.length, start);
      raw = buf.toString('utf8');
    } finally {
      await handle.close();
    }
    return raw
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .slice(-limit)
      .map((line) => (line.length > 2000 ? `${line.slice(0, 2000)}…` : line));
  } catch {
    return [];
  }
}

async function collectSelfHealDiagnosisContext({ workDir, runsDir, taskId }) {
  const jsonlFile = findLatestRunLog(runsDir, taskId, '.jsonl');
  const errFile = findLatestRunLog(runsDir, taskId, '.err.log');
  const git = await runProcess('git', ['-C', workDir, 'status', '--short'], { timeoutMs: 5000 });
  return {
    jsonlFile,
    errFile,
    jsonlTail: await readTextTailLines(jsonlFile, 120),
    errTail: await readTextTailLines(errFile, 120),
    gitStatus: git.code === 0 ? (git.stdout.trim() || '（无未提交变更）') : '（非 Git 仓库或 git 不可用）',
  };
}

function buildDiagnosePrompt({ reqDir, taskId, round, failedResult, context }) {
  const jsonName = `${taskId}-diagnose-${round}.json`;
  return [
    `# 子任务失败只读诊断（${taskId} 第 ${round} 轮）`,
    '',
    '你正在执行一次**只读诊断**：禁止修改任何文件、禁止执行修复动作，只输出结构化诊断结论。',
    '',
    '## 失败信息',
    `- 任务：${taskId}`,
    `- 退出码：${failedResult.exit_code}`,
    `- 超时类型：${failedResult.timeout_kind || 'none'}`,
    `- 结束原因：${failedResult.final_reason || '-'}`,
    `- 流错误：${failedResult.stream_error || '-'}`,
    '',
    '## 失败日志尾部（.jsonl，最近 120 行）',
    '```',
    ...(context.jsonlTail.length ? context.jsonlTail : ['（无日志）']),
    '```',
    '',
    '## 失败日志尾部（.err.log，最近 120 行）',
    '```',
    ...(context.errTail.length ? context.errTail : ['（无日志）']),
    '```',
    '',
    '## 工作区变更（git status --short）',
    '```',
    context.gitStatus,
    '```',
    '',
    '## 输出要求',
    `把诊断结论写入 \`.workflow/reqs/${reqDir}/runs/${jsonName}\`（UTF-8，仅一个 JSON 对象），并在最终回复中输出同一 JSON：`,
    '```json',
    '{',
    '  "category": "timeout | code_error | env_error | config_error | service_error | unknown",',
    '  "is_timeout": true,',
    '  "summary": "根因摘要",',
    '  "repair_plan": "具体修复步骤（非超时必填）"',
    '}',
    '```',
  ].join('\n');
}

// 严格校验诊断 Schema：分类必须命中白名单，摘要必填，非超时类必须给出修复步骤。
function normalizeSelfHealDiagnosis(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const category = typeof raw.category === 'string' ? raw.category.trim() : '';
  if (!SELF_HEAL_CATEGORIES.includes(category)) return null;
  if (typeof raw.is_timeout !== 'boolean') return null;
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) return null;
  if (raw.repair_plan !== undefined && typeof raw.repair_plan !== 'string') return null;
  const repairPlan = typeof raw.repair_plan === 'string' ? raw.repair_plan.trim() : '';
  const isTimeout = raw.is_timeout === true || category === 'timeout';
  if (!isTimeout && !repairPlan) return null;
  return { category, is_timeout: isTimeout, summary: raw.summary.trim(), repair_plan: repairPlan };
}

// 兼容 agent 把诊断 JSON 直接打印到 stdout（含 ```json 代码块）的情况。
function parseSelfHealDiagnosisFromStdout(stdout) {
  const text = String(stdout || '');
  const candidates = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/gi) || [];
  for (const block of fenced) {
    candidates.push(block.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim());
  }
  candidates.push(text);
  for (const candidate of candidates) {
    try {
      const direct = normalizeSelfHealDiagnosis(JSON.parse(candidate));
      if (direct) return direct;
    } catch {
      // 继续按行扫描
    }
    const lines = candidate.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith('{') || !lines[i].endsWith('}')) continue;
      try {
        const parsed = normalizeSelfHealDiagnosis(JSON.parse(lines[i]));
        if (parsed) return parsed;
      } catch {
        // 继续向上扫描
      }
    }
  }
  return null;
}

function fallbackSelfHealDiagnosis(failedResult) {
  const timedOut = failedResult?.timed_out === true
    || Boolean(failedResult?.timeout_kind && failedResult.timeout_kind !== 'none');
  return timedOut
    ? { category: 'timeout', is_timeout: true, summary: '诊断兜底：检测到任务执行超时', repair_plan: '' }
    : { category: 'unknown', is_timeout: false, summary: '诊断兜底：未获得有效诊断 JSON', repair_plan: '根据失败日志排查错误并修复后重试' };
}

// 只读诊断：独立 TaskId 隔离 sessions/报告，read-only + never 审批 + 120s 硬超时。
async function diagnoseTaskFailure({ workDir, reqDir, runsDir, taskId, round, failedResult, provider, model, dshEffort }) {
  const diagnoseTaskId = `${taskId}-diagnose-${round}`;
  const promptName = `${taskId}-diagnose-${round}-prompt.md`;
  const jsonName = `${taskId}-diagnose-${round}.json`;
  const promptRel = `.workflow/reqs/${reqDir}/runs/${promptName}`;
  const jsonFull = path.join(runsDir, jsonName);

  const context = await collectSelfHealDiagnosisContext({ workDir, runsDir, taskId });
  await fs.writeFile(path.join(runsDir, promptName), buildDiagnosePrompt({ reqDir, taskId, round, failedResult, context }), 'utf8');

  const timeoutSeconds = resolveSelfHealDiagnoseTimeoutSeconds();
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', resolveRunDshScript(),
    '-WorkDir', workDir,
    '-ReqDir', reqDir,
    '-TaskId', diagnoseTaskId,
    '-TaskFile', promptRel,
    '-PermissionMode', 'read-only',
    '-ApprovalPolicy', 'never',
    '-TimeoutSeconds', String(timeoutSeconds + DSH_TIMEOUT_MARGIN_SECONDS),
  ];
  if (provider && provider !== 'default') args.push('-Provider', provider);
  if (model) args.push('-Model', model);
  if (dshEffort) args.push('-ReasoningEffort', dshEffort);

  const sessionsBefore = await readSessionsFile(runsDir);
  const proc = await runProcess('pwsh', args, {
    cwd: workDir,
    timeoutMs: timeoutSeconds * 1000,
    env: buildDshEnv(dshEffort || ''),
  });
  // run-dsh.ps1 会按 -TaskId 写入诊断键与诊断报告；恢复快照确保主记录不被污染。
  await writeSessionsFileAtomic(runsDir, sessionsBefore).catch(() => {});

  let fileDiagnosis = null;
  try {
    fileDiagnosis = normalizeSelfHealDiagnosis(JSON.parse(await fs.readFile(jsonFull, 'utf8')));
  } catch {
    fileDiagnosis = null;
  }
  const diagnosis = fileDiagnosis
    || parseSelfHealDiagnosisFromStdout(proc.stdout)
    || fallbackSelfHealDiagnosis(failedResult);
  await writeJsonAtomic(jsonFull, diagnosis);

  return {
    diagnoseTaskId,
    round,
    diagnosis,
    diagnoseExitCode: proc.code,
    diagnoseTimedOut: proc.timedOut === true,
    diagnoseTimeoutSeconds: timeoutSeconds,
    promptFileRel: promptRel,
    jsonFileRel: `.workflow/reqs/${reqDir}/runs/${jsonName}`,
  };
}

// 分支 A 的续跑提示：明确从断点继续，且必须输出原任务报告。
function buildSelfHealTimeoutFeedback(reqDir, taskId, round, diagnosis) {
  const name = `${taskId}-selfheal-timeout-${round}.md`;
  const reportRel = `.workflow/reqs/${reqDir}/runs/${taskId}-report.md`;
  const content = [
    `# 超时断点续跑（第 ${round} 轮）`,
    '',
    `上一次执行因超时中断（诊断摘要：${diagnosis?.summary || '任务执行超时'}）。`,
    '请基于当前工作区已有进度**从断点继续**完成该子任务，不要从头重做已完成部分。',
    '',
    '## 要求',
    `1. 继续完成 \`.workflow/reqs/${reqDir}/tasks/${taskId}.md\` 中尚未完成的步骤。`,
    '2. 只修改任务书允许范围内的文件，禁止引入新的第三方依赖。',
    `3. 完成后把结果写入 \`${reportRel}\`，并在其中说明已完成项、自测命令与结果。`,
    '4. 不要重启服务，也不要重新初始化会话。',
  ].join('\n');
  return { name, rel: `.workflow/reqs/${reqDir}/runs/${name}`, content };
}

// ---------- T03：非超时自愈闭环（B1 修复 → B2 检查点+脱离式重启 → B3 启动认领+自动续跑） ----------



export {
  readNonEmptyText,
  readSessionsFile,
  writeSessionsFileAtomic,
  getTaskSelfHealState,
  updateTaskSelfHealState,
  resetTaskSelfHealState,
  updateRepairHistoryEntry,
  readJsonlTail,
  buildFallbackReport,
  resolveSelfHealDiagnoseTimeoutSeconds,
  findLatestRunLog,
  readTextTailLines,
  collectSelfHealDiagnosisContext,
  buildDiagnosePrompt,
  normalizeSelfHealDiagnosis,
  parseSelfHealDiagnosisFromStdout,
  fallbackSelfHealDiagnosis,
  diagnoseTaskFailure,
  buildSelfHealTimeoutFeedback,
};
