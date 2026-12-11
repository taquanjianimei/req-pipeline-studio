import fs from 'node:fs/promises';
import { saveConfig } from '../config/store.mjs';
import { parseLastJsonLine } from '../infra/process.mjs';
import { isDirectorySync, isSamePath } from '../infra/fs-safe.mjs';
import { getGitBranchLight } from '../workspace/git.mjs';
import fsSync from 'node:fs';
import path from 'node:path';
import { SCRIPTS } from '../config/constants.mjs';
import { isRegisteredWorkspace, loadConfig } from '../config/store.mjs';
import {
  normalizeTaskOverride,
  readReqConfig,
  resolveEffectiveTaskDsh,
  toEffectiveDshView,
  validateReqConfig,
  writeReqConfigAtomic,
} from '../config/req-config.mjs';
import { assertLocalWriteRequest, readJsonBody, sendJson } from '../infra/http.mjs';
import { isSafeReqDirName, isSafeTaskId, resolveInside, writeFileAtomic } from '../infra/fs-safe.mjs';
import { runProcess } from '../infra/process.mjs';
import { getGitSummary, getGitUnifiedDiff } from '../workspace/git.mjs';
import {
  checkPrdGateNative,
  generateRequirementSummary,
  listRequirementDetails,
  scanRequirementsNative,
  scanSingleRequirementNative,
} from '../workspace/requirements.mjs';
import { parseTaskSpecMetadata } from '../orchestrator/dag.mjs';
import { defaultRuntime } from '../orchestrator/runtime.mjs';
import { runVerificationCommands } from '../orchestrator/verify-runner.mjs';
import { listWorkspaceSnapshots, rollbackWorkspaceSnapshot } from '../self-heal/snapshot.mjs';

// 面板外传入的命令串支持简单引号，避免 Windows 路径与参数被空格截断。
function tokenizeCommandLine(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (const ch of String(input)) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) tokens.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) throw new Error('命令引号未闭合');
  if (started) tokens.push(current);
  return tokens;
}

const { getActivePipelineForWorkspace } = defaultRuntime;

export async function handleReqRoutes(req, res, url) {
  const { pathname } = url;
  if (req.method === 'GET' && pathname === '/api/reqs') {
    const workDir = url.searchParams.get('workDir');
    if (!workDir || !isDirectorySync(workDir)) {
      return sendJson(res, 400, { ok: false, error: '无效的 workDir' });
    }
    const resolvedWorkDir = path.resolve(workDir);
    const [cfg, git, requirements] = await Promise.all([
      loadConfig(),
      getGitBranchLight(resolvedWorkDir),
      scanRequirementsNative(resolvedWorkDir),
    ]);
    if (!isSamePath(cfg.activeWorkspace, resolvedWorkDir)) {
      cfg.activeWorkspace = resolvedWorkDir;
      await saveConfig(cfg);
    }

    return sendJson(res, 200, { ok: true, workDir: resolvedWorkDir, git, requirements });
  }

  if (req.method === 'POST' && pathname === '/api/reqs/init') {
    const body = await readJsonBody(req);
    const { workDir, reqDir, title, createBranch, worktreePath } = body;
    if (typeof workDir !== 'string' || !isDirectorySync(workDir)) {
      return sendJson(res, 400, { ok: false, error: '无效的工作区目录' });
    }
    const trimmedReqDir = typeof reqDir === 'string' ? reqDir.trim() : '';
    if (!isSafeReqDirName(trimmedReqDir)) {
      return sendJson(res, 400, { ok: false, error: '需求目录名仅支持字母、数字、点、下划线、短横线（如 REQ-001-user-auth）' });
    }
    const trimmedTitle = typeof title === 'string' ? title.trim() : '';
    if (trimmedTitle.length < 1 || trimmedTitle.length > 100) {
      return sendJson(res, 400, { ok: false, error: '需求名称为必填项（1~100字符）' });
    }
    let trimmedWorktree = '';
    if (worktreePath !== undefined && worktreePath !== null) {
      if (typeof worktreePath !== 'string' || /[\x00-\x1f\x7f]/.test(worktreePath)) {
        return sendJson(res, 400, { ok: false, error: 'Worktree 目录参数非法' });
      }
      trimmedWorktree = worktreePath.trim();
      if (worktreePath.length > 0 && trimmedWorktree.length === 0) {
        return sendJson(res, 400, { ok: false, error: 'Worktree 目录参数非法' });
      }
    }
    const reqConfig = validateReqConfig(body.advancedConfig || {});

    const resolvedWorkDir = path.resolve(workDir);
    const targetWorkDir = trimmedWorktree ? path.resolve(resolvedWorkDir, trimmedWorktree) : resolvedWorkDir;
    let existingEntries = [];
    try {
      const reqsRoot = resolveInside(targetWorkDir, path.join('.workflow', 'reqs'));
      existingEntries = await fs.readdir(reqsRoot, { withFileTypes: true });
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
    }
    const duplicate = existingEntries.some(
      (ent) => ent.isDirectory() && ent.name.toLowerCase() === trimmedReqDir.toLowerCase(),
    );
    if (duplicate) {
      return sendJson(res, 409, { ok: false, error: '该需求目录已存在（忽略大小写）' });
    }
    const cfg = await loadConfig();
    if (!isRegisteredWorkspace(cfg, resolvedWorkDir)) {
      return sendJson(res, 403, { ok: false, error: '工作区未在配置中注册' });
    }

    const args = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', SCRIPTS.init,
      '-WorkDir', resolvedWorkDir,
      '-ReqDir', trimmedReqDir,
      '-Title', trimmedTitle,
    ];
    if (trimmedWorktree) {
      args.push('-WorktreePath', trimmedWorktree);
    } else if (createBranch) {
      args.push('-CreateBranch');
    }
    const resProc = await runProcess('pwsh', args, { timeoutMs: 30000 });
    const parsed = parseLastJsonLine(resProc.stdout);
    if (resProc.code !== 0 || !parsed?.ok) {
      return sendJson(res, 400, {
        ok: false,
        error: parsed?.error || resProc.stderr.trim() || resProc.stdout.trim() || '初始化失败',
      });
    }
    const targetWorkDirResolved = parsed.work_dir || targetWorkDir;
    const targetReqRoot = resolveInside(
      path.join(targetWorkDirResolved, '.workflow', 'reqs'),
      parsed.req_dir || trimmedReqDir,
    );
    await writeReqConfigAtomic(targetReqRoot, reqConfig);
    const requirement = await scanSingleRequirementNative(
      targetWorkDirResolved,
      parsed.req_dir || trimmedReqDir,
    );
    return sendJson(res, 200, { ...parsed, reqConfig, requirement });
  }

  if (req.method === 'GET' && pathname === '/api/reqs/detail') {
    const workDir = url.searchParams.get('workDir');
    const reqDir = url.searchParams.get('reqDir');
    if (!workDir || !reqDir) return sendJson(res, 400, { ok: false, error: '缺少参数' });
    if (!isDirectorySync(workDir) || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法参数' });
    }
    const cfg = await loadConfig();
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: '工作区未在配置中注册' });
    }
    const detail = await listRequirementDetails(workDir, reqDir);
    const git = await getGitSummary(workDir);
    return sendJson(res, 200, { ok: true, ...detail, git });
  }

  if (req.method === 'PUT' && pathname === '/api/reqs/config') {
    const body = await readJsonBody(req);
    const { workDir, reqDir } = body;
    if (typeof workDir !== 'string' || !workDir.trim() || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '缺少或非法参数' });
    }
    const cfg = await loadConfig();
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: '工作区未在配置中注册' });
    }
    const reqRoot = resolveInside(path.join(path.resolve(workDir), '.workflow', 'reqs'), reqDir);
    let reqStat;
    try {
      reqStat = await fs.stat(reqRoot);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
      }
      throw err;
    }
    if (!reqStat.isDirectory()) {
      return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
    }
    const configInput = body.config !== undefined
      ? body.config
      : (body.advancedConfig !== undefined
        ? body.advancedConfig
        : {
          agyModel: body.agyModel,
          agyEffort: body.agyEffort,
          dshProvider: body.dshProvider,
          dshModel: body.dshModel,
          dshEffort: body.dshEffort,
          dshIdleTimeoutSeconds: body.dshIdleTimeoutSeconds,
          dshHardTimeoutSeconds: body.dshHardTimeoutSeconds,
          dshMaxResumeRetries: body.dshMaxResumeRetries,
          agyTimeoutMinutes: body.agyTimeoutMinutes,
          agyMaxRetries: body.agyMaxRetries,
          taskOverrides: body.taskOverrides,
          autoSelfHeal: body.autoSelfHeal,
        });
    if (!configInput || typeof configInput !== 'object' || Array.isArray(configInput)) {
      return sendJson(res, 400, { ok: false, error: 'advancedConfig 必须是对象' });
    }
    // 旧版前端不会提交任务级字段，缺省时保留文件里已有的值，显式传 {} 才清空。
    const existing = await readReqConfig(reqRoot);
    const reqConfig = await writeReqConfigAtomic(reqRoot, validateReqConfig({
      ...configInput,
      taskOverrides: configInput.taskOverrides !== undefined ? configInput.taskOverrides : existing.taskOverrides,
      autoSelfHeal: configInput.autoSelfHeal !== undefined ? configInput.autoSelfHeal : existing.autoSelfHeal,
    }));
    return sendJson(res, 200, { ok: true, reqDir, reqConfig });
  }

  if (req.method === 'POST' && pathname === '/api/reqs/generate-summary') {
    const body = await readJsonBody(req);
    const rawWorkDir = typeof body.workDir === 'string' ? body.workDir.trim() : '';
    const reqDir = body.reqDir;
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    const cfg = await loadConfig();
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    let reqRoot;
    try {
      reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    } catch {
      return sendJson(res, 400, { ok: false, error: `非法的 reqDir: ${reqDir}` });
    }
    let reqStat;
    try {
      reqStat = await fs.stat(reqRoot);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
      }
      throw err;
    }
    if (!reqStat.isDirectory()) {
      return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
    }
    const summary = await generateRequirementSummary({
      workDir,
      reqDir,
      reqRoot,
      mode: 'manual',
      verdict: 'MANUAL',
      run: null,
    });
    return sendJson(res, 200, {
      ok: true,
      file: summary.file,
      path: summary.path,
      generatedAt: summary.generatedAt,
      content: summary.content,
    });
  }

  if (req.method === 'GET' && pathname === '/api/reqs/file') {
    const workDir = url.searchParams.get('workDir');
    const reqDir = url.searchParams.get('reqDir');
    const relPath = url.searchParams.get('relPath');
    if (!workDir || !isSafeReqDirName(reqDir) || !relPath) {
      return sendJson(res, 400, { ok: false, error: '缺少或非法参数' });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    const full = resolveInside(reqRoot, relPath);
    if (!fsSync.existsSync(full)) {
      return sendJson(res, 200, { ok: true, exists: false, content: '', relPath });
    }
    const stat = await fs.stat(full);
    if (stat.size > 2 * 1024 * 1024) {
      // For huge jsonl files, return tail 200KB
      const fd = await fs.open(full, 'r');
      const len = 200 * 1024;
      const buf = Buffer.alloc(len);
      await fd.read(buf, 0, len, stat.size - len);
      await fd.close();
      return sendJson(res, 200, { ok: true, exists: true, truncated: true, size: stat.size, content: buf.toString('utf8'), relPath });
    }
    const content = await fs.readFile(full, 'utf8');
    return sendJson(res, 200, { ok: true, exists: true, truncated: false, size: stat.size, content, relPath });
  }

  if (req.method === 'PUT' && pathname === '/api/reqs/file') {
    const body = await readJsonBody(req);
    const { workDir, reqDir, relPath, content } = body;
    if (!workDir || !isSafeReqDirName(reqDir) || !relPath || typeof content !== 'string') {
      return sendJson(res, 400, { ok: false, error: '缺少或非法参数' });
    }
    if (!relPath.endsWith('.md')) {
      return sendJson(res, 400, { ok: false, error: '仅允许编辑 .md 文档文件' });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    const full = resolveInside(reqRoot, relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
    return sendJson(res, 200, { ok: true, relPath });
  }

  if (req.method === 'POST' && pathname === '/api/reqs/toggle-prd-status') {
    const body = await readJsonBody(req);
    const { workDir, reqDir, targetStatus } = body;
    if (!workDir || !isSafeReqDirName(reqDir) || !['DRAFT', 'READY'].includes(targetStatus)) {
      return sendJson(res, 400, { ok: false, error: '非法参数' });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    const prdFull = resolveInside(reqRoot, '02-prd.md');
    if (!fsSync.existsSync(prdFull)) {
      return sendJson(res, 404, { ok: false, error: '02-prd.md 不存在' });
    }
    let raw = await fs.readFile(prdFull, 'utf8');
    if (/^---\r?\n[\s\S]*?\r?\n---/.test(raw)) {
      raw = raw.replace(/(^---\r?\n[\s\S]*?^\s*status\s*:\s*)([A-Za-z0-9_-]+)/m, `$1${targetStatus}`);
    } else {
      raw = `---\nstatus: ${targetStatus}\nreq_id: ${reqDir}\n---\n\n` + raw;
    }
    await fs.writeFile(prdFull, raw, 'utf8');
    const detail = await listRequirementDetails(workDir, reqDir);
    return sendJson(res, 200, { ok: true, prdGate: detail.prdGate, content: raw });
  }

  if (req.method === 'POST' && pathname === '/api/reqs/create-task') {
    const body = await readJsonBody(req);
    const { workDir, reqDir, taskId, title, allowedFiles, acIds } = body;
    if (!workDir || !isSafeReqDirName(reqDir) || !isSafeTaskId(taskId)) {
      return sendJson(res, 400, { ok: false, error: '非法的 reqDir 或 taskId（示例: T01）' });
    }
    const cfg = await loadConfig();
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    // 先校验模型覆盖再写任务书，非法参数不留下半成品文件。
    const reqConfig = await readReqConfig(reqRoot);
    const taskOverride = normalizeTaskOverride({
      dshProvider: body.dshProvider,
      dshModel: body.dshModel,
      dshEffort: body.dshEffort,
    }, reqConfig.dshProvider || 'compc');
    const taskFull = resolveInside(reqRoot, path.join('tasks', `${taskId}.md`));
    await fs.mkdir(path.dirname(taskFull), { recursive: true });
    const allowLines = (allowedFiles || '')
      .split(/\r?\n|,/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => `  * \`${s}\``)
      .join('\n') || '  * `src/...`';
    const md = `# 子任务 ${taskId}：${title || taskId}

* **所属需求**：${reqDir}
* **关联验收标准**：${acIds || 'AC-01'}

## 1. 执行目标

（填写本子任务在 10 分钟内可完成的具体模块/改动目标。）

## 2. 文件范围约束

* **允许修改的文件**：
${allowLines}
* **禁止修改的范围**：
  * 禁止改动与本任务无关的业务模块
  * 禁止修改 \`.workflow/reqs/\` 下的规划与验收文档（仅写 \`runs/${taskId}-report.md\`）
  * 禁止执行全局安装或 \`git commit\` / \`git push\`

## 3. 接口与数据结构约定

（补充关键接口签名、字段约束或安全校验要求。）

## 4. 局部自测命令

\`\`\`powershell
# 填写本任务自测命令
\`\`\`

完成后，请将修改文件清单、改动摘要和自测输出写入 \`.workflow/reqs/${reqDir}/runs/${taskId}-report.md\`。
`;
    await fs.writeFile(taskFull, md, 'utf8');
    if (Object.keys(taskOverride).length > 0) {
      await writeReqConfigAtomic(reqRoot, {
        ...reqConfig,
        taskOverrides: { ...reqConfig.taskOverrides, [taskId]: taskOverride },
      });
    }
    return sendJson(res, 200, { ok: true, relPath: `tasks/${taskId}.md`, content: md });
  }

  if (req.method === 'PUT' && pathname === '/api/reqs/task-config') {
    const body = await readJsonBody(req);
    const { workDir, reqDir, taskId } = body;
    if (!workDir || !isSafeReqDirName(reqDir) || !isSafeTaskId(taskId)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir、reqDir 或 taskId（示例: T01）' });
    }
    const cfg = await loadConfig();
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqRoot = resolveInside(path.join(path.resolve(workDir), '.workflow', 'reqs'), reqDir);
    let reqStat;
    try {
      reqStat = await fs.stat(reqRoot);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
      }
      throw err;
    }
    if (!reqStat.isDirectory()) {
      return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
    }
    if (getActivePipelineForWorkspace(workDir)) {
      return sendJson(res, 409, { ok: false, error: '该工作区已有流水线在运行，请等待结束或先终止' });
    }
    const reqConfig = await readReqConfig(reqRoot);
    const taskOverride = normalizeTaskOverride({
      dshProvider: body.dshProvider,
      dshModel: body.dshModel,
      dshEffort: body.dshEffort,
    }, reqConfig.dshProvider || 'compc');
    const taskOverrides = { ...reqConfig.taskOverrides };
    if (Object.keys(taskOverride).length > 0) taskOverrides[taskId] = taskOverride;
    else delete taskOverrides[taskId];
    const saved = await writeReqConfigAtomic(reqRoot, { ...reqConfig, taskOverrides });
    const effectiveDsh = resolveEffectiveTaskDsh(saved, taskId);
    return sendJson(res, 200, {
      ok: true,
      reqDir,
      taskId,
      taskOverride: saved.taskOverrides[taskId] || null,
      effectiveDsh: toEffectiveDshView(effectiveDsh),
      reqConfig: saved,
    });
  }


  if (req.method === 'GET' && pathname === '/api/reqs/git-diff') {
    const workDir = url.searchParams.get('workDir') || '';
    const cfg = await loadConfig();
    if (!isRegisteredWorkspace(cfg, workDir)) {
      return sendJson(res, 403, { ok: false, error: '未注册或无效的工作区目录' });
    }
    const diff = await getGitUnifiedDiff(workDir);
    return sendJson(res, 200, { ok: true, ...diff });
  }

  if (req.method === 'GET' && pathname === '/api/reqs/self-heal-snapshots') {
    const rawWorkDir = url.searchParams.get('workDir');
    const reqDir = url.searchParams.get('reqDir');
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(await loadConfig(), workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    const snapshots = await listWorkspaceSnapshots({ runsDir: path.join(reqRoot, 'runs') });
    return sendJson(res, 200, { ok: true, snapshots });
  }

  if (req.method === 'POST' && pathname === '/api/reqs/self-heal-rollback') {
    const body = await readJsonBody(req);
    const rawWorkDir = typeof body.workDir === 'string' ? body.workDir.trim() : '';
    const reqDir = body.reqDir;
    const snapshotId = typeof body.snapshotId === 'string' ? body.snapshotId : '';
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(snapshotId)) {
      return sendJson(res, 400, { ok: false, error: '非法的 snapshotId' });
    }
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(await loadConfig(), workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    try {
      const result = await rollbackWorkspaceSnapshot({
        workDir,
        runsDir: path.join(reqRoot, 'runs'),
        snapshotId,
      });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return sendJson(res, 404, { ok: false, error: '快照不存在或已被清理' });
      }
      return sendJson(res, 500, { ok: false, error: `回滚失败：${err?.message || err}` });
    }
  }

  // 面板外 CLI（bin/reqp.mjs）回填产物：报告写 runs/<taskId>-report.md，交接文档写白名单文件。
  if (req.method === 'POST' && pathname === '/api/reqs/task-attach') {
    const body = await readJsonBody(req);
    const { workDir: rawWorkDir, reqDir, taskId } = body;
    const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim() : 'report';
    const content = typeof body.content === 'string' ? body.content : '';
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    const handoffTargets = {
      research: '01-research.md',
      prd: '02-prd.md',
      plan: '03-plan.md',
      verify: '04-verify.md',
    };
    if (target !== 'report' && !handoffTargets[target]) {
      return sendJson(res, 400, { ok: false, error: '非法的 target（可选 report/research/prd/plan/verify）' });
    }
    if (!content.trim()) {
      return sendJson(res, 400, { ok: false, error: 'content 不能为空' });
    }
    if (target === 'report' && !isSafeTaskId(taskId)) {
      return sendJson(res, 400, { ok: false, error: '非法的 taskId（示例: T01）' });
    }
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(await loadConfig(), workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    const reqStat = await fs.stat(reqRoot).catch(() => null);
    if (!reqStat || !reqStat.isDirectory()) {
      return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
    }
    let relPath;
    try {
      relPath = target === 'report' ? path.join('runs', `${taskId}-report.md`) : handoffTargets[target];
      const full = resolveInside(reqRoot, relPath);
      await writeFileAtomic(full, content.endsWith('\n') ? content : `${content}\n`);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `写入失败：${err?.message || err}` });
    }
    let sessionsUpdated = false;
    if (target === 'report' && body.markPassed !== false) {
      const sessionsPath = resolveInside(reqRoot, path.join('runs', 'sessions.json'));
      let sessions = {};
      try {
        const parsed = JSON.parse(await fs.readFile(sessionsPath, 'utf8'));
        sessions = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        sessions = {};
      }
      const existing = sessions[taskId] && typeof sessions[taskId] === 'object' ? sessions[taskId] : {};
      sessions[taskId] = {
        ...existing,
        ok: true,
        report_source: 'attached',
        report_file: relPath.replace(/\\/g, '/'),
        updated_at: new Date().toISOString(),
      };
      await writeFileAtomic(sessionsPath, JSON.stringify(sessions, null, 2));
      sessionsUpdated = true;
    }
    return sendJson(res, 200, {
      ok: true,
      relPath: relPath.replace(/\\/g, '/'),
      sessionsUpdated,
    });
  }

  if (req.method === 'POST' && pathname === '/api/reqs/verify-run') {
    const body = await readJsonBody(req);
    const { workDir: rawWorkDir, reqDir, taskId } = body;
    if (!rawWorkDir || !isSafeReqDirName(reqDir)) {
      return sendJson(res, 400, { ok: false, error: '非法的 workDir 或 reqDir' });
    }
    if (taskId !== undefined && taskId !== null && taskId !== '' && !isSafeTaskId(taskId)) {
      return sendJson(res, 400, { ok: false, error: '非法的 taskId（示例: T01）' });
    }
    const extraCommands = Array.isArray(body.extraCommands)
      ? body.extraCommands.filter((item) => (
        (typeof item === 'string' && item.trim())
        || (item && typeof item === 'object' && Array.isArray(item.argv))
      )).slice(0, 10)
      : [];
    if (body.extraCommands !== undefined && !Array.isArray(body.extraCommands)) {
      return sendJson(res, 400, { ok: false, error: 'extraCommands 必须是字符串数组' });
    }
    let normalizedExtraCommands;
    try {
      normalizedExtraCommands = extraCommands.map((item) => {
        if (typeof item === 'string') {
          const argv = tokenizeCommandLine(item);
          if (argv.length === 0) throw new Error('命令为空');
          return { argv };
        }
        if (item && typeof item === 'object' && Array.isArray(item.argv)) {
          return item;
        }
        throw new Error('命令既不是字符串也不是 argv 数组');
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `非法的 extraCommands：${err?.message || err}` });
    }
    const workDir = path.resolve(rawWorkDir);
    if (!isRegisteredWorkspace(await loadConfig(), workDir)) {
      return sendJson(res, 403, { ok: false, error: `工作区未在面板注册: ${workDir}` });
    }
    const reqRoot = resolveInside(path.join(workDir, '.workflow', 'reqs'), reqDir);
    const reqStat = await fs.stat(reqRoot).catch(() => null);
    if (!reqStat || !reqStat.isDirectory()) {
      return sendJson(res, 404, { ok: false, error: '需求目录不存在' });
    }
    const tasksDir = path.join(reqRoot, 'tasks');
    const taskSpecs = [];
    const entries = await fs.readdir(tasksDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const id = entry.name.slice(0, -3);
      if (!isSafeTaskId(id) || (taskId && id !== taskId)) continue;
      const text = await fs.readFile(path.join(tasksDir, entry.name), 'utf8').catch(() => '');
      if (text) taskSpecs.push(parseTaskSpecMetadata(id, text, null));
    }
    if (taskId && taskSpecs.length === 0) {
      return sendJson(res, 404, { ok: false, error: `任务书不存在: tasks/${taskId}.md` });
    }
    try {
      const evidence = await runVerificationCommands({
        workDir,
        reqRoot,
        taskSpecs,
        extraCommands: normalizedExtraCommands,
      });
      return sendJson(res, 200, {
        ok: evidence.commandsStatus !== 'FAILED',
        ...evidence,
        evidencePath: 'runs/verify-evidence.json',
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `验收命令执行失败：${err?.message || err}` });
    }
  }

  return false;
}
