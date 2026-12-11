import fs from 'node:fs/promises';
import { defaultRuntime } from '../orchestrator/runtime.mjs';
import { readSessionsFile } from '../self-heal/diagnose.mjs';
import { buildPipelineSnapshot, listPipelineTaskIds, pipelineStateFilePath, pushPipelineEvent } from '../orchestrator/state.mjs';
import fsSync from 'node:fs';
import path from 'node:path';
import { SUMMARY_FILE_NAME } from '../config/constants.mjs';
import { readReqConfig, resolveEffectiveTaskDsh, toEffectiveDshView } from '../config/req-config.mjs';
import { isSafeReqDirName, isSafeTaskId, readTextSafe, resolveInside, statSafe, writeFileAtomic } from '../infra/fs-safe.mjs';
import { getGitBranchLight, getGitDiffStatSafe } from './git.mjs';

const { activeJobs, activePipelines } = defaultRuntime;

function readFrontmatter(text) {
  if (!text) return null;
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return match ? match[1] : null;
}

function parseStatus(text) {
  if (!text) return '';
  const source = readFrontmatter(text) ?? text;
  const match = source.match(/^\s*status\s*:\s*([A-Za-z0-9_-]+)\s*$/m);
  return match ? match[1].toUpperCase() : '';
}

function parsePrdTitle(text) {
  if (!text) return '';
  const lines = text.split(/\r?\n/).slice(0, 30);
  for (const line of lines) {
    const heading = line.match(/^#\s+(.+)$/);
    if (heading) return heading[1].trim().replace(/^需求规格说明书[：:]\s*/, '');
  }
  for (const line of lines) {
    const title = line.match(/^\s*title\s*:\s*(.+)$/);
    if (title) return title[1].trim();
  }
  return '';
}

async function readRequirementRow(workDir, reqDir) {
  if (!isSafeReqDirName(reqDir)) throw new Error('Invalid reqDir');
  const resolvedWorkDir = path.resolve(workDir);
  const reqRoot = resolveInside(path.join(resolvedWorkDir, '.workflow', 'reqs'), reqDir);
  const dirStat = await statSafe(reqRoot);
  if (!dirStat || !dirStat.isDirectory()) return null;

  const coreDocs = ['00-context.md', '01-research.md', '02-prd.md', '03-plan.md', '04-verify.md', '05-summary.md'];
  const [coreStats, prdRaw, verifyRaw, contextRaw, taskEntries, sessionsRaw, sessionsStat, reqConfig] = await Promise.all([
    Promise.all(coreDocs.map((name) => statSafe(path.join(reqRoot, name)))),
    readTextSafe(path.join(reqRoot, '02-prd.md')),
    readTextSafe(path.join(reqRoot, '04-verify.md')),
    readTextSafe(path.join(reqRoot, '00-context.md')),
    fs.readdir(path.join(reqRoot, 'tasks'), { withFileTypes: true }).catch(() => []),
    readTextSafe(path.join(reqRoot, 'runs', 'sessions.json')),
    statSafe(path.join(reqRoot, 'runs', 'sessions.json')),
    readReqConfig(reqRoot),
  ]);

  const taskFiles = taskEntries.filter((ent) => ent.isFile() && /^T.*\.md$/i.test(ent.name));
  const taskStats = await Promise.all(taskFiles.map((ent) => statSafe(path.join(reqRoot, 'tasks', ent.name))));

  let sessions = null;
  if (sessionsRaw) {
    try {
      sessions = JSON.parse(sessionsRaw);
    } catch {
      sessions = null;
    }
  }

  let tasksRun = 0;
  let tasksOk = 0;
  let attempts = 0;
  let tokens = 0;
  let scopeWarn = 0;
  let sessionsUpdatedMs = 0;
  if (sessions && typeof sessions === 'object' && !Array.isArray(sessions)) {
    for (const value of Object.values(sessions)) {
      if (!value || typeof value !== 'object') continue;
      tasksRun += 1;
      if (value.ok === true || (value.last_exit_code === 0 && !value.timed_out)) tasksOk += 1;
      const attemptCount = Number(value.attempts);
      if (Number.isFinite(attemptCount)) attempts += attemptCount;
      const tokenCount = Number(value.cumulative_total_tokens);
      if (Number.isFinite(tokenCount)) tokens += tokenCount;
      if (Array.isArray(value.out_of_scope_files)) scopeWarn += value.out_of_scope_files.length;
      const updatedMs = value.updated_at ? Date.parse(value.updated_at) : NaN;
      if (Number.isFinite(updatedMs)) sessionsUpdatedMs = Math.max(sessionsUpdatedMs, updatedMs);
    }
  }

  const prdStatus = parseStatus(prdRaw);
  const verify = parseStatus(verifyRaw);
  const contextTitle = contextRaw ? contextRaw.match(/\*\*需求名称\*\*[：:]\s*(.+)/) : null;
  const title = parsePrdTitle(prdRaw) || (contextTitle ? contextTitle[1].trim() : '');
  const stage = verify === 'PASSED'
    ? 'PASSED'
    : verify === 'BLOCKED'
      ? 'BLOCKED'
      : (tasksRun > 0 || coreStats[3])
        ? 'IN_PROGRESS'
        : prdStatus === 'READY'
          ? 'READY'
          : prdStatus || 'INIT';

  const updatedMs = Math.max(
    dirStat.mtimeMs,
    sessionsUpdatedMs,
    ...coreStats.filter(Boolean).map((st) => st.mtimeMs),
    ...taskStats.filter(Boolean).map((st) => st.mtimeMs),
    sessionsStat ? sessionsStat.mtimeMs : 0,
  );

  return {
    updatedAtMs: updatedMs,
    row: {
      req_dir: reqDir,
      title,
      stage,
      prd_status: prdStatus,
      verify,
      tasks: `${tasksOk}/${taskFiles.length}`,
      attempts,
      tokens,
      scope_warn: scopeWarn,
      updated_at: new Date(updatedMs).toISOString(),
      reqConfig,
    },
  };
}

async function scanRequirementsNative(workDir) {
  const reqsRoot = resolveInside(path.resolve(workDir), path.join('.workflow', 'reqs'));
  let entries;
  try {
    entries = await fs.readdir(reqsRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return [];
    throw err;
  }
  const names = entries
    .filter((ent) => ent.isDirectory() && isSafeReqDirName(ent.name))
    .map((ent) => ent.name);
  const scanned = (await Promise.all(names.map((name) => readRequirementRow(workDir, name)))).filter(Boolean);
  return scanned
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .map((entry) => entry.row);
}

async function scanSingleRequirementNative(workDir, reqDir) {
  const scanned = await readRequirementRow(workDir, reqDir);
  return scanned ? scanned.row : null;
}

async function checkPrdGateNative(workDir, reqDir) {
  if (!isSafeReqDirName(reqDir)) throw new Error('Invalid reqDir');
  const reqRoot = resolveInside(path.join(path.resolve(workDir), '.workflow', 'reqs'), reqDir);
  const prdPath = path.join(reqRoot, '02-prd.md');
  const content = await readTextSafe(prdPath);
  if (content === null) {
    return { ready: false, status: '', ac_count: 0, ac_ids: [], issues: [`Missing 02-prd.md at ${prdPath}`] };
  }

  const issues = [];
  const frontmatter = readFrontmatter(content);
  const statusMatch = frontmatter ? frontmatter.match(/^\s*status\s*:\s*([A-Za-z0-9_-]+)\s*$/m) : null;
  const status = statusMatch ? statusMatch[1].toUpperCase() : '';
  if (!frontmatter) {
    issues.push('Missing YAML frontmatter block (--- ... ---) at top of 02-prd.md');
  } else if (!statusMatch) {
    issues.push("YAML frontmatter is missing 'status:' field");
  }
  if (status !== 'READY') {
    issues.push(`02-prd.md status is '${status || '<empty>'}' (must be 'READY')`);
  }
  if (!/In Scope|必须实现/i.test(content)) {
    issues.push('Missing In Scope / 必须实现 section');
  }
  if (!/Out of Scope|明确不做/i.test(content)) {
    issues.push('Missing Out of Scope / 明确不做 section');
  }
  const acIds = [...new Set(content.match(/\bAC-\d{2,3}\b/g) || [])]
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)) || a.localeCompare(b));
  if (acIds.length === 0) {
    issues.push('No verifiable acceptance criteria found (expected AC-01, AC-02, ...)');
  }
  if (/<具体操作或接口调用>|<可量化结果\/状态码>|<需求名称>/.test(content)) {
    issues.push('02-prd.md still contains unfilled template placeholders');
  }

  return { ready: issues.length === 0, status, ac_count: acIds.length, ac_ids: acIds, issues };
}

async function listRequirementDetails(workDir, reqDir) {
  if (!isSafeReqDirName(reqDir)) throw new Error('Invalid reqDir');
  const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
  if (!fsSync.existsSync(reqRoot)) {
    throw new Error(`Requirement directory not found: ${reqRoot}`);
  }

  const coreDocs = ['00-context.md', '01-research.md', '02-prd.md', '03-plan.md', '04-verify.md', '05-summary.md'];
  const docs = [];
  for (const name of coreDocs) {
    const full = path.join(reqRoot, name);
    const exists = fsSync.existsSync(full);
    let mtime = null;
    let size = 0;
    if (exists) {
      const st = await fs.stat(full);
      mtime = st.mtime.toISOString();
      size = st.size;
    }
    docs.push({ relPath: name, group: 'core', exists, mtime, size });
  }

  const tasksDir = path.join(reqRoot, 'tasks');
  const tasks = [];
  if (fsSync.existsSync(tasksDir)) {
    const entries = await fs.readdir(tasksDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith('.md')) {
        const full = path.join(tasksDir, ent.name);
        const st = await fs.stat(full);
        const taskId = ent.name.replace(/\.md$/i, '');
        tasks.push({
          taskId,
          relPath: `tasks/${ent.name}`,
          mtime: st.mtime.toISOString(),
          size: st.size,
        });
      }
    }
    tasks.sort((a, b) => a.taskId.localeCompare(b.taskId));
  }

  const runsDir = path.join(reqRoot, 'runs');
  const reports = [];
  const logs = [];
  let sessions = {};
  if (fsSync.existsSync(runsDir)) {
    const sessPath = path.join(runsDir, 'sessions.json');
    if (fsSync.existsSync(sessPath)) {
      try {
        sessions = JSON.parse(await fs.readFile(sessPath, 'utf8'));
      } catch {
        sessions = {};
      }
    }
    const entries = await fs.readdir(runsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const full = path.join(runsDir, ent.name);
      const st = await fs.stat(full);
      if (ent.name.endsWith('.md')) {
        reports.push({ relPath: `runs/${ent.name}`, name: ent.name, mtime: st.mtime.toISOString(), size: st.size });
      } else if (ent.name.endsWith('.jsonl') || ent.name.endsWith('.err.log')) {
        logs.push({ relPath: `runs/${ent.name}`, name: ent.name, mtime: st.mtime.toISOString(), size: st.size });
      }
    }
    reports.sort((a, b) => a.name.localeCompare(b.name));
    logs.sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  // Run PRD gate check natively
  const prdGate = await checkPrdGateNative(workDir, reqDir);

  // Find active job if any
  const runningJobs = [];
  for (const job of activeJobs.values()) {
    if (job.workDir === path.resolve(workDir) && job.reqDir === reqDir) {
      runningJobs.push({
        jobId: job.jobId,
        taskId: job.taskId,
        status: job.status,
        provider: job.provider,
        startedAt: job.startedAt,
      });
    }
  }

  const reqConfig = await readReqConfig(reqRoot);
  const evidencePath = path.join(runsDir, 'verify-evidence.json');
  let verifyEvidence = null;
  if (fsSync.existsSync(evidencePath)) {
    try {
      verifyEvidence = JSON.parse(await fs.readFile(evidencePath, 'utf8'));
    } catch {
      verifyEvidence = null;
    }
  }
  const tasksWithEffectiveDsh = tasks.map((task) => ({
    ...task,
    effectiveDsh: toEffectiveDshView(resolveEffectiveTaskDsh(reqConfig, task.taskId)),
  }));

  return {
    reqDir,
    reqRoot,
    reqConfig,
    prdGate,
    docs,
    tasks: tasksWithEffectiveDsh,
    reports,
    logs,
    sessions,
    runningJobs,
    verifyEvidence,
  };
}

function oneLine(value, maxLen = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function stripFrontmatter(text) {
  return String(text || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

function formatDuration(startedAt, finishedAt) {
  const startMs = Date.parse(startedAt || '');
  const endMs = Date.parse(finishedAt || '');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return '-';
  const totalSeconds = Math.round((endMs - startMs) / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} 分 ${totalSeconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 时 ${minutes % 60} 分`;
}

function formatTokenCount(value) {
  return Number.isFinite(value) ? String(value) : '-';
}

function extractPrdOverview(prdText) {
  const raw = typeof prdText === 'string' ? prdText : '';
  if (!raw.trim()) return { title: '-', overview: '未找到 02-prd.md，需求概述不可用' };
  const body = stripFrontmatter(raw);
  const title = parsePrdTitle(raw) || (body.match(/^#\s+(.+?)\s*$/m) || [])[1] || '-';
  const heading = body.match(/^##\s*(?:\d+[.、]\s*)?(需求概述|目标|背景与目标)\s*$/m);
  const source = heading ? body.slice(heading.index + heading[0].length).split(/^##\s/m)[0] : body;
  const paragraphs = source
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*>#\s]+/, '').trim())
    .filter((line) => line && !/^-{3,}$/.test(line) && !/^[A-Za-z_]+:\s/.test(line));
  const overview = paragraphs.slice(0, heading ? 3 : 2).map((line) => oneLine(line, 300)).join(' ');
  return {
    title: oneLine(title, 120) || '-',
    overview: overview || '未找到 02-prd.md 的目标段落摘要',
  };
}

function extractVerifySummary(verifyText) {
  const raw = typeof verifyText === 'string' ? verifyText : '';
  if (!raw.trim()) {
    return { status: '', conclusion: '未执行独立验收 / 暂无 04-verify.md', acLines: [] };
  }
  const body = stripFrontmatter(raw);
  const acLines = [...new Set(
    body
      .split(/\r?\n/)
      .filter((line) => /\bAC-\d{2,3}\b/.test(line))
      .map((line) => oneLine(line.replace(/^[-*\s]+/, ''), 200))
      .filter(Boolean),
  )].slice(0, 10);
  const conclusion = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*>\s]+/, '').trim())
    .filter((line) => line && !line.startsWith('#') && !/\bAC-\d{2,3}\b/.test(line))
    .slice(0, 3)
    .map((line) => oneLine(line, 200))
    .join(' ');
  return {
    status: parseStatus(raw) || '-',
    conclusion: conclusion || '04-verify.md 未提供文字结论',
    acLines,
  };
}

async function extractReportVerificationHints(runsDir, taskIds) {
  const hints = [];
  for (const taskId of taskIds) {
    const text = await readTextSafe(path.join(runsDir, `${taskId}-report.md`));
    if (!text.trim()) continue;
    const commands = [...text.matchAll(/```[a-zA-Z]*\r?\n([\s\S]*?)```/g)]
      .flatMap((block) => block[1].split(/\r?\n/))
      .map((line) => line.trim().replace(/^(?:PS[^>]*>|>|\$|#)\s*/, ''))
      .filter((line) => /^(?:node|npm|npx|pnpm|yarn|pwsh|powershell|git|python|go|cargo|mvn|dotnet)\b/.test(line))
      .map((line) => `- \`${oneLine(line, 180)}\``);
    const results = stripFrontmatter(text)
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*]\s*/, '').trim())
      .filter((line) => /^(?:结果|验证结果|自测结果|测试结果|结论)[：:]/.test(line)
        || (/[（(]\s*(?:通过|失败|passed|failed)\s*[)）]/i.test(line) && /测试|test/i.test(line))
        || (/^(?:\d+\s*(?:passed|failed)|PASS|FAIL)\b/i.test(line)))
      .slice(0, 4)
      .map((line) => `- ${oneLine(line, 200)}`);
    const lines = [...new Set([...commands, ...results])].slice(0, 12);
    if (lines.length > 0) hints.push({ taskId, lines });
  }
  return hints;
}

async function readPipelineStateFileSafe(reqRoot) {
  try {
    const parsed = JSON.parse(await fs.readFile(pipelineStateFilePath(reqRoot), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function generateRequirementSummary({
  workDir,
  reqDir,
  reqRoot = '',
  mode = 'manual',
  verdict = 'MANUAL',
  run = null,
}) {
  const root = reqRoot || resolveInside(path.join(path.resolve(workDir), '.workflow', 'reqs'), reqDir);
  const runsDir = path.join(root, 'runs');
  const generatedAt = new Date().toISOString();
  const state = run ? buildPipelineSnapshot(run) : await readPipelineStateFileSafe(root);
  const sessions = await readSessionsFile(runsDir);
  const prd = extractPrdOverview(await readTextSafe(path.join(root, '02-prd.md')));
  const verify = extractVerifySummary(await readTextSafe(path.join(root, '04-verify.md')));
  const taskIds = [...new Set([
    ...(await listPipelineTaskIds(root)),
    ...Object.keys(sessions).filter((taskId) => isSafeTaskId(taskId)),
  ])].sort((a, b) => {
    const numA = Number((a.match(/\d+/) || [0])[0]);
    const numB = Number((b.match(/\d+/) || [0])[0]);
    return numA - numB || a.localeCompare(b, 'en');
  });

  const rows = taskIds.map((taskId) => {
    const raw = sessions[taskId];
    const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    const changedFiles = Array.isArray(record?.changed_files)
      ? record.changed_files.map((item) => String(item))
      : null;
    const outOfScopeRaw = record?.out_of_scope_files ?? record?.outOfScopeFiles;
    const outOfScope = Array.isArray(outOfScopeRaw) ? outOfScopeRaw.map((item) => String(item)) : null;
    const reportSource = typeof record?.report_source === 'string'
      ? record.report_source
      : (typeof record?.reportSource === 'string' ? record.reportSource : '');
    return {
      taskId,
      status: record?.ok === true ? 'PASSED' : (record?.ok === false ? 'FAILED' : '-'),
      attempts: Number.isFinite(record?.attempts) ? String(record.attempts) : '-',
      resumeRetries: Number.isFinite(record?.resume_retries) ? String(record.resume_retries) : '-',
      tokens: Number.isFinite(record?.cumulative_total_tokens) ? formatTokenCount(record.cumulative_total_tokens) : '-',
      changedFiles,
      outOfScope,
      reportSource,
      reportPath: fsSync.existsSync(path.join(runsDir, `${taskId}-report.md`)) ? `runs/${taskId}-report.md` : '-',
    };
  });

  const tokenValues = Object.values(sessions)
    .map((record) => (record && typeof record === 'object' ? record.cumulative_total_tokens : undefined))
    .filter((value) => Number.isFinite(value));
  const totalTokens = tokenValues.length > 0
    ? formatTokenCount(tokenValues.reduce((sum, value) => sum + value, 0))
    : '-';
  const modeText = state?.mode && state.mode !== mode ? `${mode}（最近一次运行模式：${state.mode}）` : mode;
  const startedAt = state?.startedAt || '-';
  const finishedAt = state?.finishedAt || (run ? generatedAt : '-');
  // 自动生成发生在 finalizePipeline 之前，内存态尚未落定终态，用最终裁决回填。
  const runStatus = run
    ? (verdict === 'TASKS_ONLY_PASSED' ? 'PASSED' : verdict)
    : (state?.status || verdict);
  const diffStat = await getGitDiffStatSafe(workDir || state?.workDir || '');
  const hints = await extractReportVerificationHints(runsDir, taskIds);

  const alerts = rows.flatMap((row) => {
    const items = [];
    if (row.reportSource === 'fallback') {
      items.push(`- ⚠️ 任务 ${row.taskId} 的报告由兜底生成（report_source=fallback），内容需人工复核：${row.reportPath === '-' ? 'runs/ 下未找到报告' : row.reportPath}`);
    }
    if (row.outOfScope && row.outOfScope.length > 0) {
      items.push(`- ⚠️ 任务 ${row.taskId} 存在越界改动（${row.outOfScope.length} 个）：${row.outOfScope.map((item) => `\`${item}\``).join('、')}（详见 runs/sessions.json）`);
    }
    return items;
  });

  const verifySection = verify.status
    ? [
      `- 验收状态：${verify.status}`,
      `- 验收结论：${verify.conclusion}`,
      '- AC 摘要：',
      ...(verify.acLines.length > 0
        ? verify.acLines.map((line) => `  - ${line}`)
        : ['  - 04-verify.md 未列出 AC 摘要']),
    ]
    : [
      '- 验收状态：未执行独立验收 / 暂无 04-verify.md',
      '- 验收结论：未执行独立验收 / 暂无 04-verify.md',
      '- AC 摘要：未执行独立验收 / 暂无 04-verify.md',
    ];

  const changedSection = rows.length > 0
    ? rows.map((row) => {
      const files = row.changedFiles && row.changedFiles.length > 0
        ? row.changedFiles.map((item) => `\`${item}\``).join('、')
        : '-';
      const count = row.changedFiles ? row.changedFiles.length : '-';
      return `- ${row.taskId}（${count} 个）：${files}`;
    })
    : ['- 未找到子任务记录，暂无改动文件清单'];

  const gitBlock = diffStat === null
    ? ['当前工作区非 Git 仓库或暂无可对比变更']
    : (diffStat ? ['```text', diffStat, '```'] : ['暂无未提交的代码变更']);

  const hintsSection = hints.length > 0
    ? hints.flatMap((hint) => [`#### ${hint.taskId}`, ...hint.lines, ''])
    : [
      '未在 `runs/Txx-report.md` 中找到可提取的验证命令或自测结果，建议按以下清单人工核查：',
      '- 阅读 `04-verify.md` 与 `runs/*-report.md` 确认验收结论与遗留风险',
      '- 按 `tasks/Txx.md` 中「自测命令」逐条复跑',
      '- 执行 `node --check server.mjs` 与 `node --test tests/server.test.mjs` 验证本次变更',
    ];

  const content = [
    '---',
    'status: COMPLETED',
    `req_dir: ${reqDir}`,
    `mode: ${mode}`,
    `verdict: ${verdict}`,
    `generated_at: ${generatedAt}`,
    '---',
    '',
    `# ${reqDir} 任务完成说明`,
    '',
    ...(state?.runId ? [`> 最近一次流水线运行：\`${state.runId}\``, ''] : []),
    '## 1. 需求概述',
    '',
    `- 需求目录：\`.workflow/reqs/${reqDir}\``,
    `- PRD 标题：${prd.title}`,
    `- 目标摘要：${prd.overview}`,
    '',
    '## 2. 执行总览',
    '',
    '| 项目 | 值 |',
    '| --- | --- |',
    `| 流水线模式 | ${modeText} |`,
    `| 运行状态 | ${runStatus} |`,
    `| 开始时间 | ${state?.startedAt || '-'} |`,
    `| 结束时间 | ${finishedAt} |`,
    `| 总耗时 | ${formatDuration(startedAt, finishedAt)} |`,
    `| 返工轮次 | ${Number.isFinite(state?.reworkRound) ? state.reworkRound : '-'} |`,
    `| 独立验收次数 | ${Number.isFinite(state?.verifyingCount) ? state.verifyingCount : '-'} |`,
    `| 累计 Token | ${totalTokens} |`,
    '',
    '## 3. 子任务完成清单',
    '',
    '| 任务编号 | 状态 | 尝试次数 | 续接次数 | Token | 改动文件数 | 越界告警 | 报告路径 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...(rows.length > 0
      ? rows.map((row) => `| ${row.taskId} | ${row.status} | ${row.attempts} | ${row.resumeRetries} | ${row.tokens} | ${row.changedFiles ? row.changedFiles.length : '-'} | ${row.outOfScope ? (row.outOfScope.length > 0 ? `⚠️ ${row.outOfScope.length}` : '无') : '-'} | ${row.reportPath} |`)
      : ['| - | - | - | - | - | - | - | - |']),
    '',
    '## 4. 代码变更摘要',
    '',
    '### 4.1 各任务改动文件',
    '',
    ...changedSection,
    '',
    '### 4.2 Git 变更统计（`git diff --ignore-cr-at-eol --stat`）',
    '',
    ...gitBlock,
    '',
    '## 5. 验收结论与遗留事项',
    '',
    ...verifySection,
    '',
    '### 5.1 遗留事项与告警',
    '',
    ...(alerts.length > 0 ? alerts : ['- 无']),
    '',
    '## 6. 使用与验证指引',
    '',
    '### 6.1 各子任务自测记录',
    '',
    ...hintsSection,
    '',
    '### 6.2 复现核查',
    '',
    ...(diffStat
      ? ['1. `git diff --ignore-cr-at-eol` 复核未提交改动', '2. 按上面各任务的自测命令逐条复跑']
      : ['1. 按上面各任务的自测命令逐条复跑', '2. 重点核对 `04-verify.md` 的 AC 结论与 §5 告警']),
    '',
  ].join('\n');

  await writeFileAtomic(path.join(root, SUMMARY_FILE_NAME), content);
  return {
    file: SUMMARY_FILE_NAME,
    path: `.workflow/reqs/${reqDir}/${SUMMARY_FILE_NAME}`,
    generatedAt,
    content,
  };
}

async function generateSummarySafely(run, verdict) {
  try {
    const summary = await generateRequirementSummary({
      workDir: run.workDir,
      reqDir: run.reqDir,
      reqRoot: run.reqRoot,
      mode: run.mode,
      verdict,
      run,
    });
    pushPipelineEvent(run, {
      kind: 'summary_generated',
      level: 'info',
      text: `已生成 ${summary.path}（verdict=${verdict}）`,
    });
  } catch (err) {
    pushPipelineEvent(run, {
      kind: 'summary_error',
      level: 'warn',
      text: `05-summary.md 生成失败：${err?.message || err}`,
    });
  }
}



export {
  readFrontmatter,
  parseStatus,
  parsePrdTitle,
  readRequirementRow,
  scanRequirementsNative,
  scanSingleRequirementNative,
  checkPrdGateNative,
  listRequirementDetails,
  oneLine,
  stripFrontmatter,
  formatDuration,
  formatTokenCount,
  extractPrdOverview,
  extractVerifySummary,
  extractReportVerificationHints,
  readPipelineStateFileSafe,
  generateRequirementSummary,
  generateSummarySafely,
};
