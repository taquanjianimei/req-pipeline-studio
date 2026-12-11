import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'req-panel-test-'));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.PIPELINE_PANEL_CONFIG = path.join(tempRoot, 'panel-config.json');

const {
  createAppServer,
  isSafeReqDirName,
  scanRequirementsNative,
  scanSingleRequirementNative,
  checkPrdGateNative,
  getGitBranchLight,
  isRegisteredWorkspace,
  parseAgyStreamLine,
  spawnAgyProcess,
  validateAgyOptions,
  killProcessTree,
  normalizeDshTimeouts,
  resolveEffectiveTaskDsh,
  processResumeCheckpointOnStartup,
  performGracefulShutdown,
} = await import('../server.mjs');

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
});

// fetch 规范禁止访问的部分端口；监听 0 随机分配时可能命中，命中后重试换端口。
const FETCH_BLOCKED_PORTS = new Set([6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);

async function startServer(options = {}) {
  const server = createAppServer(options);
  for (let attempt = 0; ; attempt += 1) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    if (!FETCH_BLOCKED_PORTS.has(port) || attempt >= 20) {
      return {
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        rawServer: server,
        async close() {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        },
      };
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

async function requestJson(baseUrl, urlPath, options) {
  let res;
  let lastError;
  // 偶发的瞬时网络错误（如 Windows 上 undici 的 bad port/ECONNRESET）重试一次，真实服务错误仍会第二次暴露
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      res = await fetch(`${baseUrl}${urlPath}`, options);
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  if (lastError) {
    const cause = lastError?.cause;
    throw new Error(
      `请求 ${urlPath} 失败：${lastError?.message || lastError}（cause: ${cause?.code || cause?.message || cause || '-'}）`,
      { cause: lastError },
    );
  }
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    // 非 JSON 响应保留原文，便于定位失败
  }
  return { status: res.status, body };
}

async function rawRequest(baseUrl, { method = 'GET', path: urlPath = '/', headers = {}, body = '' }) {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      method,
      path: urlPath,
      headers,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let parsed = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // 非 JSON 响应保留原文
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function makeWorkspace(prefix) {
  const dir = await fs.mkdtemp(path.join(tempRoot, prefix));
  await fs.mkdir(path.join(dir, '.workflow', 'reqs'), { recursive: true });
  return dir;
}

async function writeReqFile(workspace, reqDir, relPath, content) {
  const full = path.join(workspace, '.workflow', 'reqs', reqDir, relPath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
  return full;
}

test('AC-07: GET /api/reqs 原生扫描 15 个需求，响应足够快、不依赖 pwsh 且按更新时间倒序', async () => {
  const workspace = await makeWorkspace('perf-');
  const reqsRoot = path.join(workspace, '.workflow', 'reqs');
  const baseTime = Date.parse('2026-01-01T00:00:00.000Z');
  const expectedOrder = [];
  for (let i = 1; i <= 15; i += 1) {
    const name = `REQ-${String(i).padStart(3, '0')}-perf`;
    const reqRoot = path.join(reqsRoot, name);
    await fs.mkdir(reqRoot);
    const stamp = new Date(baseTime + i * 60_000);
    await fs.utimes(reqRoot, stamp, stamp);
    expectedOrder.unshift(name);
  }

  const server = await startServer();
  const originalPath = process.env.PATH;
  try {
    const url = `/api/reqs?workDir=${encodeURIComponent(workspace)}`;
    // 预热配置写入与文件缓存，计时只覆盖稳定后的第二次请求
    const warmup = await requestJson(server.baseUrl, url);
    assert.equal(warmup.status, 200);

    process.env.PATH = 'C:\\Windows\\System32';
    const startedAt = performance.now();
    const { status, body } = await requestJson(server.baseUrl, url);
    const elapsed = performance.now() - startedAt;

    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.requirements.length, 15);
    assert.deepEqual(body.requirements.map((row) => row.req_dir), expectedOrder);
    assert.deepEqual(body.git, { isGitRepo: false, branch: null });
    assert.ok(elapsed < 600, `GET /api/reqs 耗时 ${elapsed.toFixed(1)}ms，应在 600ms 内`);
    const timestamps = body.requirements.map((row) => Date.parse(row.updated_at));
    assert.deepEqual(timestamps, [...timestamps].sort((a, b) => b - a));
  } finally {
    process.env.PATH = originalPath;
    await server.close();
  }
});

test('AC-09: 原生扫描识别六种阶段、聚合任务统计并解析 PRD 门禁', async () => {
  const workspace = await makeWorkspace('scan-');

  await writeReqFile(workspace, 'REQ-001-init', '00-context.md', [
    '# 需求上下文',
    '',
    '* **需求目录**：REQ-001-init',
    '* **需求名称**：初始需求',
    '',
  ].join('\n'));

  await writeReqFile(workspace, 'REQ-002-draft', '02-prd.md', [
    '---',
    'status: DRAFT',
    '---',
    '',
    '# 需求规格说明书：草稿需求',
    '',
    '## In Scope',
    '- 必须实现登录',
    '',
    '## Out of Scope',
    '- 明确不做注册',
    '',
    '## 验收标准',
    '- AC-01 登录成功',
    '- AC-02 密码错误提示',
    '',
  ].join('\n'));

  await writeReqFile(workspace, 'REQ-003-ready', '02-prd.md', [
    '---',
    'status: READY',
    'title: 就绪需求',
    '---',
    '',
    '## In Scope',
    '- 必须实现登录',
    '',
    '## Out of Scope',
    '- 明确不做注册',
    '',
    '## 验收标准',
    '- AC-01 登录成功',
    '- AC-02 密码错误提示',
    '- AC-03 连续失败锁定',
    '- AC-02 重复引用应去重',
    '',
  ].join('\n'));

  await writeReqFile(workspace, 'REQ-004-progress', '02-prd.md', [
    '---',
    'status: READY',
    '---',
    '',
    '# 计划中需求',
    '',
  ].join('\n'));
  await writeReqFile(workspace, 'REQ-004-progress', '03-plan.md', '# 实施计划\n');

  await writeReqFile(workspace, 'REQ-005-passed', '04-verify.md', '---\nstatus: PASSED\n---\n\n# 验收通过\n');
  await writeReqFile(workspace, 'REQ-006-blocked', '04-verify.md', '---\nstatus: BLOCKED\n---\n\n# 验收阻塞\n');

  await writeReqFile(workspace, 'REQ-007-stats', 'tasks/T01.md', '# T01\n');
  await writeReqFile(workspace, 'REQ-007-stats', 'tasks/T02.md', '# T02\n');
  await writeReqFile(workspace, 'REQ-007-stats', 'tasks/T03.md', '# T03\n');
  await writeReqFile(workspace, 'REQ-007-stats', 'runs/sessions.json', JSON.stringify({
    T01: {
      ok: true,
      attempts: 1,
      cumulative_total_tokens: 1000,
      out_of_scope_files: ['a.js'],
      updated_at: '2026-01-02T00:00:00.000Z',
    },
    T02: {
      ok: false,
      last_exit_code: 0,
      timed_out: false,
      attempts: 2,
      cumulative_total_tokens: 500,
      out_of_scope_files: ['b.js', 'c.js'],
      updated_at: '2026-01-02T01:00:00.000Z',
    },
    T03: {
      ok: false,
      last_exit_code: 1,
      timed_out: false,
      attempts: 3,
      cumulative_total_tokens: 250,
      out_of_scope_files: [],
      updated_at: '2026-01-02T02:00:00.000Z',
    },
    T04: null,
  }, null, 2));

  await writeReqFile(workspace, 'REQ-008-template', '02-prd.md', '---\nstatus: READY\n---\n\n# <需求名称>\n');

  // 非法目录名与非目录项必须被跳过
  await writeReqFile(workspace, '.hidden', '02-prd.md', '---\nstatus: READY\n---\n');
  await writeReqFile(workspace, 'bad name', '02-prd.md', '---\nstatus: READY\n---\n');
  await fs.writeFile(path.join(workspace, '.workflow', 'reqs', 'REQ-999-file.md'), 'not a dir', 'utf8');

  const rows = await scanRequirementsNative(workspace);
  const byDir = Object.fromEntries(rows.map((row) => [row.req_dir, row]));

  assert.equal(rows.length, 8);
  assert.deepEqual(
    rows.map((row) => row.req_dir).filter((name) => !name.startsWith('REQ-')),
    [],
  );

  assert.equal(byDir['REQ-001-init'].stage, 'INIT');
  assert.equal(byDir['REQ-001-init'].title, '初始需求');
  assert.equal(byDir['REQ-001-init'].prd_status, '');
  assert.equal(byDir['REQ-001-init'].verify, '');
  assert.equal(byDir['REQ-001-init'].tasks, '0/0');

  assert.equal(byDir['REQ-002-draft'].stage, 'DRAFT');
  assert.equal(byDir['REQ-002-draft'].title, '草稿需求');
  assert.equal(byDir['REQ-002-draft'].prd_status, 'DRAFT');

  assert.equal(byDir['REQ-003-ready'].stage, 'READY');
  assert.equal(byDir['REQ-003-ready'].title, '就绪需求');
  assert.equal(byDir['REQ-003-ready'].prd_status, 'READY');

  assert.equal(byDir['REQ-004-progress'].stage, 'IN_PROGRESS');
  assert.equal(byDir['REQ-004-progress'].title, '计划中需求');

  assert.equal(byDir['REQ-005-passed'].stage, 'PASSED');
  assert.equal(byDir['REQ-005-passed'].verify, 'PASSED');
  assert.equal(byDir['REQ-006-blocked'].stage, 'BLOCKED');
  assert.equal(byDir['REQ-006-blocked'].verify, 'BLOCKED');

  assert.equal(byDir['REQ-007-stats'].stage, 'IN_PROGRESS');
  assert.equal(byDir['REQ-007-stats'].tasks, '2/3');
  assert.equal(byDir['REQ-007-stats'].attempts, 6);
  assert.equal(byDir['REQ-007-stats'].tokens, 1750);
  assert.equal(byDir['REQ-007-stats'].scope_warn, 3);

  const single = await scanSingleRequirementNative(workspace, 'REQ-003-ready');
  assert.equal(single.req_dir, 'REQ-003-ready');
  assert.equal(single.title, '就绪需求');
  assert.equal(single.stage, 'READY');

  const missingWorkspace = await fs.mkdtemp(path.join(tempRoot, 'empty-'));
  assert.deepEqual(await scanRequirementsNative(missingWorkspace), []);
  assert.equal(await scanSingleRequirementNative(missingWorkspace, 'REQ-001-none'), null);

  // 门禁：02-prd.md 缺失
  const missingGate = await checkPrdGateNative(workspace, 'REQ-001-init');
  assert.deepEqual(missingGate, {
    ready: false,
    status: '',
    ac_count: 0,
    ac_ids: [],
    issues: [`Missing 02-prd.md at ${path.join(workspace, '.workflow', 'reqs', 'REQ-001-init', '02-prd.md')}`],
  });

  // 门禁：DRAFT 状态 + AC 计数
  const draftGate = await checkPrdGateNative(workspace, 'REQ-002-draft');
  assert.equal(draftGate.ready, false);
  assert.equal(draftGate.status, 'DRAFT');
  assert.equal(draftGate.ac_count, 2);
  assert.deepEqual(draftGate.ac_ids, ['AC-01', 'AC-02']);
  assert.equal(draftGate.issues.length, 1);
  assert.match(draftGate.issues[0], /must be 'READY'/);

  // 门禁：READY 且结构完整、AC 去重排序
  const readyGate = await checkPrdGateNative(workspace, 'REQ-003-ready');
  assert.deepEqual(readyGate, {
    ready: true,
    status: 'READY',
    ac_count: 3,
    ac_ids: ['AC-01', 'AC-02', 'AC-03'],
    issues: [],
  });

  // 门禁：缺小节、缺 AC、残留模板占位符
  const templateGate = await checkPrdGateNative(workspace, 'REQ-008-template');
  assert.equal(templateGate.ready, false);
  assert.equal(templateGate.ac_count, 0);
  assert.equal(templateGate.issues.length, 4);
  assert.ok(templateGate.issues.some((issue) => issue.includes('In Scope')));
  assert.ok(templateGate.issues.some((issue) => issue.includes('Out of Scope')));
  assert.ok(templateGate.issues.some((issue) => issue.includes('No verifiable acceptance criteria')));
  assert.ok(templateGate.issues.some((issue) => issue.includes('unfilled template placeholders')));

  // 路径穿越在函数入口即被拒绝
  assert.equal(isSafeReqDirName('../outside'), false);
  assert.equal(isSafeReqDirName('..\\outside'), false);
  await assert.rejects(() => checkPrdGateNative(workspace, '../outside'), /Invalid reqDir/);
  await assert.rejects(() => scanSingleRequirementNative(workspace, '../outside'), /Invalid reqDir/);

  const gitLight = await getGitBranchLight(workspace);
  assert.deepEqual(gitLight, { isGitRepo: false, branch: null });

  const server = await startServer();
  try {
    const traversal = await requestJson(
      server.baseUrl,
      `/api/reqs/detail?workDir=${encodeURIComponent(workspace)}&reqDir=${encodeURIComponent('../outside')}`,
    );
    assert.equal(traversal.status, 400);
    assert.equal(traversal.body.ok, false);
  } finally {
    await server.close();
  }
});

test('AC-03: POST /api/reqs/init 校验入参并以 409 拒绝大小写不敏感重名', async () => {
  const workspace = await makeWorkspace('init-');
  const existingDir = path.join(workspace, '.workflow', 'reqs', 'REQ-001-demo');
  await fs.mkdir(existingDir, { recursive: true });
  const contextPath = path.join(existingDir, '00-context.md');
  await fs.writeFile(contextPath, 'ORIGINAL-CONTEXT', 'utf8');
  const notDirPath = path.join(workspace, 'not-a-dir.txt');
  await fs.writeFile(notDirPath, 'x', 'utf8');

  const server = await startServer();
  const post = (payload) => requestJson(server.baseUrl, '/api/reqs/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  try {
    const missingTitle = await post({ workDir: workspace, reqDir: 'REQ-002-new' });
    assert.equal(missingTitle.status, 400);
    assert.equal(missingTitle.body.error, '需求名称为必填项（1~100字符）');

    const blankTitle = await post({ workDir: workspace, reqDir: 'REQ-002-new', title: '   ' });
    assert.equal(blankTitle.status, 400);
    assert.equal(blankTitle.body.error, '需求名称为必填项（1~100字符）');

    const longTitle = await post({ workDir: workspace, reqDir: 'REQ-002-new', title: 'x'.repeat(101) });
    assert.equal(longTitle.status, 400);
    assert.equal(longTitle.body.error, '需求名称为必填项（1~100字符）');

    const traversalReqDir = await post({ workDir: workspace, reqDir: '../outside', title: '越界需求' });
    assert.equal(traversalReqDir.status, 400);

    const blankWorktree = await post({
      workDir: workspace,
      reqDir: 'REQ-003-new',
      title: '新需求',
      worktreePath: '   ',
    });
    assert.equal(blankWorktree.status, 400);

    const fileWorkDir = await post({ workDir: notDirPath, reqDir: 'REQ-004-new', title: '新需求' });
    assert.equal(fileWorkDir.status, 400);
    assert.equal(fileWorkDir.body.error, '无效的工作区目录');

    // 大小写不敏感重名：必须在 spawn 之前返回 409，且不得覆盖原文件
    const duplicate = await post({ workDir: workspace, reqDir: 'req-001-demo', title: '重复需求' });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(duplicate.body, { ok: false, error: '该需求目录已存在（忽略大小写）' });
    assert.equal(await fs.readFile(contextPath, 'utf8'), 'ORIGINAL-CONTEXT');
    assert.deepEqual(await fs.readdir(existingDir), ['00-context.md']);

    // 所有失败请求都不应创建新目录
    assert.deepEqual(await fs.readdir(path.join(workspace, '.workflow', 'reqs')), ['REQ-001-demo']);
  } finally {
    await server.close();
  }
});

test('AC-01: GET /api/health 动态读取 AGY_BIN，成功与不存在路径都不返回 500', { timeout: 20_000 }, async () => {
  const missingPath = path.join(tempRoot, 'missing-agy-executable.mjs');
  const mockPath = path.join(tempRoot, 'agy-version.mjs');
  await fs.writeFile(mockPath, [
    "if (process.argv.includes('--version')) {",
    "  process.stdout.write('agy 1.2.3\\n');",
    '  process.exit(0);',
    '}',
    "process.stderr.write('unexpected invocation\\n');",
    'process.exit(1);',
  ].join('\n'), 'utf8');

  const previousAgyBin = process.env.AGY_BIN;
  const server = await startServer();
  try {
    process.env.AGY_BIN = missingPath;
    const missing = await requestJson(server.baseUrl, '/api/health');
    assert.equal(missing.status, 200);
    assert.equal(missing.body.ok, true);
    assert.equal(missing.body.agy.available, false);
    assert.equal(missing.body.agy.binPath, null);
    assert.equal(missing.body.agy.version, null);
    assert.match(missing.body.agy.error, /^AGY_BIN path not found: /);
    assert.ok(missing.body.agy.error.includes(path.resolve(missingPath)));

    // 同一个 server 进程内切换 AGY_BIN 必须立即生效，不能使用启动时缓存
    process.env.AGY_BIN = mockPath;
    const available = await requestJson(server.baseUrl, '/api/health');
    assert.equal(available.status, 200);
    assert.equal(available.body.ok, true);
    assert.equal(available.body.agy.available, true);
    assert.equal(available.body.agy.version, '1.2.3');
    assert.equal(path.resolve(available.body.agy.binPath), path.resolve(mockPath));
    assert.equal(available.body.agy.error, null);
  } finally {
    if (previousAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousAgyBin;
    await server.close();
  }
});

test('AC-01: Windows .cmd mock 也可通过 health 探活', { skip: process.platform !== 'win32', timeout: 20_000 }, async () => {
  const workspace = await makeWorkspace('agy-cmd-health-');
  const mockPath = path.join(workspace, 'agy.cmd');
  await fs.writeFile(mockPath, [
    '@echo off',
    'if "%~1"=="--version" (',
    '  echo agy 2.0.0',
    '  exit /b 0',
    ')',
    'exit /b 1',
  ].join('\r\n'), 'utf8');

  const previousAgyBin = process.env.AGY_BIN;
  const server = await startServer();
  try {
    process.env.AGY_BIN = mockPath;
    const response = await requestJson(server.baseUrl, '/api/health');
    assert.equal(response.status, 200);
    assert.equal(response.body.agy.available, true);
    assert.equal(response.body.agy.version, '2.0.0');
    assert.equal(path.resolve(response.body.agy.binPath), path.resolve(mockPath));
    assert.equal(response.body.agy.error, null);
  } finally {
    if (previousAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousAgyBin;
    await server.close();
  }
});

test('T01: GET /api/ping 返回实时形态且不受慢速 agy 探活影响', { timeout: 10_000 }, async () => {
  const markerPath = path.join(tempRoot, 'slow-agy-ping-called.txt');
  const mockPath = path.join(tempRoot, 'slow-agy-ping.mjs');
  await fs.writeFile(mockPath, [
    "import fs from 'node:fs';",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, 'called');`,
    "setTimeout(() => { process.stdout.write('agy 9.9.9\\n'); process.exit(0); }, 5000);",
  ].join('\n'), 'utf8');

  const previousAgyBin = process.env.AGY_BIN;
  const server = await startServer();
  try {
    process.env.AGY_BIN = mockPath;
    const started = Date.now();
    const response = await requestJson(server.baseUrl, '/api/ping');
    const elapsed = Date.now() - started;

    assert.equal(response.status, 200);
    assert.ok(elapsed < 800, `/api/ping 不应触发慢速 agy 探活，实际耗时 ${elapsed}ms`);
    assert.deepEqual(Object.keys(response.body).sort(), ['activeCount', 'ok', 'pid', 'port', 'startedAt']);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.pid, process.pid);
    assert.equal(response.body.port, server.port);
    assert.equal(typeof response.body.activeCount, 'number');
    assert.equal(Number.isNaN(Date.parse(response.body.startedAt)), false);
    const markerExists = await fs.access(markerPath).then(() => true, () => false);
    assert.equal(markerExists, false);
  } finally {
    if (previousAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousAgyBin;
    await server.close();
  }
});

test('T01: GET /api/health 命中缓存，refresh=1 强制重新探活', { timeout: 20_000 }, async () => {
  const workspace = await makeWorkspace('health-cache-');
  const mockPath = path.join(workspace, 'agy-count.mjs');
  const countPath = path.join(workspace, 'agy-version-count.txt');
  await fs.writeFile(mockPath, [
    "import fs from 'node:fs';",
    `const countPath = ${JSON.stringify(countPath)};`,
    "if (process.argv.includes('--version')) {",
    "  fs.appendFileSync(countPath, '1', 'utf8');",
    "  setTimeout(() => { process.stdout.write('agy 3.2.1\\n'); process.exit(0); }, 500);",
    '} else {',
    '  process.exit(1);',
    '}',
  ].join('\n'), 'utf8');
  const readCount = async () => {
    const content = await fs.readFile(countPath, 'utf8').catch(() => '');
    return content.length;
  };

  const previousAgyBin = process.env.AGY_BIN;
  const server = await startServer();
  try {
    process.env.AGY_BIN = mockPath;
    const first = await requestJson(server.baseUrl, '/api/health');
    assert.equal(first.status, 200);
    assert.equal(first.body.agy.available, true);
    assert.equal(first.body.agy.version, '3.2.1');
    assert.equal(first.body.host, server.baseUrl);
    assert.equal(first.body.pid, process.pid);
    assert.equal(typeof first.body.activeCount, 'number');
    assert.equal(await readCount(), 1);

    const cached = await requestJson(server.baseUrl, '/api/health');
    assert.equal(cached.status, 200);
    assert.deepEqual(cached.body.agy, first.body.agy);
    assert.equal(await readCount(), 1);

    const refreshed = await requestJson(server.baseUrl, '/api/health?refresh=1');
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.agy.available, true);
    assert.equal(refreshed.body.agy.version, '3.2.1');
    assert.equal(await readCount(), 2);

    const concurrent = await Promise.all([
      requestJson(server.baseUrl, '/api/health?refresh=1'),
      requestJson(server.baseUrl, '/api/health?refresh=1'),
    ]);
    for (const response of concurrent) {
      assert.equal(response.status, 200);
      assert.equal(response.body.agy.version, '3.2.1');
    }
    assert.equal(await readCount(), 3, '并发 refresh 应共享同一次 agy 探活');

    const switchedMockPath = path.join(workspace, 'agy-count-switched.mjs');
    await fs.writeFile(switchedMockPath, [
      "import fs from 'node:fs';",
      `const countPath = ${JSON.stringify(countPath)};`,
      "if (process.argv.includes('--version')) {",
      "  fs.appendFileSync(countPath, '1', 'utf8');",
      "  process.stdout.write('agy 4.5.6\\n');",
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join('\n'), 'utf8');
    process.env.AGY_BIN = switchedMockPath;
    const switched = await requestJson(server.baseUrl, '/api/health');
    assert.equal(switched.status, 200);
    assert.equal(switched.body.agy.available, true);
    assert.equal(switched.body.agy.version, '4.5.6');
    assert.equal(path.resolve(switched.body.agy.binPath), path.resolve(switchedMockPath));
    assert.equal(await readCount(), 4, '切换 AGY_BIN 后不应命中旧缓存');
  } finally {
    if (previousAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousAgyBin;
    await server.close();
  }
});

test('T01: POST /api/system/install-shortcut 校验参数并创建快捷方式', { skip: process.platform !== 'win32', timeout: 40_000 }, async () => {
  const desktopDir = await fs.mkdtemp(path.join(tempRoot, 'shortcut-'));
  const previousDesktopDir = process.env.PANEL_SHORTCUT_DESKTOP_DIR;
  const server = await startServer();
  process.env.PANEL_SHORTCUT_DESKTOP_DIR = desktopDir;
  const postOptions = (payload, origin = server.baseUrl) => ({
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  try {
    const legal = await requestJson(server.baseUrl, '/api/system/install-shortcut', postOptions({
      shortcutName: 'Req T01 Shortcut',
      port: server.port,
    }));
    assert.equal(legal.status, 200, JSON.stringify(legal.body));
    assert.equal(legal.body.ok, true);
    assert.equal(legal.body.action, 'start');
    assert.equal(legal.body.shortcutName, 'Req T01 Shortcut');
    assert.equal(legal.body.port, server.port);
    assert.equal(path.dirname(legal.body.shortcutPath), desktopDir);
    assert.equal(path.basename(legal.body.shortcutPath), 'Req T01 Shortcut.lnk');
    assert.equal((await fs.stat(legal.body.shortcutPath)).isFile(), true);

    const dashName = '-Req T01 Shortcut';
    const dashNamed = await requestJson(server.baseUrl, '/api/system/install-shortcut', postOptions({
      shortcutName: dashName,
      port: server.port,
    }));
    assert.equal(dashNamed.status, 200, JSON.stringify(dashNamed.body));
    assert.equal(dashNamed.body.shortcutName, dashName);
    assert.equal(path.dirname(dashNamed.body.shortcutPath), desktopDir);
    assert.equal(path.basename(dashNamed.body.shortcutPath), `${dashName}.lnk`);
    assert.equal((await fs.stat(dashNamed.body.shortcutPath)).isFile(), true);

    const ignoredDesktopDir = path.join(tempRoot, 'ignored-shortcut-desktop');
    const toggled = await requestJson(server.baseUrl, '/api/system/install-shortcut', postOptions({
      action: 'toggle',
      shortcutName: 'Req Toggle Shortcut',
      desktopDir: ignoredDesktopDir,
    }));
    assert.equal(toggled.status, 200, JSON.stringify(toggled.body));
    assert.equal(toggled.body.action, 'toggle');
    assert.equal(path.dirname(toggled.body.shortcutPath), desktopDir);
    assert.equal((await fs.stat(toggled.body.shortcutPath)).isFile(), true);
    assert.equal(await fs.access(ignoredDesktopDir).then(() => true, () => false), false);

    const evilOrigin = await requestJson(
      server.baseUrl,
      '/api/system/install-shortcut',
      postOptions({ shortcutName: 'Evil Shortcut' }, 'https://evil.example'),
    );
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.body.ok, false);

    const target = new URL(server.baseUrl);
    const evilHost = await rawRequest(server.baseUrl, {
      method: 'POST',
      path: '/api/system/install-shortcut',
      headers: {
        Host: 'evil.example',
        Origin: `http://evil.example:${target.port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ shortcutName: 'Evil Host Shortcut' }),
    });
    assert.equal(evilHost.status, 403);

    for (const shortcutName of ['../evil', 'a:b', 'CON', '\tfoo', '\u0085foo', '   ']) {
      const response = await requestJson(
        server.baseUrl,
        '/api/system/install-shortcut',
        postOptions({ shortcutName }),
      );
      assert.equal(response.status, 400, `${shortcutName}: ${JSON.stringify(response.body)}`);
    }

    const badAction = await requestJson(
      server.baseUrl,
      '/api/system/install-shortcut',
      postOptions({ action: 'stop' }),
    );
    assert.equal(badAction.status, 400);

    for (const port of [0, 65536, '3842']) {
      const response = await requestJson(
        server.baseUrl,
        '/api/system/install-shortcut',
        postOptions({ port }),
      );
      assert.equal(response.status, 400, `port=${port}: ${JSON.stringify(response.body)}`);
    }

    assert.deepEqual(
      (await fs.readdir(desktopDir)).sort(),
      ['-Req T01 Shortcut.lnk', 'Req T01 Shortcut.lnk', 'Req Toggle Shortcut.lnk'],
    );
  } finally {
    if (previousDesktopDir === undefined) delete process.env.PANEL_SHORTCUT_DESKTOP_DIR;
    else process.env.PANEL_SHORTCUT_DESKTOP_DIR = previousDesktopDir;
    await server.close();
  }
});

test('AC-09: 写接口拒绝恶意 Origin/Host，合法同源 Origin 可通过', { timeout: 20_000 }, async () => {
  const workspace = await makeWorkspace('origin-');
  const server = await startServer();
  const target = new URL(server.baseUrl);
  try {
    const evilOrigin = await requestJson(server.baseUrl, '/api/workspaces', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ path: workspace }),
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.body.ok, false);
    assert.match(evilOrigin.body.error, /Origin/);

    const evilHost = await rawRequest(server.baseUrl, {
      method: 'POST',
      path: '/api/workspaces',
      headers: {
        Host: 'evil.example',
        Origin: 'http://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: workspace }),
    });
    assert.equal(evilHost.status, 403);

    const sameOrigin = await rawRequest(server.baseUrl, {
      method: 'POST',
      path: '/api/workspaces',
      headers: {
        Host: `127.0.0.1:${target.port}`,
        Origin: `http://127.0.0.1:${target.port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: workspace }),
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.body.ok, true);
  } finally {
    await server.close();
  }
});

test('AC-01: 仅允许已注册且真实存在的工作区目录', async () => {
  const workspace = await makeWorkspace('registered-');
  const notDirectory = path.join(tempRoot, 'registered-not-dir.txt');
  await fs.writeFile(notDirectory, 'x', 'utf8');
  const cfg = { workspaces: [workspace] };

  assert.equal(isRegisteredWorkspace(cfg, workspace), true);
  assert.equal(isRegisteredWorkspace(cfg, path.join(workspace, 'nested')), false);
  assert.equal(isRegisteredWorkspace(cfg, tempRoot), false);
  assert.equal(isRegisteredWorkspace(cfg, notDirectory), false);
  assert.equal(isRegisteredWorkspace({ workspaces: [] }, workspace), false);
});

test('parseAgyStreamLine 归一化真实 stream-json、mock 事件与纯文本', () => {
  const init = parseAgyStreamLine(JSON.stringify({
    event: 'init',
    data: { conversation_id: 'conv-1' },
  }));
  assert.equal(init.source, 'agy');
  assert.equal(init.kind, 'init');
  assert.equal(init.conversationId, 'conv-1');

  const delta = parseAgyStreamLine(JSON.stringify({
    event: 'step_update',
    data: { text_delta: '部分输出' },
  }));
  assert.equal(delta.kind, 'text');
  assert.equal(delta.text, '部分输出');

  const result = parseAgyStreamLine(JSON.stringify({
    event: 'result',
    data: {
      conversation_id: 'conv-2',
      status: 'success',
      finished_reason: 'success',
      response: '最终回答',
      usage: { input_tokens: 7, output_tokens: 9 },
    },
  }));
  assert.equal(result.kind, 'result');
  assert.equal(result.ok, true);
  assert.equal(result.finishedReason, 'success');
  assert.equal(result.responseText, '最终回答');
  assert.equal(result.conversationId, 'conv-2');
  assert.deepEqual(result.usage, { input_tokens: 7, output_tokens: 9 });

  const uppercaseResult = parseAgyStreamLine(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-upper',
      status: 'SUCCESS',
      response: 'OK\n',
    },
  }));
  assert.equal(uppercaseResult.kind, 'result');
  assert.equal(uppercaseResult.status, 'success');
  assert.equal(uppercaseResult.ok, true);
  assert.equal(uppercaseResult.level, 'info');
  assert.equal(uppercaseResult.responseText, 'OK\n');
  assert.equal(uppercaseResult.conversationId, 'conv-upper');

  const uppercaseStatus = parseAgyStreamLine(JSON.stringify({
    type: 'status',
    data: { status: ' ERROR ', message: '大写错误状态' },
  }));
  assert.equal(uppercaseStatus.kind, 'status');
  assert.equal(uppercaseStatus.status, 'error');
  assert.equal(uppercaseStatus.level, 'error');

  const final = parseAgyStreamLine(JSON.stringify({
    type: 'final',
    data: { ok: true, status: 'SUCCESS', response: 'mock-final' },
  }));
  assert.equal(final.kind, 'result');
  assert.equal(final.status, 'success');
  assert.equal(final.ok, true);
  assert.equal(final.responseText, 'mock-final');

  for (const status of ['FAILED', 'ERROR']) {
    const failed = parseAgyStreamLine(JSON.stringify({
      event: 'result',
      result: { status, response: `${status} response` },
    }));
    assert.equal(failed.status, status.toLowerCase());
    assert.equal(failed.ok, false);
    assert.equal(failed.level, 'error');
  }

  const timedOut = parseAgyStreamLine(JSON.stringify({
    event: 'result',
    data: { status: 'FAILED', finished_reason: ' PRINT_TIMEOUT ', error: '超时' },
  }));
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.finishedReason, 'print_timeout');
  assert.equal(timedOut.level, 'error');

  const plain = parseAgyStreamLine('不是 JSON 的输出');
  assert.equal(plain.kind, 'text');
  assert.equal(plain.level, 'info');
  assert.equal(plain.text, '不是 JSON 的输出');
  assert.equal(parseAgyStreamLine(''), null);
  assert.equal(parseAgyStreamLine(JSON.stringify({ event: 'unknown_event' })), null);

  const wrappedDelta = parseAgyStreamLine(JSON.stringify({
    event: 'step_update',
    step_update: { step_type: 'agent_response', text_delta: '实机流增量' },
  }));
  assert.equal(wrappedDelta.kind, 'text');
  assert.equal(wrappedDelta.text, '实机流增量');

  const toolActive = parseAgyStreamLine(JSON.stringify({
    event: 'step_update',
    step_update: { state: 'ACTIVE', step_type: 'tool', tool_name: 'mcp_agy-fast_fast_batch_search' },
  }));
  assert.equal(toolActive.kind, 'tool_call');
  assert.match(toolActive.text, /mcp_agy-fast_fast_batch_search/);

  const toolErr = parseAgyStreamLine(JSON.stringify({
    event: 'step_update',
    step_update: {
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'mcp_agy-fast_fast_batch_search',
      tool_info: { error: { message: 'user denied permission' } },
    },
  }));
  assert.equal(toolErr.kind, 'tool_result');
  assert.equal(toolErr.ok, false);
  assert.match(toolErr.text, /user denied permission/);

  const deniedResult = parseAgyStreamLine(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-denied',
      status: 'SUCCESS',
      response: '',
      denied_actions: [{ action: 'mcp', display_name: 'McpAgy-fastFastBatchSearch' }],
    },
  }));
  assert.equal(deniedResult.kind, 'result');
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.level, 'error');
  assert.match(deniedResult.error, /dangerously-skip-permissions/);
  assert.match(deniedResult.error, /McpAgy-fastFastBatchSearch/);
});

test('spawnAgyProcess 正常完成并传递受控参数，不携带会话续接参数', { timeout: 20_000 }, async () => {
  const workspace = await makeWorkspace('agy-ok-');
  const mockPath = path.join(tempRoot, 'agy-ok.mjs');
  const markerPath = path.join(tempRoot, 'agy-ok-args.jsonl');
  await fs.writeFile(mockPath, [
    "import { appendFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    'if (args.includes("--version")) {',
    "  process.stdout.write('agy 2.0.0\\n');",
    '  process.exit(0);',
    '}',
    'appendFileSync(process.env.AGY_MOCK_MARKER, JSON.stringify({',
    '  args,',
    '  ci: process.env.CI,',
    '  noColor: process.env.NO_COLOR,',
    "}) + '\\n');",
    "console.log(JSON.stringify({ type: 'session', data: { conversation_id: 'conv-normal' } }));",
    "console.log(JSON.stringify({ type: 'step_update', data: { text_delta: '中间输出' } }));",
    "console.log(JSON.stringify({",
    "  type: 'final',",
    '  data: {',
    "    status: 'SUCCESS',",
    "    finished_reason: 'SUCCESS',",
    "    response: '完整回答',",
    '    usage: { input_tokens: 5, output_tokens: 8 },',
    '  },',
    '}));',
  ].join('\n'), 'utf8');

  const previousAgyBin = process.env.AGY_BIN;
  const previousMarker = process.env.AGY_MOCK_MARKER;
  process.env.AGY_BIN = mockPath;
  process.env.AGY_MOCK_MARKER = markerPath;
  try {
    const defaultHandle = spawnAgyProcess(workspace, '默认权限模式', { agyTimeoutMinutes: 1 });
    const defaultRes = await defaultHandle.promise;
    assert.equal(defaultRes.ok, true);

    const handle = spawnAgyProcess(workspace, '请回答', {
      agyMode: 'plan',
      agyTimeoutMinutes: 1,
      agyModel: 'test-model',
      agyEffort: 'high',
    });
    const result = await handle.promise;
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.conversationId, 'conv-normal');
    assert.equal(result.finishedReason, 'success');
    assert.equal(result.responseText, '完整回答');
    assert.deepEqual(result.usage, { input_tokens: 5, output_tokens: 8 });
    assert.equal(result.error, null);

    const calls = (await fs.readFile(markerPath, 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.includes('--dangerously-skip-permissions'), true);
    assert.deepEqual(calls[1].args, [
      '-p', '请回答',
      '--output-format', 'stream-json',
      '--print-timeout', '1m',
      '--mode', 'plan',
      '--model', 'test-model',
      '--effort', 'high',
    ]);
    assert.equal(calls[1].ci, 'true');
    assert.equal(calls[1].noColor, '1');
    for (const flag of ['--conversation', '-c', '-r', '--continue', '--resume']) {
      assert.equal(calls[1].args.includes(flag), false);
    }
  } finally {
    if (previousAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousAgyBin;
    if (previousMarker === undefined) delete process.env.AGY_MOCK_MARKER;
    else process.env.AGY_MOCK_MARKER = previousMarker;
  }
});

test('spawnAgyProcess 将 print_timeout 退出码 3 归一化为 timedOut', { timeout: 20_000 }, async () => {
  const workspace = await makeWorkspace('agy-timeout-');
  const mockPath = path.join(tempRoot, 'agy-timeout.mjs');
  await fs.writeFile(mockPath, [
    "console.log(JSON.stringify({ type: 'session', data: { conversation_id: 'conv-timeout' } }));",
    "console.log(JSON.stringify({",
    "  type: 'final',",
    "  data: { ok: false, status: 'ERROR', finished_reason: 'PRINT_TIMEOUT', error: '打印超时' },",
    '}));',
    'process.exitCode = 3;',
  ].join('\n'), 'utf8');

  const previousAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = mockPath;
  try {
    const result = await spawnAgyProcess(workspace, '超时测试', { agyTimeoutMinutes: 1 }).promise;
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, true);
    assert.equal(result.finishedReason, 'print_timeout');
    assert.equal(result.conversationId, 'conv-timeout');
    assert.match(result.error, /超时/);
  } finally {
    if (previousAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousAgyBin;
  }
});

test('validateAgyOptions 默认 agyTimeoutMinutes=20、agyMaxRetries=1', () => {
  const defaults = validateAgyOptions({});
  assert.equal(defaults.agyTimeoutMinutes, 20);
  assert.equal(defaults.agyMaxRetries, 1);
  assert.equal(validateAgyOptions({ agyTimeoutMinutes: null, agyMaxRetries: null }).agyMaxRetries, 1);
  assert.equal(validateAgyOptions({ agyMaxRetries: 0 }).agyMaxRetries, 0);
  assert.equal(validateAgyOptions({ agyMaxRetries: '2' }).agyMaxRetries, 2);
});

test('spawnAgyProcess 对非法 agyMode/agyEffort/agyTimeoutMinutes/agyMaxRetries 返回 400', async () => {
  const workspace = await makeWorkspace('agy-invalid-');
  const assertBadRequest = (options, pattern) => {
    assert.throws(
      () => spawnAgyProcess(workspace, '无效参数', options),
      (err) => err.statusCode === 400 && pattern.test(err.message),
    );
  };
  assertBadRequest({ agyMode: 'root' }, /agyMode/);
  assertBadRequest({ agyMode: 'plan', agyEffort: 'ultra' }, /agyEffort/);
  assertBadRequest({ agyMode: 'plan', agyTimeoutMinutes: 0 }, /agyTimeoutMinutes/);
  assertBadRequest({ agyMode: 'plan', agyTimeoutMinutes: 121 }, /agyTimeoutMinutes/);
  assertBadRequest({ agyMode: 'plan', agyTimeoutMinutes: 1.5 }, /agyTimeoutMinutes/);
  assertBadRequest({ agyMode: 'plan', agyMaxRetries: 3 }, /agyMaxRetries/);
  assertBadRequest({ agyMode: 'plan', agyMaxRetries: -1 }, /agyMaxRetries/);
  assertBadRequest({ agyMode: 'plan', agyMaxRetries: 1.5 }, /agyMaxRetries/);
});

test('killProcessTree 在限定时间内终止子进程', { timeout: 10_000 }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未被终止')), 3000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const killed = await killProcessTree(child.pid);
  assert.equal(killed, true);
  await exited;
});

// ---------------------------------------------------------------------------
// dsh 调度：双计时器、收尾续接、兜底报告与互斥锁
// 这些用例走真实 run-dsh.ps1，只把 DSH_BIN 换成一个按秒产事件的 Node 脚本。
// ---------------------------------------------------------------------------

const dshMockScript = `import fs from 'node:fs';
import path from 'node:path';

const mode = process.env.DSH_MOCK_MODE || 'heartbeat';
const stateFile = process.env.DSH_MOCK_STATE;
const reportFile = process.env.DSH_MOCK_REPORT;
const args = process.argv.slice(2);

let state = { calls: [] };
try {
  const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state = { calls: Array.isArray(parsed.calls) ? parsed.calls : [] };
} catch {
  state = { calls: [] };
}
const call = state.calls.length + 1;
state.calls.push(args);
fs.writeFileSync(stateFile, JSON.stringify(state));

const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const session = () => emit({ type: 'session', sessionId: 'sess-mock-01' });
const finish = () => emit({ type: 'final', reason: { kind: 'completed' } });
const keepAlive = () => setInterval(() => {}, 1000);

if (mode === 'heartbeat') {
  session();
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    emit({ type: 'text', text: '心跳 ' + ticks });
    if (ticks >= 5) {
      clearInterval(timer);
      finish();
    }
  }, 1000);
} else if (mode === 'silent') {
  session();
  keepAlive();
} else if (mode === 'wrapup-report') {
  session();
  if (call === 1) {
    keepAlive();
  } else {
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, '# T01 报告\\n\\n由收尾续接写入。\\n', 'utf8');
    emit({ type: 'text', text: '收尾完成' });
    finish();
  }
} else if (mode === 'wrapup-noreport') {
  session();
  if (call === 1) {
    keepAlive();
  } else {
    emit({ type: 'text', text: '收尾仍未写报告' });
    finish();
  }
} else if (mode === 'resume-report') {
  session();
  if (call === 1) {
    keepAlive();
  } else {
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, '# T01 报告\\n\\n由空闲续接写入。\\n', 'utf8');
    emit({ type: 'text', text: '续接完成' });
    finish();
  }
} else if (mode === 'halfline') {
  session();
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    // 只写不带换行的半行片段：日志在长，但没有完整行可解析
    process.stdout.write('tick ' + ticks);
    if (ticks >= 10) {
      clearInterval(timer);
      process.stdout.write('\\n');
      finish();
    }
  }, 1000);
} else {
  emit({ type: 'error', message: 'unknown mode: ' + mode });
  finish();
}
`;

let dshMockPromise = null;

function ensureDshMock() {
  if (!dshMockPromise) {
    dshMockPromise = (async () => {
      const scriptPath = path.join(tempRoot, 'mock-dsh.mjs');
      const wrapperPath = path.join(tempRoot, 'mock-dsh.cmd');
      await fs.writeFile(scriptPath, dshMockScript, 'utf8');
      await fs.writeFile(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        'utf8',
      );
      return { wrapperPath };
    })();
  }
  return dshMockPromise;
}

async function registerWorkspace(workspace) {
  const configPath = process.env.PIPELINE_PANEL_CONFIG;
  let config = {};
  try {
    config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  } catch {
    config = {};
  }
  const workspaces = Array.isArray(config.workspaces) ? config.workspaces : [];
  const known = workspaces.some((item) => String(item).toLowerCase() === workspace.toLowerCase());
  await fs.writeFile(
    configPath,
    JSON.stringify({
      ...config,
      workspaces: known ? workspaces : [...workspaces, workspace],
      activeWorkspace: workspace,
    }, null, 2),
    'utf8',
  );
}

async function readJobEvents(baseUrl, jobId, timeoutMs = 30_000) {
  const res = await fetch(`${baseUrl}/api/jobs/stream?jobId=${encodeURIComponent(jobId)}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return text
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const line = chunk.split('\n').find((item) => item.startsWith('data: '));
      return JSON.parse(line.slice('data: '.length));
    });
}

async function startDshCase({ prefix, mode }) {
  const workspace = await makeWorkspace(prefix);
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
  const { wrapperPath } = await ensureDshMock();
  const stateFile = path.join(tempRoot, `${prefix}mock-state.json`);
  const runsDir = path.join(workspace, '.workflow', 'reqs', 'REQ-T02', 'runs');
  const reportPath = path.join(runsDir, 'T01-report.md');

  const previous = {
    DSH_BIN: process.env.DSH_BIN,
    DSH_MOCK_MODE: process.env.DSH_MOCK_MODE,
    DSH_MOCK_STATE: process.env.DSH_MOCK_STATE,
    DSH_MOCK_REPORT: process.env.DSH_MOCK_REPORT,
  };
  process.env.DSH_BIN = wrapperPath;
  process.env.DSH_MOCK_MODE = mode;
  process.env.DSH_MOCK_STATE = stateFile;
  process.env.DSH_MOCK_REPORT = reportPath;

  const server = await startServer();
  return {
    workspace,
    server,
    runsDir,
    reportPath,
    stateFile,
    async restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await server.close();
    },
  };
}

async function postRunDsh(baseUrl, workDir, extra = {}) {
  return requestJson(baseUrl, '/api/jobs/run-dsh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workDir, reqDir: 'REQ-T02', taskId: 'T01', ...extra }),
  });
}

async function readSessionsRecord(runsDir, taskId) {
  const raw = await fs.readFile(path.join(runsDir, 'sessions.json'), 'utf8');
  return JSON.parse(raw)[taskId];
}

async function readMockState(stateFile) {
  return JSON.parse(await fs.readFile(stateFile, 'utf8'));
}

test('AC-04(1): 每秒产事件的 dsh 在 idle 4s/hard 30s 下不被误杀，返回 ok 且 timeout_kind=none', { timeout: 60_000 }, async () => {
  const ctx = await startDshCase({ prefix: 'dsh-heartbeat-', mode: 'heartbeat' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 4,
      hardTimeoutSeconds: 30,
      autoSelfHeal: false,
    });
    assert.equal(created.status, 200);
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));
    assert.equal(done.result.ok, true);
    assert.equal(done.result.timeout_kind, 'none');
    assert.equal(done.result.timed_out, false);
    assert.equal(done.result.report_source, 'fallback');
    assert.ok(!events.some((event) => event.kind === 'timeout'), '不应出现超时事件');
    for (const event of events) assert.equal(event.source, 'dsh');

    const record = await readSessionsRecord(ctx.runsDir, 'T01');
    assert.equal(record.ok, true);
    assert.equal(record.timeout_kind, 'none');
    assert.equal(record.attempts, 1);
  } finally {
    await ctx.restore();
  }
});

test('AC-04(2): dsh 静默超过 idle 3s 时在空闲阈值附近被中止，timeout_kind=idle', { timeout: 90_000 }, async () => {
  const ctx = await startDshCase({ prefix: 'dsh-silent-', mode: 'silent' });
  try {
    const started = Date.now();
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 3,
      hardTimeoutSeconds: 30,
      autoWrapUp: false,
      autoSelfHeal: false,
    });
    assert.equal(created.status, 200);
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const elapsed = Date.now() - started;
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));
    assert.equal(done.result.timeout_kind, 'idle');
    assert.equal(done.result.timed_out, true);
    assert.equal(done.result.ok, false);
    assert.ok(events.some((event) => event.kind === 'timeout' && event.source === 'dsh'), '缺少超时事件');
    assert.ok(elapsed >= 2500, `中止过早: ${elapsed}ms`);
    assert.ok(elapsed <= 25000, `未在空闲阈值附近中止: ${elapsed}ms`);

    const fallback = await fs.readFile(ctx.reportPath, 'utf8');
    assert.ok(fallback.trim().length > 0);
    assert.equal(fallback.split('\n')[0], '<!-- auto-generated fallback report -->');
    const record = await readSessionsRecord(ctx.runsDir, 'T01');
    assert.equal(record.report_source, 'fallback');
    assert.equal(record.timeout_kind, 'idle');
  } finally {
    await ctx.restore();
  }
});

test('AC-05: 首跑超时后以 -SessionId 续接恰好 1 次，报告由续接写入并记为 wrapup', { timeout: 60_000 }, async () => {
  const ctx = await startDshCase({ prefix: 'dsh-wrapup-', mode: 'wrapup-report' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 3,
      hardTimeoutSeconds: 15,
      autoSelfHeal: false,
    });
    assert.equal(created.status, 200);
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));
    assert.ok(events.some((event) => event.kind === 'wrapup' && event.source === 'dsh'), '缺少收尾事件');

    const wrapFiles = (await fs.readdir(ctx.runsDir)).filter((name) => /^T01-wrapup-.*\.md$/.test(name));
    assert.equal(wrapFiles.length, 1, `收尾文件数量异常: ${wrapFiles.join(',')}`);
    const wrapText = await fs.readFile(path.join(ctx.runsDir, wrapFiles[0]), 'utf8');
    assert.ok(wrapText.includes('T01-report.md'), '收尾反馈未要求写报告');

    const state = await readMockState(ctx.stateFile);
    assert.equal(state.calls.length, 2, `run-dsh 调用次数异常: ${state.calls.length}`);
    assert.ok(state.calls[1].includes('--session-id'), '续接未携带 --session-id');
    assert.equal(state.calls[1][state.calls[1].indexOf('--session-id') + 1], 'sess-mock-01');

    const report = await fs.readFile(ctx.reportPath, 'utf8');
    assert.ok(report.includes('由收尾续接写入'), '报告不是由续接调用写入的');

    assert.equal(done.result.wrapup_attempted, true);
    assert.equal(done.result.wrapup_succeeded, true);
    assert.equal(done.result.report_source, 'wrapup');
    assert.equal(done.result.ok, true);

    const record = await readSessionsRecord(ctx.runsDir, 'T01');
    assert.equal(record.ok, true);
    assert.equal(record.timed_out, false);
    assert.equal(record.wrapup_attempted, true);
    assert.equal(record.wrapup_succeeded, true);
    assert.equal(record.report_source, 'wrapup');
    assert.equal(record.session_id, 'sess-mock-01');
    assert.equal(record.attempts, 2);
  } finally {
    await ctx.restore();
  }
});

test('AC-06: 首跑与续接均不写报告时生成兜底报告并记为 fallback', { timeout: 60_000 }, async () => {
  const ctx = await startDshCase({ prefix: 'dsh-fallback-', mode: 'wrapup-noreport' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 3,
      hardTimeoutSeconds: 15,
      autoSelfHeal: false,
    });
    assert.equal(created.status, 200);
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));

    const state = await readMockState(ctx.stateFile);
    assert.equal(state.calls.length, 2, `续接调用次数异常: ${state.calls.length}`);

    const report = await fs.readFile(ctx.reportPath, 'utf8');
    assert.equal(report.split('\n')[0], '<!-- auto-generated fallback report -->');
    assert.ok(report.includes('JSONL 尾部事件'), '兜底报告缺少尾部事件');
    assert.ok(report.includes('退出码'), '兜底报告缺少退出摘要');

    assert.equal(done.result.report_source, 'fallback');
    assert.equal(done.result.wrapup_attempted, true);
    assert.equal(done.result.wrapup_succeeded, false);
    assert.equal(done.result.timed_out, true);
    assert.equal(done.result.ok, false);

    const record = await readSessionsRecord(ctx.runsDir, 'T01');
    assert.equal(record.report_source, 'fallback');
    assert.equal(record.wrapup_attempted, true);
    assert.equal(record.wrapup_succeeded, false);
    assert.equal(record.timeout_kind, 'idle');
  } finally {
    await ctx.restore();
  }
});

test('T03: dsh 超时默认值与上限、续接次数边界', { timeout: 60_000 }, async () => {
  assert.deepEqual(normalizeDshTimeouts({}), { idleTimeoutSeconds: 300, hardTimeoutSeconds: 1200 });
  assert.deepEqual(
    normalizeDshTimeouts({ idleTimeoutSeconds: '1200', hardTimeoutSeconds: '5400' }),
    { idleTimeoutSeconds: 1200, hardTimeoutSeconds: 5400 }
  );
  assert.throws(() => normalizeDshTimeouts({ idleTimeoutSeconds: 1801 }), /idleTimeoutSeconds/);
  assert.throws(() => normalizeDshTimeouts({ idleTimeoutSeconds: 0 }), /idleTimeoutSeconds/);
  assert.throws(() => normalizeDshTimeouts({ hardTimeoutSeconds: 5401 }), /hardTimeoutSeconds/);
  // 只配硬超时 299s 时与默认空闲 300s 冲突
  assert.throws(() => normalizeDshTimeouts({ hardTimeoutSeconds: 299 }), /hardTimeoutSeconds/);
  assert.throws(
    () => normalizeDshTimeouts({ idleTimeoutSeconds: 600, hardTimeoutSeconds: 500 }),
    /hardTimeoutSeconds/
  );

  const ctx = await startDshCase({ prefix: 'dsh-retries-guard-' });
  try {
    for (const invalid of [3, -1, 1.5, 'x']) {
      const bad = await postRunDsh(ctx.server.baseUrl, ctx.workspace, { dshMaxResumeRetries: invalid });
      assert.equal(bad.status, 400, `非法 dshMaxResumeRetries 未被拒绝: ${JSON.stringify(invalid)}`);
    }
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, { dshMaxResumeRetries: 0 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));
    assert.equal(done.result.resume_retries, 0);
  } finally {
    await ctx.restore();
  }
});

test('T03: 日志只有半行持续增长时不算空闲（idle 3s / hard 20s）', { timeout: 60_000 }, async () => {
  const ctx = await startDshCase({ prefix: 'dsh-halfline-', mode: 'halfline' });
  try {
    const started = Date.now();
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 3,
      hardTimeoutSeconds: 20,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const elapsed = Date.now() - started;
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));
    assert.equal(events.some((event) => event.kind === 'timeout'), false, '半行增长期间被判定为空闲超时');
    assert.equal(done.result.timeout_kind, 'none');
    assert.equal(done.result.ok, true);
    assert.ok(elapsed >= 9000, `任务过早结束，疑似半行增长未被当作活跃信号: ${elapsed}ms`);
    const record = await readSessionsRecord(ctx.runsDir, 'T01');
    assert.equal(record.timeout_kind, 'none');
    assert.equal(record.attempts, 1);
  } finally {
    await ctx.restore();
  }
});

test('T03: 空闲超时后按 dshMaxResumeRetries 以原会话续接并采信续接报告', { timeout: 60_000 }, async () => {
  const ctx = await startDshCase({ prefix: 'dsh-resume-', mode: 'resume-report' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 10,
      hardTimeoutSeconds: 60,
      dshMaxResumeRetries: 1,
      autoSelfHeal: false,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));

    const resumeEvents = events.filter((event) => event.kind === 'resume_retry');
    assert.equal(resumeEvents.length, 1, '缺少 resume_retry 事件: ' + JSON.stringify(events.slice(-12)));
    assert.equal(resumeEvents[0].level, 'warn');
    assert.ok(resumeEvents[0].text.includes('续接'), resumeEvents[0].text);

    const state = await readMockState(ctx.stateFile);
    assert.equal(state.calls.length, 2, `run-dsh 调用次数异常: ${state.calls.length}`);
    assert.equal(getFlagValue(state.calls[1], '--session-id'), 'sess-mock-01');

    assert.equal(done.result.ok, true);
    assert.equal(done.result.timeout_kind, 'none');
    assert.equal(done.result.report_source, 'agent');
    assert.equal(done.result.resume_retries, 1);
    assert.equal(done.result.wrapup_attempted, false);

    const report = await fs.readFile(ctx.reportPath, 'utf8');
    assert.ok(report.includes('由空闲续接写入'), report);
    const resumeFiles = (await fs.readdir(ctx.runsDir)).filter((name) => /^T01-resume-1-.+\.md$/.test(name));
    assert.equal(resumeFiles.length, 1, `续接提示词文件缺失: ${resumeFiles.join(',')}`);
    const resumeText = await fs.readFile(path.join(ctx.runsDir, resumeFiles[0]), 'utf8');
    assert.ok(resumeText.includes('第 1 次续接'), resumeText);
    assert.ok(resumeText.includes('T01-report.md'), resumeText);

    const record = await readSessionsRecord(ctx.runsDir, 'T01');
    assert.equal(record.resume_retries, 1);
    assert.equal(record.attempts, 2);
    assert.equal(record.timeout_kind, 'none');
    assert.equal(record.ok, true);
  } finally {
    await ctx.restore();
  }
});

test('T03: dshMaxResumeRetries 未传时回退到 req-config.json', { timeout: 60_000 }, async () => {
  const ctx = await startDshCase({ prefix: 'dsh-resume-cfg-', mode: 'resume-report' });
  try {
    const reqConfigPath = path.join(ctx.workspace, '.workflow', 'reqs', 'REQ-T02', 'req-config.json');
    await fs.writeFile(reqConfigPath, JSON.stringify({ dshMaxResumeRetries: 1 }), 'utf8');
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 10,
      hardTimeoutSeconds: 300,
      autoSelfHeal: false,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));
    assert.equal(events.filter((event) => event.kind === 'resume_retry').length, 1);
    assert.equal((await readMockState(ctx.stateFile)).calls.length, 2);
    assert.equal(done.result.ok, true);
    assert.equal(done.result.resume_retries, 1);
    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.resume_retries === 1);
    assert.equal(record.resume_retries, 1);
  } finally {
    await ctx.restore();
  }
});

test('T03: 高级配置 5 个新增可调参数的回读、校验与老文件兼容', { timeout: 90_000 }, async () => {
  const workspace = await makeWorkspace('req-config-t03-');
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-T03C', '02-prd.md', READY_PRD);
  const reqConfigPath = path.join(workspace, '.workflow', 'reqs', 'REQ-T03C', 'req-config.json');
  const detailUrl = `/api/reqs/detail?${new URLSearchParams({ workDir: workspace, reqDir: 'REQ-T03C' })}`;
  const server = await startServer();
  try {
    const expected = {
      ...EMPTY_REQ_CONFIG,
      dshIdleTimeoutSeconds: 420,
      dshHardTimeoutSeconds: 900,
      dshMaxResumeRetries: 2,
      agyTimeoutMinutes: 45,
      agyMaxRetries: 0,
    };
    const saved = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-T03C',
      config: {
        dshIdleTimeoutSeconds: 420,
        dshHardTimeoutSeconds: 900,
        dshMaxResumeRetries: 2,
        agyTimeoutMinutes: 45,
        agyMaxRetries: 0,
      },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.reqConfig, expected);
    assert.deepEqual(JSON.parse(await fs.readFile(reqConfigPath, 'utf8')), expected);
    const detail = await requestJson(server.baseUrl, detailUrl);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.reqConfig, expected);
    assert.deepEqual((await scanSingleRequirementNative(workspace, 'REQ-T03C')).reqConfig, expected);

    const invalidFields = [
      { dshIdleTimeoutSeconds: 0 },
      { dshIdleTimeoutSeconds: 1801 },
      { dshIdleTimeoutSeconds: 2.5 },
      { dshHardTimeoutSeconds: 0 },
      { dshHardTimeoutSeconds: 5401 },
      { dshHardTimeoutSeconds: 'abc' },
      { dshMaxResumeRetries: 3 },
      { dshMaxResumeRetries: -1 },
      { agyTimeoutMinutes: 0 },
      { agyTimeoutMinutes: 121 },
      { agyMaxRetries: 3 },
      { agyMaxRetries: true },
      { dshIdleTimeoutSeconds: 600, dshHardTimeoutSeconds: 300 },
    ];
    for (const config of invalidFields) {
      const bad = await putReqConfig(server.baseUrl, { workDir: workspace, reqDir: 'REQ-T03C', config });
      assert.equal(bad.status, 400, `非法可调参数未被拒绝: ${JSON.stringify(config)} -> ${JSON.stringify(bad.body)}`);
    }
    assert.deepEqual(JSON.parse(await fs.readFile(reqConfigPath, 'utf8')), expected);

    const upper = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-T03C',
      config: {
        dshIdleTimeoutSeconds: 1800,
        dshHardTimeoutSeconds: 5400,
        dshMaxResumeRetries: 2,
        agyTimeoutMinutes: 120,
        agyMaxRetries: 2,
      },
    });
    assert.equal(upper.status, 200, JSON.stringify(upper.body));

    // 老配置文件只有 5 个字符串字段，读取时自动补齐 null
    await fs.writeFile(reqConfigPath, JSON.stringify({ agyModel: 'legacy-agy', dshEffort: 'low' }), 'utf8');
    const legacy = await requestJson(server.baseUrl, detailUrl);
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    assert.deepEqual(legacy.body.reqConfig, { ...EMPTY_REQ_CONFIG, agyModel: 'legacy-agy', dshEffort: 'low' });
  } finally {
    await server.close();
  }
});

test('AC-09: 未注册工作区 403、非法 reqDir/超时参数 400、同工作区并发 409', { timeout: 90_000 }, async () => {
  const unregistered = await makeWorkspace('dsh-unregistered-');
  await writeReqFile(unregistered, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');

  const ctx = await startDshCase({ prefix: 'dsh-guard-', mode: 'heartbeat' });
  try {
    const forbidden = await postRunDsh(ctx.server.baseUrl, unregistered);
    assert.equal(forbidden.status, 403);

    const traversal = await postRunDsh(ctx.server.baseUrl, ctx.workspace, { reqDir: '../outside' });
    assert.equal(traversal.status, 400);

    const badIdle = await postRunDsh(ctx.server.baseUrl, ctx.workspace, { idleTimeoutSeconds: 0 });
    assert.equal(badIdle.status, 400);

    const badHard = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 5,
      hardTimeoutSeconds: 2,
    });
    assert.equal(badHard.status, 400);

    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      idleTimeoutSeconds: 15,
      hardTimeoutSeconds: 120,
    });
    assert.equal(created.status, 200);
    const conflict = await postRunDsh(ctx.server.baseUrl, ctx.workspace);
    assert.equal(conflict.status, 409);

    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 60_000);
    assert.equal(events.find((event) => event.kind === 'done').result.ok, true);
  } finally {
    await ctx.restore();
  }
});

// ---------------------------------------------------------------------------
// T03 全自动流水线：真实 HTTP + 真实 run-dsh.ps1，只替换 agy/dsh 子进程
// ---------------------------------------------------------------------------

const pipelineAgyMockScript = String.raw`import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('agy mock 1.0.0\n');
  process.exit(0);
}

const promptIndex = args.indexOf('-p');
const prompt = promptIndex >= 0 ? String(args[promptIndex + 1] || '') : '';
const role = prompt.includes('/04-verify.md')
  ? 'verify'
  : (prompt.includes('/03-plan.md') ? 'plan' : 'other');
const stateFile = process.env.PIPELINE_AGY_STATE;
let state = { calls: [] };
try {
  const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state = { calls: Array.isArray(parsed.calls) ? parsed.calls : [] };
} catch {
  state = { calls: [] };
}
const verifyCalls = state.calls.filter((call) => call.role === 'verify').length;
const planCalls = state.calls.filter((call) => call.role === 'plan').length;
state.calls.push({ role, args, prompt, cwd: process.cwd() });
fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');

let timeoutSequence = {};
try {
  timeoutSequence = JSON.parse(process.env.PIPELINE_AGY_TIMEOUT_SEQUENCE || '{}');
} catch {
  timeoutSequence = {};
}
const roleBehaviors = Array.isArray(timeoutSequence[role]) ? timeoutSequence[role] : [];
// ok | timeout-empty（不写交付物后超时）| timeout-with-artifacts（写完交付物后超时）
const behavior = roleBehaviors[role === 'plan' ? planCalls : verifyCalls] || 'ok';
const skipArtifacts = behavior === 'timeout-empty';

const reqMatch = prompt.match(/\.workflow[\\/]reqs[\\/]([^\\/\s]+)/);
const reqDir = reqMatch ? reqMatch[1] : 'REQ-UNKNOWN';
const reqRoot = path.join(process.cwd(), '.workflow', 'reqs', reqDir);
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');

if (role === 'plan' && !skipArtifacts) {
  fs.mkdirSync(path.join(reqRoot, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(reqRoot, '03-plan.md'), '# 实施计划\n\n## 任务\n\n- T01\n', 'utf8');
  let tasks = ['T01'];
  try {
    tasks = JSON.parse(process.env.PIPELINE_PLAN_TASKS || '["T01"]');
  } catch {
    tasks = ['T01'];
  }
  for (const taskId of tasks) {
    fs.writeFileSync(
      path.join(reqRoot, 'tasks', taskId + '.md'),
      '# ' + taskId + '\n\n## 允许修改的文件\n\n- server.mjs\n\n## 自测命令\n\nnode --test\n',
      'utf8',
    );
  }
}

if (role === 'verify' && !skipArtifacts) {
  let sequence = ['PASSED'];
  try {
    sequence = JSON.parse(process.env.PIPELINE_VERIFY_SEQUENCE || '["PASSED"]');
  } catch {
    sequence = ['PASSED'];
  }
  const status = sequence[verifyCalls] || sequence[sequence.length - 1] || 'PASSED';
  const verifyTasks = process.env.PIPELINE_VERIFY_TASKS || 'T01';
  const body = status === 'FAILED'
    ? '\n# 独立验收\n\n未通过：AC-01，关联任务 ' + verifyTasks + '。\n\n返工意见：REWORK-FEEDBACK-MARKER 请修复该问题。\n'
    : '\n# 独立验收\n\n全部通过。\n';
  fs.writeFileSync(path.join(reqRoot, '04-verify.md'), '---\nstatus: ' + status + '\n---\n' + body, 'utf8');
}

emit({ type: 'session', data: { conversation_id: 'mock-conv-' + role + '-' + state.calls.length } });
if (!skipArtifacts) emit({ type: 'text', data: { text: 'mock ' + role + ' completed' } });
if (behavior === 'timeout-empty' || behavior === 'timeout-with-artifacts') {
  emit({ type: 'final', data: { status: 'ERROR', finished_reason: 'PRINT_TIMEOUT', error: 'mock print timeout' } });
  process.exitCode = 3;
} else {
  emit({ type: 'final', data: { status: 'success', finished_reason: 'success', response: 'mock ok' } });
}
`;

const pipelineDshMockScript = String.raw`import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  const stateFile = process.env.PIPELINE_DSH_STATE;
  let state = { calls: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state = { calls: Array.isArray(parsed.calls) ? parsed.calls : [] };
  } catch {
    state = { calls: [] };
  }
  const taskId = (prompt.match(/tasks[\\/](T\d+)\.md/) || [])[1] || 'T??';
  let results = {};
  try {
    results = JSON.parse(process.env.PIPELINE_DSH_RESULTS || '{}');
  } catch {
    results = {};
  }
  const mode = results[taskId] || 'ok';
  state.calls.push({ taskId, args, prompt, mode, pid: process.pid });
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');

  const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
  emit({ type: 'session', sessionId: 'mock-session-' + taskId + '-' + state.calls.length });
  if (mode === 'hang') {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'fail') {
    emit({ type: 'error', message: 'mock dsh task failure: ' + taskId });
    process.exitCode = 1;
    return;
  }
  const runsDir = process.env.PIPELINE_DSH_RUNS_DIR;
  if (runsDir) {
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, taskId + '-report.md'),
      '# ' + taskId + ' 报告\n\nmock dsh 执行成功。\n',
      'utf8',
    );
  }
  emit({ type: 'text', text: 'mock dsh task done: ' + taskId });
  emit({ type: 'final', reason: { kind: 'completed' } });
});
`;

let pipelineMocksPromise = null;

function ensurePipelineMocks() {
  if (!pipelineMocksPromise) {
    pipelineMocksPromise = (async () => {
      const mockRoot = path.join(tempRoot, 'pipeline-mocks');
      await fs.mkdir(mockRoot, { recursive: true });
      const agyPath = path.join(mockRoot, 'mock-agy.mjs');
      const dshScriptPath = path.join(mockRoot, 'mock-pipeline-dsh.mjs');
      const dshWrapperPath = path.join(mockRoot, 'mock-pipeline-dsh.cmd');
      await fs.writeFile(agyPath, pipelineAgyMockScript, 'utf8');
      await fs.writeFile(dshScriptPath, pipelineDshMockScript, 'utf8');
      await fs.writeFile(
        dshWrapperPath,
        `@echo off\r\n"${process.execPath}" "${dshScriptPath}" %*\r\n`,
        'utf8',
      );
      return { agyPath, dshWrapperPath };
    })();
  }
  return pipelineMocksPromise;
}

async function readJsonFileSafe(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function waitForPipeline(baseUrl, params, predicate, timeoutMs = 120_000) {
  const query = new URLSearchParams(params).toString();
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await requestJson(baseUrl, `/api/pipeline/status?${query}`);
    if (last.status === 200 && predicate(last.body)) return last.body;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待流水线状态超时: ${JSON.stringify(last)}`);
}

function pipelineTerminal(body) {
  const status = body.activeRun?.status || body.persistedState?.status;
  return ['PASSED', 'FAILED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED'].includes(status);
}

function parseSsePayload(text) {
  return text
    .split(/\n\n/)
    .flatMap((block) => block.split(/\r?\n/))
    .filter((line) => line.startsWith('data: '))
    .map((line) => {
      try {
        return JSON.parse(line.slice(6));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitForMockCall(stateFile, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readJsonFileSafe(stateFile);
    const calls = state?.calls || [];
    if (predicate(calls)) return calls;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待 mock 调用超时: ${stateFile}`);
}

async function waitForProcessExit(pid, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function startPipeline(server, workspace, reqDir, extra = {}) {
  return requestJson(server.baseUrl, '/api/pipeline/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workDir: workspace, reqDir, ...extra }),
  });
}

async function stopPipeline(server, workspace, reqDir, runId) {
  return requestJson(server.baseUrl, '/api/pipeline/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workDir: workspace, reqDir, runId }),
  });
}

async function readPipelineEvents(server, workspace, reqDir, runId) {
  const res = await fetch(
    `${server.baseUrl}/api/pipeline/stream?${new URLSearchParams({ workDir: workspace, reqDir, runId })}`,
    { signal: AbortSignal.timeout(10_000) },
  );
  assert.equal(res.status, 200);
  return parseSsePayload(await res.text());
}

const READY_PRD = `---
status: READY
---

# 流水线测试需求

## In Scope

- 自动化流水线

## Out of Scope

- 前端页面

## 验收标准

- AC-01：流水线可运行
`;

async function startPipelineCase({ prefix, prd = READY_PRD, reqDir = 'REQ-TEST', agyPath = null, serverOptions = {} }) {
  const workspace = await makeWorkspace(prefix);
  await registerWorkspace(workspace);
  await writeReqFile(workspace, reqDir, '02-prd.md', prd);
  const mocks = await ensurePipelineMocks();
  const markerRoot = await fs.mkdtemp(path.join(tempRoot, `${prefix}state-`));
  const agyStateFile = path.join(markerRoot, 'agy-state.json');
  const dshStateFile = path.join(markerRoot, 'dsh-state.json');
  const runsDir = path.join(workspace, '.workflow', 'reqs', reqDir, 'runs');
  const original = {
    AGY_BIN: process.env.AGY_BIN,
    DSH_BIN: process.env.DSH_BIN,
    PIPELINE_AGY_STATE: process.env.PIPELINE_AGY_STATE,
    PIPELINE_DSH_STATE: process.env.PIPELINE_DSH_STATE,
    PIPELINE_DSH_RUNS_DIR: process.env.PIPELINE_DSH_RUNS_DIR,
    PIPELINE_DSH_RESULTS: process.env.PIPELINE_DSH_RESULTS,
    PIPELINE_PLAN_TASKS: process.env.PIPELINE_PLAN_TASKS,
    PIPELINE_VERIFY_SEQUENCE: process.env.PIPELINE_VERIFY_SEQUENCE,
    PIPELINE_VERIFY_TASKS: process.env.PIPELINE_VERIFY_TASKS,
    PIPELINE_AGY_TIMEOUT_SEQUENCE: process.env.PIPELINE_AGY_TIMEOUT_SEQUENCE,
    AGY_RETRY_DELAY_MS: process.env.AGY_RETRY_DELAY_MS,
  };
  process.env.AGY_BIN = agyPath || mocks.agyPath;
  process.env.DSH_BIN = mocks.dshWrapperPath;
  process.env.PIPELINE_AGY_STATE = agyStateFile;
  process.env.PIPELINE_DSH_STATE = dshStateFile;
  process.env.PIPELINE_DSH_RUNS_DIR = runsDir;
  process.env.PIPELINE_DSH_RESULTS = '{}';
  process.env.PIPELINE_PLAN_TASKS = '["T01"]';
  process.env.PIPELINE_VERIFY_SEQUENCE = '["PASSED"]';
  process.env.PIPELINE_VERIFY_TASKS = 'T01';
  process.env.PIPELINE_AGY_TIMEOUT_SEQUENCE = '{}';
  process.env.AGY_RETRY_DELAY_MS = '10';
  const server = await startServer(serverOptions);
  return {
    workspace,
    reqDir,
    reqRoot: path.join(workspace, '.workflow', 'reqs', reqDir),
    runsDir,
    agyStateFile,
    dshStateFile,
    server,
    async restore() {
      const persisted = await readJsonFileSafe(path.join(workspace, '.workflow', 'reqs', reqDir, 'runs', 'pipeline-state.json'));
      if (persisted?.runId && !['PASSED', 'FAILED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED'].includes(persisted.status)) {
        await stopPipeline(server, workspace, reqDir, persisted.runId).catch(() => {});
      }
      await server.close();
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

function assertPipelineEventShape(event) {
  assert.equal(typeof event.ts, 'string');
  assert.ok(['pipeline', 'agy', 'dsh'].includes(event.source), `非法 source: ${event.source}`);
  assert.equal(typeof event.level, 'string');
  assert.equal(typeof event.kind, 'string');
  assert.equal(typeof event.text, 'string');
  assert.equal(typeof event.phase, 'string');
}

test('AC-02: PRD DRAFT/缺失/缺 AC 时 start 返回 400 且不启动任何子进程', { timeout: 30_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-gate-' });
  try {
    const draft = READY_PRD.replace('status: READY', 'status: DRAFT');
    const noAc = READY_PRD.replace(/\n- AC-01：流水线可运行\n/, '\n');
    const variants = [draft, null, noAc];
    for (const prd of variants) {
      if (prd === null) {
        await fs.rm(path.join(ctx.reqRoot, '02-prd.md'), { force: true });
      } else {
        await writeReqFile(ctx.workspace, ctx.reqDir, '02-prd.md', prd);
      }
      const res = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.ok, false);
      assert.ok(Array.isArray(res.body.issues) && res.body.issues.length > 0, '缺少 issues');
      assert.equal(await readJsonFileSafe(ctx.agyStateFile), null, '不应启动 agy');
      assert.equal(await readJsonFileSafe(ctx.dshStateFile), null, '不应启动 dsh');
    }
    const tasksOnly = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'tasks_only' });
    assert.equal(tasksOnly.status, 400, JSON.stringify(tasksOnly.body));
    assert.match(tasksOnly.body.error, /tasks\/T\*\.md/);
    assert.equal(await readJsonFileSafe(ctx.agyStateFile), null, 'tasks_only 缺任务书不应启动 agy');
    assert.equal(await readJsonFileSafe(ctx.dshStateFile), null, 'tasks_only 缺任务书不应启动 dsh');
  } finally {
    await ctx.restore();
  }
});

test('AC-03: full 模式端到端完成并落盘，规划/验收 agy 均为全新会话', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-full-' });
  try {
    process.env.PIPELINE_PLAN_TASKS = '["T01"]';
    process.env.PIPELINE_VERIFY_SEQUENCE = '["PASSED"]';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.runId;
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId },
      pipelineTerminal,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'PASSED');
    assert.equal(status.persistedState?.status, 'PASSED');

    for (const relPath of ['03-plan.md', 'tasks/T01.md', 'runs/T01-report.md', '04-verify.md', 'runs/pipeline-state.json']) {
      const stat = await fs.stat(path.join(ctx.reqRoot, relPath));
      assert.ok(stat.size > 0, `${relPath} 未落盘`);
    }
    const persisted = await readJsonFileSafe(path.join(ctx.reqRoot, 'runs', 'pipeline-state.json'));
    assert.equal(persisted.status, 'PASSED');
    assert.equal(persisted.runId, runId);
    const bareStatus = await requestJson(
      ctx.server.baseUrl,
      `/api/pipeline/status?${new URLSearchParams({ workDir: ctx.workspace, reqDir: ctx.reqDir })}`,
    );
    assert.equal(bareStatus.status, 200, JSON.stringify(bareStatus.body));
    assert.equal(bareStatus.body.persistedState?.runId, runId);

    const agyState = await readJsonFileSafe(ctx.agyStateFile);
    const planCalls = agyState.calls.filter((call) => call.role === 'plan');
    const verifyCalls = agyState.calls.filter((call) => call.role === 'verify');
    assert.equal(planCalls.length, 1);
    assert.equal(verifyCalls.length, 1);
    for (const call of [...planCalls, ...verifyCalls]) {
      assert.ok(!call.args.includes('--conversation'), 'agy 不应传 --conversation');
      assert.ok(!call.args.includes('-c'), 'agy 不应传 -c');
      assert.ok(!call.args.includes('-r'), 'agy 不应传 -r');
    }

    const streamRes = await fetch(
      `${ctx.server.baseUrl}/api/pipeline/stream?${new URLSearchParams({ workDir: ctx.workspace, reqDir: ctx.reqDir, runId })}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    assert.equal(streamRes.status, 200);
    const events = parseSsePayload(await streamRes.text());
    assert.ok(events.length > 0);
    for (const event of events) assertPipelineEventShape(event);
    assert.ok(events.some((event) => event.source === 'agy'));
    assert.ok(events.some((event) => event.source === 'dsh'));
    assert.ok(events.some((event) => event.kind === 'terminal' && event.status === 'PASSED'));
  } finally {
    await ctx.restore();
  }
});

test('AC-07(1): 首验 FAILED 后按 T01 返工并复用会话，复验 PASSED', { timeout: 180_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-rework-' });
  try {
    process.env.PIPELINE_PLAN_TASKS = '["T01"]';
    process.env.PIPELINE_VERIFY_SEQUENCE = '["FAILED", "PASSED"]';
    process.env.PIPELINE_VERIFY_TASKS = 'T01';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, {
      mode: 'full',
      maxReworkRounds: 2,
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'PASSED');
    assert.equal(status.activeRun?.reworkRound || status.persistedState?.reworkRound, 1);

    const dshCalls = await waitForMockCall(ctx.dshStateFile, (calls) => calls.length >= 2);
    assert.deepEqual(dshCalls.map((call) => call.taskId), ['T01', 'T01']);
    assert.ok(dshCalls[1].args.includes('--session-id'), '返工未复用 session');
    assert.ok(dshCalls[1].args.includes('mock-session-T01-1'), '返工 session 不正确');
    assert.match(dshCalls[1].prompt, /REWORK-FEEDBACK-MARKER/);

    const agyState = await readJsonFileSafe(ctx.agyStateFile);
    assert.equal(agyState.calls.filter((call) => call.role === 'verify').length, 2);
  } finally {
    await ctx.restore();
  }
});

test('AC-07(2): 持续 FAILED 且 maxReworkRounds=2 时恰好 3 次验收并熔断', { timeout: 180_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-fail-' });
  try {
    process.env.PIPELINE_PLAN_TASKS = '["T01"]';
    process.env.PIPELINE_VERIFY_SEQUENCE = '["FAILED", "FAILED", "FAILED"]';
    process.env.PIPELINE_VERIFY_TASKS = 'T01';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, {
      mode: 'full',
      maxReworkRounds: 2,
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'FAILED');
    assert.equal(status.activeRun?.reworkRound || status.persistedState?.reworkRound, 2);

    const agyState = await readJsonFileSafe(ctx.agyStateFile);
    assert.equal(agyState.calls.filter((call) => call.role === 'verify').length, 3);
    const dshCalls = await waitForMockCall(ctx.dshStateFile, (calls) => calls.length >= 3);
    assert.equal(dshCalls.length, 3);
  } finally {
    await ctx.restore();
  }
});

test('T04: start 的 agyTimeoutMinutes/agyMaxRetries 继承 req-config.json 且显式参数优先', { timeout: 90_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-agy-cfg-' });
  try {
    await fs.writeFile(
      path.join(ctx.reqRoot, 'req-config.json'),
      JSON.stringify({ agyTimeoutMinutes: 45, agyMaxRetries: 0 }),
      'utf8',
    );
    process.env.PIPELINE_AGY_TIMEOUT_SEQUENCE = JSON.stringify({
      plan: ['ok', 'ok', 'timeout-empty', 'timeout-empty', 'timeout-empty', 'ok'],
    });
    const runOnce = async (extra) => {
      await fs.rm(path.join(ctx.reqRoot, '03-plan.md'), { force: true });
      await fs.rm(path.join(ctx.reqRoot, 'tasks'), { recursive: true, force: true });
      const before = ((await readJsonFileSafe(ctx.agyStateFile))?.calls || [])
        .filter((call) => call.role === 'plan').length;
      const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'plan_only', ...extra });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const runId = started.body.runId;
      const status = await waitForPipeline(
        ctx.server.baseUrl,
        { workDir: ctx.workspace, reqDir: ctx.reqDir, runId },
        pipelineTerminal,
        60_000,
      );
      const calls = ((await readJsonFileSafe(ctx.agyStateFile))?.calls || [])
        .filter((call) => call.role === 'plan')
        .slice(before);
      return {
        status: status.activeRun?.status || status.persistedState?.status,
        calls,
        events: await readPipelineEvents(ctx.server, ctx.workspace, ctx.reqDir, runId),
      };
    };

    const inherited = await runOnce({});
    assert.equal(inherited.status, 'PASSED');
    assert.equal(inherited.calls.length, 1);
    assert.equal(getFlagValue(inherited.calls[0].args, '--print-timeout'), '45m');

    const explicitTimeout = await runOnce({ agyTimeoutMinutes: 7 });
    assert.equal(explicitTimeout.status, 'PASSED');
    assert.equal(getFlagValue(explicitTimeout.calls[0].args, '--print-timeout'), '7m');

    const inheritedRetries = await runOnce({});
    assert.equal(inheritedRetries.status, 'FAILED');
    assert.equal(inheritedRetries.calls.length, 1, 'req-config.json 的 agyMaxRetries=0 不应触发重试');
    assert.equal(inheritedRetries.events.filter((event) => event.kind === 'agy_retry').length, 0);
    assert.match(inheritedRetries.events.find((event) => event.kind === 'error')?.text || '', /超时/);

    const explicitRetries = await runOnce({ agyMaxRetries: 2 });
    assert.equal(explicitRetries.status, 'PASSED');
    assert.equal(explicitRetries.calls.length, 3, '显式 agyMaxRetries=2 应覆盖配置的 0');
    assert.equal(explicitRetries.events.filter((event) => event.kind === 'agy_retry').length, 2);
  } finally {
    await ctx.restore();
  }
});

test('T04: 规划/验收 agy 超时但已生成有效交付物时按现有结论继续', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-agy-recover-' });
  try {
    process.env.PIPELINE_AGY_TIMEOUT_SEQUENCE = JSON.stringify({
      plan: ['timeout-with-artifacts'],
      verify: ['timeout-with-artifacts'],
    });
    process.env.PIPELINE_PLAN_TASKS = '["T01"]';
    process.env.PIPELINE_VERIFY_SEQUENCE = '["PASSED"]';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.runId;
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId },
      pipelineTerminal,
      45_000,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'PASSED');

    const agyState = await readJsonFileSafe(ctx.agyStateFile);
    const planCalls = agyState.calls.filter((call) => call.role === 'plan');
    const verifyCalls = agyState.calls.filter((call) => call.role === 'verify');
    assert.equal(planCalls.length, 1, '规划已产出有效交付物不应重跑');
    assert.equal(verifyCalls.length, 1, '验收已产出合法 04-verify.md 不应重跑');
    assert.match(planCalls[0].prompt, /完成规划拆解/);
    assert.doesNotMatch(planCalls[0].prompt, /上一轮规划会话超时中断/);

    const events = await readPipelineEvents(ctx.server, ctx.workspace, ctx.reqDir, runId);
    assert.equal(events.filter((event) => event.kind === 'agy_artifact_recovered').length, 2);
    assert.equal(events.filter((event) => event.kind === 'agy_retry').length, 0);
    assert.ok(events.some((event) => event.phase === 'EXECUTING_TASKS'), '超时恢复后应继续执行任务');
    assert.ok(
      events.filter((event) => event.kind === 'agy_artifact_recovered')
        .every((event) => event.level === 'warn' && event.text.length > 0),
    );
  } finally {
    await ctx.restore();
  }
});

test('T04: 规划/验收首轮超时且无有效交付物时各重试一次', { timeout: 90_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-agy-retry-' });
  try {
    process.env.PIPELINE_AGY_TIMEOUT_SEQUENCE = JSON.stringify({
      plan: ['timeout-empty', 'ok'],
      verify: ['timeout-empty', 'ok'],
    });
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.runId;
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId },
      pipelineTerminal,
      60_000,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'PASSED');

    const agyState = await readJsonFileSafe(ctx.agyStateFile);
    const planCalls = agyState.calls.filter((call) => call.role === 'plan');
    const verifyCalls = agyState.calls.filter((call) => call.role === 'verify');
    assert.equal(planCalls.length, 2, '默认 agyMaxRetries=1 应重试一次规划');
    assert.equal(verifyCalls.length, 2, '默认 agyMaxRetries=1 应重试一次验收');
    assert.match(planCalls[1].prompt, /上一轮规划会话超时中断/);
    assert.match(planCalls[1].prompt, /只补全缺失或为空的部分/);
    assert.match(verifyCalls[1].prompt, /上一轮验收会话超时中断/);
    assert.match(verifyCalls[1].prompt, /不要从头重写/);

    const events = await readPipelineEvents(ctx.server, ctx.workspace, ctx.reqDir, runId);
    assert.equal(events.filter((event) => event.kind === 'agy_retry').length, 2);
    assert.equal(events.filter((event) => event.kind === 'agy_artifact_recovered').length, 0);
    assert.ok(events.some((event) => event.kind === 'agy_retry' && event.phase === 'PLANNING'));
    assert.ok(events.some((event) => event.kind === 'agy_retry' && event.phase === 'VERIFYING'));
  } finally {
    await ctx.restore();
  }
});

test('AC-08: T01 通过、T02 失败后 resume 跳过规划与 T01，从 T02 继续至 PASSED', { timeout: 90_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-resume-' });
  try {
    process.env.PIPELINE_PLAN_TASKS = '["T01", "T02"]';
    process.env.PIPELINE_VERIFY_SEQUENCE = '["PASSED"]';
    process.env.PIPELINE_DSH_RESULTS = '{"T02": "fail"}';
    const first = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full', autoSelfHeal: false });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstStatus = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: first.body.runId },
      pipelineTerminal,
    );
    assert.equal(firstStatus.activeRun?.status || firstStatus.persistedState?.status, 'FAILED');
    let dshCalls = await waitForMockCall(ctx.dshStateFile, (calls) => calls.length >= 2);
    assert.deepEqual(dshCalls.map((call) => call.taskId), ['T01', 'T02']);

    const agyAfterFirst = await readJsonFileSafe(ctx.agyStateFile);
    assert.equal(agyAfterFirst.calls.filter((call) => call.role === 'plan').length, 1);

    process.env.PIPELINE_DSH_RESULTS = '{}';
    const resumed = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'resume', autoSelfHeal: false });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const resumedStatus = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: resumed.body.runId },
      pipelineTerminal,
    );
    assert.equal(resumedStatus.activeRun?.status || resumedStatus.persistedState?.status, 'PASSED');
    dshCalls = await waitForMockCall(ctx.dshStateFile, (calls) => calls.length >= 3);
    assert.deepEqual(dshCalls.map((call) => call.taskId), ['T01', 'T02', 'T02']);
    const agyAfterResume = await readJsonFileSafe(ctx.agyStateFile);
    assert.equal(agyAfterResume.calls.filter((call) => call.role === 'plan').length, 1, 'resume 不应重跑规划');
    assert.equal(agyAfterResume.calls.filter((call) => call.role === 'verify').length, 1);
  } finally {
    await ctx.restore();
  }
});

test('AC-09: 并发 409、未注册工作区 403、非法 reqDir 400、跨需求 403、恶意 Origin 403', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-security-' });
  const otherWorkspace = await makeWorkspace('pipeline-unregistered-');
  let runId = '';
  try {
    process.env.PIPELINE_PLAN_TASKS = '["T01"]';
    process.env.PIPELINE_DSH_RESULTS = '{"T01": "hang"}';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    runId = started.body.runId;
    await waitForMockCall(ctx.dshStateFile, (calls) => calls.some((call) => call.mode === 'hang'));

    const conflict = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));

    const dshConflict = await requestJson(ctx.server.baseUrl, '/api/jobs/run-dsh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, taskId: 'T01' }),
    });
    assert.equal(dshConflict.status, 409, JSON.stringify(dshConflict.body));

    const unregistered = await startPipeline(ctx.server, otherWorkspace, ctx.reqDir, { mode: 'full' });
    assert.equal(unregistered.status, 403, JSON.stringify(unregistered.body));

    const illegalReq = await startPipeline(ctx.server, ctx.workspace, '../escape', { mode: 'full' });
    assert.equal(illegalReq.status, 400, JSON.stringify(illegalReq.body));

    const crossParams = new URLSearchParams({ workDir: ctx.workspace, reqDir: 'REQ-OTHER', runId });
    const crossStatus = await requestJson(ctx.server.baseUrl, `/api/pipeline/status?${crossParams}`);
    assert.equal(crossStatus.status, 403, JSON.stringify(crossStatus.body));
    const crossStop = await requestJson(ctx.server.baseUrl, '/api/pipeline/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: 'REQ-OTHER', runId }),
    });
    assert.equal(crossStop.status, 403, JSON.stringify(crossStop.body));
    const crossStream = await requestJson(ctx.server.baseUrl, `/api/pipeline/stream?${crossParams}`);
    assert.equal(crossStream.status, 403, JSON.stringify(crossStream.body));

    const evilOrigin = await requestJson(ctx.server.baseUrl, '/api/pipeline/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, mode: 'full' }),
    });
    assert.equal(evilOrigin.status, 403, JSON.stringify(evilOrigin.body));
  } finally {
    if (runId) await stopPipeline(ctx.server, ctx.workspace, ctx.reqDir, runId).catch(() => {});
    await ctx.restore();
  }
});

test('AC-10: stop 返回 200，子进程 2s 内退出，状态 CANCELLED 且 SSE 收到终态并关闭', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-stop-' });
  let runId = '';
  try {
    process.env.PIPELINE_PLAN_TASKS = '["T01"]';
    process.env.PIPELINE_DSH_RESULTS = '{"T01": "hang"}';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    runId = started.body.runId;
    const dshCalls = await waitForMockCall(ctx.dshStateFile, (calls) => calls.some((call) => call.mode === 'hang'));
    const hangingPid = dshCalls.find((call) => call.mode === 'hang').pid;

    const streamUrl = `${ctx.server.baseUrl}/api/pipeline/stream?${new URLSearchParams({
      workDir: ctx.workspace,
      reqDir: ctx.reqDir,
      runId,
    })}`;
    const streamPromise = fetch(streamUrl, { signal: AbortSignal.timeout(10_000) }).then(async (res) => {
      assert.equal(res.status, 200);
      return res.text();
    });
    await new Promise((resolve) => setTimeout(resolve, 150));

    const stopped = await stopPipeline(ctx.server, ctx.workspace, ctx.reqDir, runId);
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.status, 'CANCELLED');
    assert.equal(await waitForProcessExit(hangingPid), true, '活跃子进程未在 2.5s 内退出');

    const streamText = await streamPromise;
    const events = parseSsePayload(streamText);
    assert.ok(events.some((event) => event.kind === 'terminal' && event.status === 'CANCELLED'));
    for (const event of events) assertPipelineEventShape(event);

    const persisted = await readJsonFileSafe(path.join(ctx.runsDir, 'pipeline-state.json'));
    assert.equal(persisted.status, 'CANCELLED');
    assert.equal(persisted.runId, runId);
    const status = await requestJson(
      ctx.server.baseUrl,
      `/api/pipeline/status?${new URLSearchParams({ workDir: ctx.workspace, reqDir: ctx.reqDir, runId })}`,
    );
    assert.equal(status.status, 200);
    assert.equal(status.body.activeRun?.status || status.body.persistedState?.status, 'CANCELLED');
  } finally {
    if (runId) await stopPipeline(ctx.server, ctx.workspace, ctx.reqDir, runId).catch(() => {});
    await ctx.restore();
  }
});

// ---------------------------------------------------------------------------
// T03 高级配置：req-config.json 原子持久化、DSH 推理强度透传与流水线继承
// ---------------------------------------------------------------------------

// 可调参数用 null 表示「未自定义」（沿用老配置文件的语义）。
const EMPTY_REQ_CONFIG = {
  agyModel: '',
  agyEffort: '',
  dshProvider: '',
  dshModel: '',
  dshEffort: '',
  dshIdleTimeoutSeconds: null,
  dshHardTimeoutSeconds: null,
  dshMaxResumeRetries: null,
  agyTimeoutMinutes: null,
  agyMaxRetries: null,
  taskOverrides: {},
  autoSelfHeal: true,
  selfHealResumeMode: 'auto',
  maxParallelTasks: null,
  scopeEnforcement: 'warn',
  scopeIgnoreGlobs: [],
};

// 未落盘 req-config.json 时，detail/scan 返回 DEFAULT_REQ_CONFIG（含默认 stages 路由对象）。
const DEFAULT_REQ_CONFIG_VIEW = { ...EMPTY_REQ_CONFIG, stages: {} };

const runDshMockScript = String.raw`param(
    [string]$ReqDir = '',
    [string]$TaskId = '',
    [string]$TaskFile = '',
    [string]$SessionId = '',
    [string]$Feedback = '',
    [string]$FeedbackFile = '',
    [string]$WorkDir = '',
    [int]$TimeoutSeconds = 0,
    [string]$PermissionMode = '',
    [string]$ApprovalPolicy = '',
    [string[]]$AddDir = @(),
    [string]$Provider = '',
    [string]$Model = '',
    [string]$DshBin = '',
    [string]$ReasoningEffort = '',
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Rest = @()
)

$ErrorActionPreference = 'Stop'
try {
    $values = @{}
    foreach ($key in $PSBoundParameters.Keys) {
        $values[$key] = [string]$PSBoundParameters[$key]
    }
    $envEffort = ''
    if (-not [string]::IsNullOrEmpty($env:DSH_REASONING_EFFORT)) {
        $envEffort = [string]$env:DSH_REASONING_EFFORT
    }
    $stateJson = ([ordered]@{
        taskId = $TaskId
        provider = $Provider
        model = $Model
        reasoningEffort = $ReasoningEffort
        envReasoningEffort = $envEffort
        bound = @($PSBoundParameters.Keys)
        values = $values
        workDir = $WorkDir
        reqDir = $ReqDir
    } | ConvertTo-Json -Depth 8 -Compress)
    $stateDir = [string]$env:MOCK_RUN_DSH_STATE_DIR
    if (-not [string]::IsNullOrWhiteSpace($stateDir)) {
        [System.IO.Directory]::CreateDirectory($stateDir) | Out-Null
        $stateFile = Join-Path $stateDir ((Get-Date -Format 'yyyyMMddHHmmssfff') + '-' + [guid]::NewGuid().ToString('N') + '.json')
        [System.IO.File]::WriteAllText($stateFile, $stateJson, (New-Object System.Text.UTF8Encoding($false)))
    }

    $reqRoot = Join-Path (Join-Path $WorkDir '.workflow\reqs') $ReqDir
    $runsDir = Join-Path $reqRoot 'runs'
    [System.IO.Directory]::CreateDirectory($runsDir) | Out-Null
    $reportPath = Join-Path $runsDir ($TaskId + '-report.md')
    $reportText = '# ' + $TaskId + ' report' + [Environment]::NewLine + [Environment]::NewLine + 'mock run-dsh completed.' + [Environment]::NewLine
    [System.IO.File]::WriteAllText($reportPath, $reportText, (New-Object System.Text.UTF8Encoding($false)))

    $sessionJson = '{"type":"session","sessionId":"mock-run-dsh-' + $PID + '"}'
    [Console]::Out.WriteLine($sessionJson)
    [Console]::Out.WriteLine('{"type":"text","text":"mock run-dsh completed"}')
    [Console]::Out.WriteLine('{"type":"final","reason":{"kind":"completed"},"ok":true,"exit_code":0,"session_id":"mock-run-dsh-' + $PID + '"}')
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
`;

let runDshMockPromise = null;

async function ensureRunDshMock() {
  if (!runDshMockPromise) {
    runDshMockPromise = (async () => {
      const root = path.join(tempRoot, 'run-dsh-mock');
      await fs.mkdir(root, { recursive: true });
      const scriptPath = path.join(root, 'mock-run-dsh.ps1');
      await fs.writeFile(scriptPath, runDshMockScript, 'utf8');
      return { scriptPath };
    })();
  }
  return runDshMockPromise;
}

async function resetRunDshState(stateDir) {
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.mkdir(stateDir, { recursive: true });
}

async function readRunDshRecords(stateDir) {
  const names = (await fs.readdir(stateDir).catch(() => []))
    .filter((name) => name.endsWith('.json'))
    .sort();
  const records = [];
  for (const name of names) {
    const record = await readJsonFileSafe(path.join(stateDir, name));
    if (record) records.push(record);
  }
  return records;
}

function getFlagValue(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

async function putReqConfig(baseUrl, body, headers = {}) {
  return requestJson(baseUrl, '/api/reqs/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('AC-06: 高级配置原子持久化、回读与校验、安全边界', { timeout: 90_000 }, async () => {
  const workspace = await makeWorkspace('req-config-');
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-CFG', '02-prd.md', READY_PRD);
  await writeReqFile(workspace, 'REQ-CFG', 'tasks/T01.md', '# T01 任务书\n');
  const reqConfigPath = path.join(workspace, '.workflow', 'reqs', 'REQ-CFG', 'req-config.json');
  const server = await startServer();
  try {
    const detailUrl = `/api/reqs/detail?${new URLSearchParams({ workDir: workspace, reqDir: 'REQ-CFG' })}`;
    const initial = await requestJson(server.baseUrl, detailUrl);
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.deepEqual(initial.body.reqConfig, DEFAULT_REQ_CONFIG_VIEW);

    const first = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-CFG',
      config: {
        agyModel: '  agy-model  ',
        agyEffort: ' xhigh ',
        dshProvider: ' compc ',
        dshModel: ' dsh-model ',
        dshEffort: ' high ',
      },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const expectedFirst = {
      ...EMPTY_REQ_CONFIG,
      agyModel: 'agy-model',
      agyEffort: 'xhigh',
      dshProvider: 'compc',
      dshModel: 'dsh-model',
      dshEffort: 'high',
    };
    assert.deepEqual(first.body.reqConfig, expectedFirst);

    const second = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-CFG',
      advancedConfig: { agyEffort: 'max' },
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.deepEqual(second.body.reqConfig, { ...EMPTY_REQ_CONFIG, agyEffort: 'max' });

    const third = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-CFG',
      agyModel: 'top-model',
      agyEffort: 'low',
      dshProvider: 'top-provider',
      dshModel: 'top-dsh-model',
      dshEffort: 'medium',
    });
    assert.equal(third.status, 200, JSON.stringify(third.body));
    const expectedTop = {
      ...EMPTY_REQ_CONFIG,
      agyModel: 'top-model',
      agyEffort: 'low',
      dshProvider: 'top-provider',
      dshModel: 'top-dsh-model',
      dshEffort: 'medium',
    };
    assert.deepEqual(third.body.reqConfig, expectedTop);

    assert.deepEqual(JSON.parse(await fs.readFile(reqConfigPath, 'utf8')), expectedTop);
    const reqRootEntries = await fs.readdir(path.join(workspace, '.workflow', 'reqs', 'REQ-CFG'));
    assert.deepEqual(reqRootEntries.filter((name) => name.includes('.tmp')), []);
    const detail = await requestJson(server.baseUrl, detailUrl);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.reqConfig, expectedTop);
    const scanned = await scanSingleRequirementNative(workspace, 'REQ-CFG');
    assert.deepEqual(scanned.reqConfig, expectedTop);

    const invalidConfigs = [
      { agyEffort: 'ultra' },
      { dshEffort: 'ultra' },
      { agyModel: 'bad\nmodel' },
      { dshModel: 'bad\u0000model' },
      { agyModel: 'm'.repeat(121) },
      { dshProvider: 'p'.repeat(65) },
      { dshEffort: 42 },
      [],
      'not-an-object',
      null,
    ];
    for (const config of invalidConfigs) {
      const invalid = await putReqConfig(server.baseUrl, { workDir: workspace, reqDir: 'REQ-CFG', config });
      assert.equal(invalid.status, 400, `非法配置未被拒绝: ${JSON.stringify(config)} -> ${JSON.stringify(invalid.body)}`);
    }
    assert.deepEqual(JSON.parse(await fs.readFile(reqConfigPath, 'utf8')), expectedTop);

    const traversal = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: '../outside',
      config: expectedTop,
    });
    assert.equal(traversal.status, 400, JSON.stringify(traversal.body));

    const missing = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-MISSING',
      config: expectedTop,
    });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));

    const evilOrigin = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-CFG',
      config: { ...expectedTop, agyModel: 'should-not-write' },
    }, { origin: 'http://evil.example' });
    assert.equal(evilOrigin.status, 403, JSON.stringify(evilOrigin.body));
    assert.deepEqual(JSON.parse(await fs.readFile(reqConfigPath, 'utf8')), expectedTop);

    const unregistered = await makeWorkspace('req-config-unregistered-');
    await writeReqFile(unregistered, 'REQ-U', '02-prd.md', READY_PRD);
    const forbiddenPut = await putReqConfig(server.baseUrl, {
      workDir: unregistered,
      reqDir: 'REQ-U',
      config: expectedTop,
    });
    assert.equal(forbiddenPut.status, 403, JSON.stringify(forbiddenPut.body));
    const forbiddenDetail = await requestJson(
      server.baseUrl,
      `/api/reqs/detail?${new URLSearchParams({ workDir: unregistered, reqDir: 'REQ-U' })}`,
    );
    assert.equal(forbiddenDetail.status, 403, JSON.stringify(forbiddenDetail.body));
    const forbiddenInit = await requestJson(server.baseUrl, '/api/reqs/init', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workDir: unregistered,
        reqDir: 'REQ-U-INIT',
        title: '未注册工作区初始化',
        advancedConfig: expectedTop,
      }),
    });
    assert.equal(forbiddenInit.status, 403, JSON.stringify(forbiddenInit.body));
    assert.equal(await pathExists(path.join(unregistered, '.workflow', 'reqs', 'REQ-U-INIT')), false);

    const invalidInitBodies = [
      { advancedConfig: { dshEffort: 'extreme' } },
      { advancedConfig: 'not-an-object' },
      { advancedConfig: { dshModel: 'bad\u0000model' } },
    ];
    for (const extra of invalidInitBodies) {
      const invalidInit = await requestJson(server.baseUrl, '/api/reqs/init', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workDir: workspace,
          reqDir: 'REQ-INIT',
          title: '初始化配置测试',
          ...extra,
        }),
      });
      assert.equal(invalidInit.status, 400, JSON.stringify(invalidInit.body));
      assert.equal(await pathExists(path.join(workspace, '.workflow', 'reqs', 'REQ-INIT')), false);
    }

    const initConfig = {
      agyModel: ' init-agy ',
      agyEffort: 'high',
      dshProvider: ' init-provider ',
      dshModel: ' init-model ',
      dshEffort: 'low',
    };
    const initialized = await requestJson(server.baseUrl, '/api/reqs/init', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workDir: workspace,
        reqDir: 'REQ-INIT',
        title: '初始化配置测试',
        advancedConfig: initConfig,
      }),
    });
    assert.equal(initialized.status, 200, JSON.stringify(initialized.body));
    const expectedInit = {
      ...EMPTY_REQ_CONFIG,
      agyModel: 'init-agy',
      agyEffort: 'high',
      dshProvider: 'init-provider',
      dshModel: 'init-model',
      dshEffort: 'low',
    };
    assert.deepEqual(initialized.body.reqConfig, expectedInit);
    assert.deepEqual(initialized.body.requirement.reqConfig, expectedInit);
    const initRoot = path.join(workspace, '.workflow', 'reqs', 'REQ-INIT');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(initRoot, 'req-config.json'), 'utf8')), expectedInit);
    for (const created of initialized.body.created_files) {
      assert.equal(await pathExists(created), true, `初始化文件未创建: ${created}`);
    }

    await fs.writeFile(reqConfigPath, '{ invalid json', 'utf8');
    const fallbackDetail = await requestJson(server.baseUrl, detailUrl);
    assert.equal(fallbackDetail.status, 200, JSON.stringify(fallbackDetail.body));
    assert.deepEqual(fallbackDetail.body.reqConfig, DEFAULT_REQ_CONFIG_VIEW);
    const fallbackScanned = await scanSingleRequirementNative(workspace, 'REQ-CFG');
    assert.deepEqual(fallbackScanned.reqConfig, DEFAULT_REQ_CONFIG_VIEW);
  } finally {
    await server.close();
  }
});

test('AC-01: 任务级 DSH 覆盖的写入、回读、清除与安全边界', { timeout: 60_000 }, async () => {
  const resolvedDefault = resolveEffectiveTaskDsh({}, 'T01');
  assert.deepEqual(resolvedDefault, {
    provider: 'compc',
    model: 'DeepSeek-V4.1-Flash',
    dshEffort: '',
    overridden: false,
    dshOptions: { provider: '', model: '', dshEffort: '' },
  });
  const resolvedExplicit = resolveEffectiveTaskDsh(
    { dshProvider: 'wb', dshModel: 'deepseek-v4.1-flash', dshEffort: 'low', taskOverrides: { T01: { dshEffort: 'high' } } },
    'T01',
    { provider: 'compc', dshEffort: 'max' },
  );
  assert.deepEqual(resolvedExplicit, {
    provider: 'compc',
    model: 'DeepSeek-V4.1-Flash',
    dshEffort: 'max',
    overridden: true,
    dshOptions: { provider: 'compc', model: 'DeepSeek-V4.1-Flash', dshEffort: 'max' },
  });

  const workspace = await makeWorkspace('task-config-');
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
  await writeReqFile(workspace, 'REQ-T02', 'tasks/T02.md', '# T02 任务书\n');
  const reqRoot = path.join(workspace, '.workflow', 'reqs', 'REQ-T02');
  const configPath = path.join(reqRoot, 'req-config.json');
  const server = await startServer();
  const detailUrl = `/api/reqs/detail?${new URLSearchParams({ workDir: workspace, reqDir: 'REQ-T02' })}`;
  const taskConfig = (body) => requestJson(server.baseUrl, '/api/reqs/task-config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workDir: workspace, reqDir: 'REQ-T02', ...body }),
  });
  try {
    const reqLevel = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-T02',
      config: { dshProvider: 'wb', dshModel: 'deepseek-v4.1-flash', dshEffort: 'low' },
    });
    assert.equal(reqLevel.status, 200, JSON.stringify(reqLevel.body));

    const full = await taskConfig({ taskId: 'T01', dshProvider: 'compc', dshModel: 'DeepSeek-V4.1-Flash', dshEffort: 'high' });
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.deepEqual(full.body.taskOverride, { dshProvider: 'compc', dshModel: 'DeepSeek-V4.1-Flash', dshEffort: 'high' });
    assert.deepEqual(full.body.effectiveDsh, { provider: 'compc', model: 'DeepSeek-V4.1-Flash', dshEffort: 'high', overridden: true });
    assert.deepEqual(full.body.reqConfig.taskOverrides, { T01: { dshProvider: 'compc', dshModel: 'DeepSeek-V4.1-Flash', dshEffort: 'high' } });
    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')).taskOverrides, full.body.reqConfig.taskOverrides);

    // 只覆盖 dshModel 时，provider/effort 继续继承需求级默认值。
    const partial = await taskConfig({ taskId: 'T02', dshModel: 'deepseek-v4.1-flash' });
    assert.equal(partial.status, 200, JSON.stringify(partial.body));
    assert.deepEqual(partial.body.taskOverride, { dshModel: 'deepseek-v4.1-flash' });
    assert.deepEqual(partial.body.effectiveDsh, { provider: 'wb', model: 'deepseek-v4.1-flash', dshEffort: 'low', overridden: true });

    const detail = await requestJson(server.baseUrl, detailUrl);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const taskById = Object.fromEntries(detail.body.tasks.map((task) => [task.taskId, task]));
    assert.deepEqual(taskById.T01.effectiveDsh, { provider: 'compc', model: 'DeepSeek-V4.1-Flash', dshEffort: 'high', overridden: true });
    assert.deepEqual(taskById.T02.effectiveDsh, { provider: 'wb', model: 'deepseek-v4.1-flash', dshEffort: 'low', overridden: true });
    assert.deepEqual(detail.body.reqConfig.taskOverrides, {
      T01: { dshProvider: 'compc', dshModel: 'DeepSeek-V4.1-Flash', dshEffort: 'high' },
      T02: { dshModel: 'deepseek-v4.1-flash' },
    });

    // 旧前端保存高级配置时不带 taskOverrides/autoSelfHeal，文件中的既有值必须保留。
    const preserved = await putReqConfig(server.baseUrl, {
      workDir: workspace,
      reqDir: 'REQ-T02',
      config: {
        agyModel: 'agy-next',
        dshProvider: 'wb',
        dshModel: 'deepseek-v4.1-flash',
        dshEffort: 'low',
      },
    });
    assert.equal(preserved.status, 200, JSON.stringify(preserved.body));
    assert.deepEqual(preserved.body.reqConfig.taskOverrides, detail.body.reqConfig.taskOverrides);
    assert.equal(preserved.body.reqConfig.autoSelfHeal, true);

    for (const invalid of [
      { taskOverrides: [] },
      { taskOverrides: 'not-an-object' },
      { taskOverrides: { '../etc': { dshModel: 'x' } } },
      { taskOverrides: { T01: 'not-an-object' } },
      { taskOverrides: { T01: { dshEffort: 'extreme' } } },
      { taskOverrides: { T01: { dshProvider: 'p'.repeat(65) } } },
      { taskOverrides: { T01: { dshModel: 'bad\u0000model' } } },
      { autoSelfHeal: 'yes' },
    ]) {
      const bad = await putReqConfig(server.baseUrl, { workDir: workspace, reqDir: 'REQ-T02', config: invalid });
      assert.equal(bad.status, 400, `${JSON.stringify(invalid)} => ${JSON.stringify(bad.body)}`);
    }

    // 非法模型参数与恶意 Origin 同样在接口层被拒绝，且不改写已存覆盖。
    for (const invalid of [
      { taskId: 'T01', dshEffort: 'extreme' },
      { taskId: 'T01', dshProvider: 'p'.repeat(65) },
      { taskId: 'T01', dshModel: 'bad\u0000model' },
    ]) {
      const badTask = await taskConfig(invalid);
      assert.equal(badTask.status, 400, `${JSON.stringify(invalid)} => ${JSON.stringify(badTask.body)}`);
    }
    const evilOrigin = await requestJson(server.baseUrl, '/api/reqs/task-config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ workDir: workspace, reqDir: 'REQ-T02', taskId: 'T01', dshEffort: 'max' }),
    });
    assert.equal(evilOrigin.status, 403, JSON.stringify(evilOrigin.body));
    assert.deepEqual(
      JSON.parse(await fs.readFile(configPath, 'utf8')).taskOverrides,
      detail.body.reqConfig.taskOverrides,
    );

    const cleared = await taskConfig({ taskId: 'T01' });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.taskOverride, null);
    assert.deepEqual(cleared.body.effectiveDsh, { provider: 'wb', model: 'deepseek-v4.1-flash', dshEffort: 'low', overridden: false });
    assert.equal('T01' in cleared.body.reqConfig.taskOverrides, false);
    assert.equal('T01' in JSON.parse(await fs.readFile(configPath, 'utf8')).taskOverrides, false);

    const unsafeTask = await taskConfig({ taskId: '../etc' });
    assert.equal(unsafeTask.status, 400, JSON.stringify(unsafeTask.body));
    const missingReq = await taskConfig({ taskId: 'T01', reqDir: 'REQ-NONE' });
    assert.equal(missingReq.status, 404, JSON.stringify(missingReq.body));

    const unregistered = await makeWorkspace('task-config-unreg-');
    await writeReqFile(unregistered, 'REQ-X', 'tasks/T01.md', '# T01\n');
    const denied = await requestJson(server.baseUrl, '/api/reqs/task-config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workDir: unregistered, reqDir: 'REQ-X', taskId: 'T01', dshEffort: 'high' }),
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(await pathExists(path.join(unregistered, '.workflow', 'reqs', 'REQ-X', 'req-config.json')), false);
  } finally {
    await server.close();
  }
});

test('AC-01: 运行中流水线时 PUT /api/reqs/task-config 返回 409 且不改写配置', { timeout: 90_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'task-config-conflict-' });
  const configPath = path.join(ctx.reqRoot, 'req-config.json');
  let runId = '';
  try {
    const reqLevel = await putReqConfig(ctx.server.baseUrl, {
      workDir: ctx.workspace,
      reqDir: ctx.reqDir,
      config: { dshProvider: 'wb', dshModel: 'deepseek-v4.1-flash', dshEffort: 'low' },
    });
    assert.equal(reqLevel.status, 200, JSON.stringify(reqLevel.body));

    process.env.PIPELINE_DSH_RESULTS = '{"T01": "hang"}';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    runId = started.body.runId;
    await waitForMockCall(ctx.dshStateFile, (calls) => calls.some((call) => call.mode === 'hang'));

    const conflict = await requestJson(ctx.server.baseUrl, '/api/reqs/task-config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, taskId: 'T01', dshEffort: 'max' }),
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')).taskOverrides, {});
  } finally {
    if (runId) await stopPipeline(ctx.server, ctx.workspace, ctx.reqDir, runId).catch(() => {});
    await ctx.restore();
  }
});

test('AC-02: 新建任务可携带任务级 DSH 覆盖，非法参数不落盘、未注册工作区被拒绝', { timeout: 60_000 }, async () => {
  const workspace = await makeWorkspace('create-task-');
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
  const reqRoot = path.join(workspace, '.workflow', 'reqs', 'REQ-T02');
  const server = await startServer();
  const detailUrl = `/api/reqs/detail?${new URLSearchParams({ workDir: workspace, reqDir: 'REQ-T02' })}`;
  const createTask = (body) => requestJson(server.baseUrl, '/api/reqs/create-task', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workDir: workspace, reqDir: 'REQ-T02', ...body }),
  });
  try {
    const created = await createTask({
      taskId: 'T02',
      title: '带覆盖',
      dshProvider: 'compc',
      dshModel: 'DeepSeek-V4.1-Flash',
      dshEffort: 'high',
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(await pathExists(path.join(reqRoot, 'tasks', 'T02.md')), true);
    const detailAfterCreate = await requestJson(server.baseUrl, detailUrl);
    assert.equal(detailAfterCreate.status, 200, JSON.stringify(detailAfterCreate.body));
    assert.deepEqual(detailAfterCreate.body.reqConfig.taskOverrides.T02, {
      dshProvider: 'compc',
      dshModel: 'DeepSeek-V4.1-Flash',
      dshEffort: 'high',
    });
    const createdTask = detailAfterCreate.body.tasks.find((task) => task.taskId === 'T02');
    assert.deepEqual(createdTask.effectiveDsh, { provider: 'compc', model: 'DeepSeek-V4.1-Flash', dshEffort: 'high', overridden: true });

    // 不带模型字段时不应写入覆盖项，也不应改写已有配置文件。
    const configBefore = await fs.readFile(path.join(reqRoot, 'req-config.json'), 'utf8');
    const plain = await createTask({ taskId: 'T03' });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(await fs.readFile(path.join(reqRoot, 'req-config.json'), 'utf8'), configBefore);
    const plainTask = (await requestJson(server.baseUrl, detailUrl)).body.tasks.find((task) => task.taskId === 'T03');
    assert.deepEqual(plainTask.effectiveDsh, { provider: 'compc', model: 'DeepSeek-V4.1-Flash', dshEffort: '', overridden: false });

    for (const invalid of [
      { taskId: 'T04', dshEffort: 'extreme' },
      { taskId: 'T05', dshModel: 'bad\u0000model' },
      { taskId: 'T06', dshProvider: 'p'.repeat(65) },
      { taskId: '../etc' },
    ]) {
      const bad = await createTask(invalid);
      assert.equal(bad.status, 400, `${JSON.stringify(invalid)} => ${JSON.stringify(bad.body)}`);
      if (invalid.taskId !== '../etc') {
        assert.equal(await pathExists(path.join(reqRoot, 'tasks', `${invalid.taskId}.md`)), false);
      }
    }
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(reqRoot, 'req-config.json'), 'utf8')).taskOverrides, {
      T02: { dshProvider: 'compc', dshModel: 'DeepSeek-V4.1-Flash', dshEffort: 'high' },
    });

    const unregistered = await makeWorkspace('create-task-unreg-');
    await writeReqFile(unregistered, 'REQ-X', 'tasks/.keep', '');
    const denied = await requestJson(server.baseUrl, '/api/reqs/create-task', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workDir: unregistered, reqDir: 'REQ-X', taskId: 'T01', dshEffort: 'high' }),
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(await pathExists(path.join(unregistered, '.workflow', 'reqs', 'REQ-X', 'tasks', 'T01.md')), false);
  } finally {
    await server.close();
  }
});

test('AC-06/AC-08: DSH 推理强度校验并透传到 run-dsh.ps1 参数与环境变量', { timeout: 60_000 }, async () => {
  const mock = await ensureRunDshMock();
  const stateDir = await fs.mkdtemp(path.join(tempRoot, 'run-dsh-state-'));
  const previousScript = process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT;
  process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = mock.scriptPath;
  process.env.MOCK_RUN_DSH_STATE_DIR = stateDir;
  const ctx = await startDshCase({ prefix: 'dsh-effort-' });
  try {
    await resetRunDshState(stateDir);
    const high = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      provider: 'compc',
      model: 'model-high',
      dshEffort: 'high',
    });
    assert.equal(high.status, 200, JSON.stringify(high.body));
    const highEvents = await readJobEvents(ctx.server.baseUrl, high.body.jobId, 45_000);
    const highDone = highEvents.find((event) => event.kind === 'done');
    assert.ok(highDone, '缺少 done 事件: ' + JSON.stringify(highEvents.slice(-12)));
    assert.equal(highDone.result.ok, true);
    const highRecords = await readRunDshRecords(stateDir);
    assert.equal(highRecords.length, 1, JSON.stringify(highRecords));
    assert.ok(highRecords[0].bound.includes('ReasoningEffort'), JSON.stringify(highRecords[0]));
    assert.equal(highRecords[0].values.ReasoningEffort, 'high');
    assert.equal(highRecords[0].envReasoningEffort, 'high');
    assert.equal(highRecords[0].values.Provider, 'compc');
    assert.equal(highRecords[0].values.Model, 'model-high');
    assert.equal(highRecords[0].values.TaskId, 'T01');

    await resetRunDshState(stateDir);
    const empty = await postRunDsh(ctx.server.baseUrl, ctx.workspace, { dshEffort: '' });
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    const emptyEvents = await readJobEvents(ctx.server.baseUrl, empty.body.jobId, 45_000);
    assert.equal(emptyEvents.find((event) => event.kind === 'done').result.ok, true);
    const emptyRecords = await readRunDshRecords(stateDir);
    assert.equal(emptyRecords.length, 1, JSON.stringify(emptyRecords));
    assert.equal(emptyRecords[0].bound.includes('ReasoningEffort'), false, JSON.stringify(emptyRecords[0]));
    assert.equal(emptyRecords[0].envReasoningEffort, '');
    assert.equal(emptyRecords[0].bound.includes('Provider'), false);
    assert.equal(emptyRecords[0].bound.includes('Model'), false);

    await resetRunDshState(stateDir);
    const invalidEfforts = ['extreme', 42];
    for (const dshEffort of invalidEfforts) {
      const invalid = await postRunDsh(ctx.server.baseUrl, ctx.workspace, { dshEffort });
      assert.equal(invalid.status, 400, `非法推理强度未被拒绝: ${JSON.stringify(invalid.body)}`);
    }
    const invalidModel = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      dshEffort: 'high',
      model: 'bad\u0000model',
    });
    assert.equal(invalidModel.status, 400, JSON.stringify(invalidModel.body));
    const invalidProvider = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      dshEffort: 'high',
      provider: 'p'.repeat(65),
    });
    assert.equal(invalidProvider.status, 400, JSON.stringify(invalidProvider.body));
    assert.deepEqual(await readRunDshRecords(stateDir), []);
  } finally {
    await ctx.restore();
    if (previousScript === undefined) delete process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT;
    else process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = previousScript;
    delete process.env.MOCK_RUN_DSH_STATE_DIR;
  }
});

test('AC-08: 流水线显式参数优先于 req-config.json，配置可继承且空值不污染参数', { timeout: 120_000 }, async () => {
  const mock = await ensureRunDshMock();
  const stateDir = await fs.mkdtemp(path.join(tempRoot, 'pipeline-effort-state-'));
  const previousScript = process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT;
  process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = mock.scriptPath;
  process.env.MOCK_RUN_DSH_STATE_DIR = stateDir;
  const ctx = await startPipelineCase({ prefix: 'pipeline-effort-' });
  const configPath = path.join(ctx.reqRoot, 'req-config.json');
  try {
    const runOnce = async (extra = {}) => {
      await fs.rm(path.join(ctx.runsDir, 'sessions.json'), { force: true });
      await fs.rm(path.join(ctx.runsDir, 'T01-report.md'), { force: true });
      await resetRunDshState(stateDir);
      const beforeAgy = (await readJsonFileSafe(ctx.agyStateFile))?.calls?.length || 0;
      const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full', ...extra });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const status = await waitForPipeline(
        ctx.server.baseUrl,
        { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
        pipelineTerminal,
        90_000,
      );
      assert.equal(status.persistedState?.runId, started.body.runId);
      assert.equal(status.persistedState?.status, 'PASSED', JSON.stringify(status));
      const calls = (await readJsonFileSafe(ctx.agyStateFile)).calls
        .slice(beforeAgy)
        .filter((call) => call.role === 'plan' || call.role === 'verify');
      const records = await readRunDshRecords(stateDir);
      return { calls, records };
    };

    const explicit = await runOnce({
      agyModel: 'agy-explicit',
      agyEffort: 'xhigh',
      provider: 'compc',
      model: 'dsh-explicit',
      dshEffort: 'high',
    });
    assert.equal(explicit.calls.length, 2, JSON.stringify(explicit.calls));
    for (const call of explicit.calls) {
      assert.equal(getFlagValue(call.args, '--model'), 'agy-explicit');
      assert.equal(getFlagValue(call.args, '--effort'), 'xhigh');
    }
    assert.equal(explicit.records.length, 1, JSON.stringify(explicit.records));
    assert.equal(explicit.records[0].values.Provider, 'compc');
    assert.equal(explicit.records[0].values.Model, 'dsh-explicit');
    assert.equal(explicit.records[0].values.ReasoningEffort, 'high');
    assert.equal(explicit.records[0].envReasoningEffort, 'high');

    const inheritedConfig = {
      agyModel: 'agy-inherited',
      agyEffort: 'max',
      dshProvider: 'inherited-provider',
      dshModel: 'inherited-model',
      dshEffort: 'off',
    };
    await fs.writeFile(configPath, JSON.stringify(inheritedConfig, null, 2), 'utf8');
    const inherited = await runOnce();
    assert.equal(inherited.calls.length, 2, JSON.stringify(inherited.calls));
    for (const call of inherited.calls) {
      assert.equal(getFlagValue(call.args, '--model'), 'agy-inherited');
      assert.equal(getFlagValue(call.args, '--effort'), 'max');
    }
    assert.equal(inherited.records.length, 1, JSON.stringify(inherited.records));
    assert.equal(inherited.records[0].values.Provider, 'inherited-provider');
    assert.equal(inherited.records[0].values.Model, 'inherited-model');
    assert.equal(inherited.records[0].values.ReasoningEffort, 'off');
    assert.equal(inherited.records[0].envReasoningEffort, 'off');

    await fs.rm(configPath, { force: true });
    const empty = await runOnce();
    assert.equal(empty.calls.length, 2, JSON.stringify(empty.calls));
    for (const call of empty.calls) {
      assert.equal(getFlagValue(call.args, '--model'), undefined);
      assert.equal(getFlagValue(call.args, '--effort'), undefined);
    }
    assert.equal(empty.records.length, 1, JSON.stringify(empty.records));
    assert.equal(empty.records[0].bound.includes('Provider'), false);
    assert.equal(empty.records[0].bound.includes('Model'), false);
    assert.equal(empty.records[0].bound.includes('ReasoningEffort'), false);
    assert.equal(empty.records[0].envReasoningEffort, '');
  } finally {
    await ctx.restore();
    if (previousScript === undefined) delete process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT;
    else process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = previousScript;
    delete process.env.MOCK_RUN_DSH_STATE_DIR;
  }
});

test('AC-03: 流水线逐任务读取 req-config.json 覆盖，run-dsh 显式参数 > 任务覆盖 > 需求默认', { timeout: 120_000 }, async () => {
  const mock = await ensureRunDshMock();
  const stateDir = await fs.mkdtemp(path.join(tempRoot, 'task-override-state-'));
  const previousScript = process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT;
  process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = mock.scriptPath;
  process.env.MOCK_RUN_DSH_STATE_DIR = stateDir;
  const ctx = await startPipelineCase({ prefix: 'task-override-pipeline-' });
  process.env.PIPELINE_PLAN_TASKS = '["T01","T02"]';
  process.env.PIPELINE_VERIFY_TASKS = 'T01,T02';
  const configPath = path.join(ctx.reqRoot, 'req-config.json');
  try {
    await fs.writeFile(configPath, JSON.stringify({
      dshProvider: 'wb',
      dshModel: 'deepseek-v4.1-flash',
      dshEffort: 'low',
      taskOverrides: {
        T01: { dshProvider: 'compc', dshModel: 'DeepSeek-V4.1-Flash', dshEffort: 'high' },
        T02: { dshEffort: 'max' },
      },
    }, null, 2), 'utf8');
    await resetRunDshState(stateDir);
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
      90_000,
    );
    assert.equal(status.persistedState?.status, 'PASSED', JSON.stringify(status));
    const pipelineRecords = await readRunDshRecords(stateDir);
    assert.equal(pipelineRecords.length, 2, JSON.stringify(pipelineRecords));
    const pipelineByTask = Object.fromEntries(pipelineRecords.map((record) => [record.taskId, record]));
    assert.equal(pipelineByTask.T01.values.Provider, 'compc');
    assert.equal(pipelineByTask.T01.values.Model, 'DeepSeek-V4.1-Flash');
    assert.equal(pipelineByTask.T01.values.ReasoningEffort, 'high');
    assert.equal(pipelineByTask.T01.envReasoningEffort, 'high');
    assert.equal(pipelineByTask.T02.values.Provider, 'wb');
    assert.equal(pipelineByTask.T02.values.Model, 'deepseek-v4.1-flash');
    assert.equal(pipelineByTask.T02.values.ReasoningEffort, 'max');

    const runTask = async (taskId, extra = {}) => {
      await resetRunDshState(stateDir);
      const response = await requestJson(ctx.server.baseUrl, '/api/jobs/run-dsh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, taskId, ...extra }),
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const events = await readJobEvents(ctx.server.baseUrl, response.body.jobId, 45_000);
      const done = events.find((event) => event.kind === 'done');
      assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-12)));
      assert.equal(done.result.ok, true);
      const records = await readRunDshRecords(stateDir);
      assert.equal(records.length, 1, JSON.stringify(records));
      return records[0];
    };

    // 单次请求未指定：T01 走任务覆盖，优先于需求级默认。
    const overrideRecord = await runTask('T01');
    assert.equal(overrideRecord.values.Provider, 'compc');
    assert.equal(overrideRecord.values.Model, 'DeepSeek-V4.1-Flash');
    assert.equal(overrideRecord.values.ReasoningEffort, 'high');

    // 单次请求显式指定：高于任务覆盖。
    const explicitRecord = await runTask('T01', { provider: 'wb', model: 'deepseek-v4.1-flash', dshEffort: 'off' });
    assert.equal(explicitRecord.values.Provider, 'wb');
    assert.equal(explicitRecord.values.Model, 'deepseek-v4.1-flash');
    assert.equal(explicitRecord.values.ReasoningEffort, 'off');

    // 新任务无覆盖：回落到需求级默认。
    await writeReqFile(ctx.workspace, ctx.reqDir, 'tasks/T03.md', '# T03\n');
    const inheritedRecord = await runTask('T03');
    assert.equal(inheritedRecord.values.Provider, 'wb');
    assert.equal(inheritedRecord.values.Model, 'deepseek-v4.1-flash');
    assert.equal(inheritedRecord.values.ReasoningEffort, 'low');
  } finally {
    await ctx.restore();
    if (previousScript === undefined) delete process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT;
    else process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = previousScript;
    delete process.env.MOCK_RUN_DSH_STATE_DIR;
  }
});

// ---------------------------------------------------------------------------
// T01 启动器支撑：health 运行态字段与本地优雅关停
// ---------------------------------------------------------------------------

const hangAgyMockScript = String.raw`import fs from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('agy mock 1.0.0\n');
  process.exit(0);
}

const stateFile = process.env.PIPELINE_AGY_STATE;
if (stateFile) {
  let state = { calls: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (Array.isArray(parsed.calls)) state = { calls: parsed.calls };
  } catch {
    state = { calls: [] };
  }
  state.calls.push({ pid: process.pid, args });
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
}

// 模拟长时间无输出的 agy 会话，等待外部 kill
setInterval(() => {}, 1000);
`;

let hangAgyMockPath = null;

async function ensureHangAgyMock() {
  if (!hangAgyMockPath) {
    const mockPath = path.join(tempRoot, 'mock-agy-hang.mjs');
    await fs.writeFile(mockPath, hangAgyMockScript, 'utf8');
    hangAgyMockPath = mockPath;
  }
  return hangAgyMockPath;
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function waitForFileJson(file, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await readJsonFileSafe(file);
    if (last && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待文件内容超时: ${file}，最后内容: ${JSON.stringify(last)}`);
}

async function waitForHealthActiveCount(baseUrl, min, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const health = await requestJson(baseUrl, '/api/health');
    if (health.status === 200) {
      last = health.body.activeCount;
      if (typeof last === 'number' && last >= min) return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待 activeCount >= ${min} 超时，最后值: ${last}`);
}

async function getFreePort() {
  const probe = http.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startServerProcess(port, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(repoRoot, 'server.mjs')], {
    cwd: repoRoot,
    env: { ...process.env, PIPELINE_PANEL_PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout += chunk; });
  child.stderr.on('data', (chunk) => { logs.stderr += chunk; });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`服务子进程提前退出（code=${child.exitCode}）\nstdout:\n${logs.stdout}\nstderr:\n${logs.stderr}`);
    }
    try {
      const health = await requestJson(baseUrl, '/api/health');
      if (health.status === 200 && health.body?.ok) {
        return { child, baseUrl, port, exited, logs };
      }
    } catch {
      // 端口尚未监听，继续轮询
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`服务子进程未在 20s 内就绪\nstdout:\n${logs.stdout}\nstderr:\n${logs.stderr}`);
}

async function shutdownViaApi(baseUrl, body) {
  return requestJson(baseUrl, '/api/system/shutdown', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body }),
  });
}

function waitForSubprocessExit(exited, timeoutMs = 15_000) {
  return Promise.race([
    exited,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`服务子进程未在 ${timeoutMs}ms 内退出`)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

test('AC-01: GET /api/health 返回数字型 pid 与 activeCount（运行流水线时计入）', { timeout: 60_000 }, async () => {
  const agyPath = await ensureHangAgyMock();
  const ctx = await startPipelineCase({ prefix: 'health-', agyPath });
  try {
    const idle = await requestJson(ctx.server.baseUrl, '/api/health');
    assert.equal(idle.status, 200);
    assert.equal(typeof idle.body.pid, 'number');
    assert.equal(idle.body.pid, process.pid);
    assert.equal(typeof idle.body.activeCount, 'number');
    assert.equal(idle.body.activeCount, 0);

    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'plan_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const calls = await waitForMockCall(ctx.agyStateFile, (items) => items.length > 0);
    assert.ok(calls[0].pid > 0);

    assert.equal(await waitForHealthActiveCount(ctx.server.baseUrl, 1), 1);

    const stopped = await stopPipeline(ctx.server, ctx.workspace, ctx.reqDir, started.body.runId);
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(await waitForProcessExit(calls[0].pid), true, '停止后 agy 子进程未退出');

    const idleAgain = await requestJson(ctx.server.baseUrl, '/api/health');
    assert.equal(idleAgain.body.activeCount, 0);
  } finally {
    await ctx.restore();
  }
});

test('AC-03: POST /api/system/shutdown 对非法 Origin/Host 返回 403 且不触发关停', { timeout: 20_000 }, async () => {
  const triggered = [];
  const server = createAppServer({ onShutdown: (signal) => { triggered.push(signal); } });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const cases = [
      { label: '跨站 Origin', headers: { Origin: 'https://evil.example' } },
      { label: '跨端口 Origin', headers: { Origin: `http://127.0.0.1:${port + 1}` } },
      { label: '非本机 Host', headers: { Host: 'evil.example' } },
    ];
    for (const item of cases) {
      const res = await rawRequest(baseUrl, {
        method: 'POST',
        path: '/api/system/shutdown',
        headers: item.headers,
      });
      assert.equal(res.status, 403, `${item.label} 未被拦截: ${JSON.stringify(res.body)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.deepEqual(triggered, []);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('AC-02: 无活跃任务时 POST /api/system/shutdown 返回 200、退出码 0 并清理 PID 文件', { timeout: 60_000 }, async () => {
  const agyPath = await ensureHangAgyMock();
  const port = await getFreePort();
  const pidFile = path.join(repoRoot, `.panel-runtime-${port}.json`);
  const proc = await startServerProcess(port, { AGY_BIN: agyPath });
  try {
    const meta = await waitForFileJson(pidFile, (value) => value.pid === proc.child.pid);
    assert.equal(meta.port, port);
    assert.equal(typeof meta.startedAt, 'string');
    assert.ok(Number.isFinite(Date.parse(meta.startedAt)));

    const res = await shutdownViaApi(proc.baseUrl);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.shuttingDown, true);
    assert.equal(res.body.pid, proc.child.pid);
    assert.equal(res.body.activeCount, 0);

    const exit = await waitForSubprocessExit(proc.exited);
    assert.equal(
      exit.code,
      0,
      `退出码非 0: ${JSON.stringify(exit)}\nstdout:\n${proc.logs.stdout}\nstderr:\n${proc.logs.stderr}`,
    );
    assert.equal(await pathExists(pidFile), false, '关停后 PID 文件未被清理');
  } finally {
    if (proc.child.exitCode === null) proc.child.kill();
    await fs.rm(pidFile, { force: true });
  }
});

test('AC-03: 运行中流水线关停后子进程被清理、pipeline-state.json 落盘 CANCELLED、退出码 0', { timeout: 90_000 }, async () => {
  const agyPath = await ensureHangAgyMock();
  const port = await getFreePort();
  const pidFile = path.join(repoRoot, `.panel-runtime-${port}.json`);
  const workspace = await makeWorkspace('shutdown-live-');
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-T01', '02-prd.md', READY_PRD);
  const agyStateFile = path.join(workspace, 'agy-state.json');
  const runsDir = path.join(workspace, '.workflow', 'reqs', 'REQ-T01', 'runs');
  const proc = await startServerProcess(port, { AGY_BIN: agyPath, PIPELINE_AGY_STATE: agyStateFile });
  let agyPid = 0;
  try {
    const started = await requestJson(proc.baseUrl, '/api/pipeline/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDir: workspace, reqDir: 'REQ-T01', mode: 'plan_only' }),
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.runId;
    assert.equal(typeof runId, 'string');

    const calls = await waitForMockCall(agyStateFile, (items) => items.length > 0);
    agyPid = calls[0].pid;
    assert.ok(agyPid > 0);
    assert.equal(await waitForHealthActiveCount(proc.baseUrl, 1), 1);

    const res = await shutdownViaApi(proc.baseUrl, JSON.stringify({ pid: 999_999, workDir: 'C:\\windows' }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.shuttingDown, true);
    assert.equal(res.body.pid, proc.child.pid);
    assert.equal(res.body.activeCount, 1);

    const exit = await waitForSubprocessExit(proc.exited);
    assert.equal(
      exit.code,
      0,
      `退出码非 0: ${JSON.stringify(exit)}\nstdout:\n${proc.logs.stdout}\nstderr:\n${proc.logs.stderr}`,
    );
    assert.equal(await waitForProcessExit(agyPid), true, '活跃 agy 子进程未被清理');

    const persisted = await readJsonFileSafe(path.join(runsDir, 'pipeline-state.json'));
    assert.equal(
      persisted?.status,
      'CANCELLED',
      `落盘状态异常: ${JSON.stringify(persisted)}\nstdout:\n${proc.logs.stdout}\nstderr:\n${proc.logs.stderr}`,
    );
    assert.equal(persisted?.runId, runId);
    assert.equal(await pathExists(pidFile), false, '关停后 PID 文件未被清理');
  } finally {
    if (proc.child.exitCode === null) proc.child.kill();
    if (agyPid > 0) await killProcessTree(agyPid);
    await fs.rm(pidFile, { force: true });
  }
});

test('AC-08: full 模式验收 PASSED 后自动生成 05-summary.md 且详情页可见', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-summary-' });
  try {
    process.env.PIPELINE_PLAN_TASKS = '["T01"]';
    process.env.PIPELINE_VERIFY_SEQUENCE = '["PASSED"]';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.runId;
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId },
      pipelineTerminal,
    );
    assert.equal(status.persistedState?.status, 'PASSED');

    const summaryPath = path.join(ctx.reqRoot, '05-summary.md');
    const summary = await fs.readFile(summaryPath, 'utf8');
    assert.match(summary, /^---\nstatus: COMPLETED\n/);
    assert.match(summary, new RegExp(`req_dir: ${ctx.reqDir}\\b`));
    assert.match(summary, /mode: full/);
    assert.match(summary, /verdict: PASSED/);
    assert.match(summary, /generated_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    for (const heading of [
      '## 1. 需求概述',
      '## 2. 执行总览',
      '## 3. 子任务完成清单',
      '## 4. 代码变更摘要',
      '## 5. 验收结论与遗留事项',
      '## 6. 使用与验证指引',
    ]) {
      assert.ok(summary.includes(heading), `缺少章节: ${heading}`);
    }
    assert.ok(summary.includes('流水线测试需求'), '未提取 02-prd.md 标题');
    assert.match(summary, /\| 流水线模式 \| full \|/);
    assert.match(summary, /\| 总耗时 \| \d+ 秒 \|/);
    assert.match(summary, /\| T01 \| PASSED \|/);
    assert.ok(summary.includes('当前工作区非 Git 仓库或暂无可对比变更'), '非 Git 工作区未优雅降级');
    assert.match(summary, /- 验收状态：PASSED/);
    assert.match(summary, /- 验收结论：全部通过。/);

    const detail = await requestJson(
      ctx.server.baseUrl,
      `/api/reqs/detail?${new URLSearchParams({ workDir: ctx.workspace, reqDir: ctx.reqDir })}`,
    );
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const summaryDoc = detail.body.docs.find((doc) => doc.relPath === '05-summary.md');
    assert.ok(summaryDoc, 'docs 缺少 05-summary.md');
    assert.equal(summaryDoc.group, 'core');
    assert.equal(summaryDoc.exists, true);

    const fileRes = await requestJson(
      ctx.server.baseUrl,
      `/api/reqs/file?${new URLSearchParams({ workDir: ctx.workspace, reqDir: ctx.reqDir, relPath: '05-summary.md' })}`,
    );
    assert.equal(fileRes.status, 200, JSON.stringify(fileRes.body));
    assert.equal(fileRes.body.exists, true);
    assert.equal(fileRes.body.content, summary);

    const events = await readPipelineEvents(ctx.server, ctx.workspace, ctx.reqDir, runId);
    assert.ok(events.some((event) => event.kind === 'summary_generated' && event.level === 'info'), '缺少 summary_generated 事件');
    assert.ok(!events.some((event) => event.kind === 'summary_error'), '不应产生 summary_error 事件');
  } finally {
    await ctx.restore();
  }
});

test('AC-08: tasks_only 模式全部任务通过后生成 verdict=TASKS_ONLY_PASSED 的 05-summary.md', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-summary-tasks-only-' });
  try {
    await writeReqFile(
      ctx.workspace,
      ctx.reqDir,
      'tasks/T01.md',
      '# T01 任务书\n\n## 自测命令\n\n```powershell\nnode --check server.mjs\n```\n',
    );
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.persistedState?.status, 'PASSED');

    const summary = await fs.readFile(path.join(ctx.reqRoot, '05-summary.md'), 'utf8');
    assert.match(summary, /mode: tasks_only/);
    assert.match(summary, /verdict: TASKS_ONLY_PASSED/);
    assert.match(summary, /\| T01 \| PASSED \|/);
    assert.match(summary, /\| 运行状态 \| PASSED \|/);
    assert.ok(summary.includes('未执行独立验收 / 暂无 04-verify.md'), 'tasks_only 缺 04-verify.md 未降级');
    assert.ok(summary.includes('未在 `runs/Txx-report.md` 中找到可提取的验证命令或自测结果'), '缺少自测命令时的默认核查清单未生成');
  } finally {
    await ctx.restore();
  }
});

test('AC-09: POST /api/reqs/generate-summary 在非 Git 且缺验收/会话文件时可用，并拒绝越权请求', { timeout: 30_000 }, async () => {
  const workspace = await makeWorkspace('summary-manual-');
  await writeReqFile(
    workspace,
    'REQ-MANUAL',
    '02-prd.md',
    '# 手动摘要需求\n\n## 目标\n\n- 在非 Git 工作区生成 05-summary.md\n',
  );
  const server = await startServer();
  try {
    const post = (body, headers = {}) => requestJson(server.baseUrl, '/api/reqs/generate-summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

    const unregistered = await post({ workDir: workspace, reqDir: 'REQ-MANUAL' });
    assert.equal(unregistered.status, 403, JSON.stringify(unregistered.body));
    assert.equal(unregistered.body.ok, false);

    await registerWorkspace(workspace);

    const traversal = await post({ workDir: workspace, reqDir: '../other' });
    assert.equal(traversal.status, 400, JSON.stringify(traversal.body));

    const missing = await post({ workDir: workspace, reqDir: 'REQ-NOPE' });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));

    const evilOrigin = await post(
      { workDir: workspace, reqDir: 'REQ-MANUAL' },
      { Origin: 'https://evil.example' },
    );
    assert.equal(evilOrigin.status, 403, JSON.stringify(evilOrigin.body));

    const evilHost = await rawRequest(server.baseUrl, {
      method: 'POST',
      path: '/api/reqs/generate-summary',
      headers: { 'Content-Type': 'application/json', Host: 'evil.example' },
      body: JSON.stringify({ workDir: workspace, reqDir: 'REQ-MANUAL' }),
    });
    assert.equal(evilHost.status, 403, JSON.stringify(evilHost.body));

    const res = await post({ workDir: workspace, reqDir: 'REQ-MANUAL' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.file, '05-summary.md');
    assert.equal(res.body.path, '.workflow/reqs/REQ-MANUAL/05-summary.md');
    assert.match(res.body.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(res.body.content, /^---\nstatus: COMPLETED\n/);
    assert.match(res.body.content, /mode: manual/);
    assert.match(res.body.content, /verdict: MANUAL/);
    assert.ok(res.body.content.includes('手动摘要需求'));
    assert.ok(res.body.content.includes('当前工作区非 Git 仓库或暂无可对比变更'));
    assert.ok(res.body.content.includes('未执行独立验收 / 暂无 04-verify.md'));
    assert.ok(res.body.content.includes('## 6. 使用与验证指引'));
    const onDisk = await fs.readFile(
      path.join(workspace, '.workflow', 'reqs', 'REQ-MANUAL', '05-summary.md'),
      'utf8',
    );
    assert.equal(onDisk, res.body.content);

    const again = await post({ workDir: workspace, reqDir: 'REQ-MANUAL' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.file, '05-summary.md');
  } finally {
    await server.close();
  }
});

// 自愈链路（T02）测试用的 run-dsh.ps1 替身：按 SELF_HEAL_MOCK_MODE 决定任务执行与诊断输出。
const selfHealMockScript = String.raw`param(
    [string]$ReqDir = '',
    [string]$TaskId = '',
    [string]$TaskFile = '',
    [string]$SessionId = '',
    [string]$Feedback = '',
    [string]$FeedbackFile = '',
    [string]$WorkDir = '',
    [int]$TimeoutSeconds = 0,
    [string]$PermissionMode = '',
    [string]$ApprovalPolicy = '',
    [string[]]$AddDir = @(),
    [string]$Provider = '',
    [string]$Model = '',
    [string]$DshBin = '',
    [string]$ReasoningEffort = '',
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Rest = @()
)

$ErrorActionPreference = 'Stop'
try {
    $mode = [string]$env:SELF_HEAL_MOCK_MODE
    $stateDir = [string]$env:SELF_HEAL_MOCK_STATE
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $stamp = (Get-Date -Format 'yyyyMMddHHmmssfff') + '-' + [guid]::NewGuid().ToString('N')
    $reqRoot = Join-Path (Join-Path $WorkDir '.workflow\reqs') $ReqDir
    $runsDir = Join-Path $reqRoot 'runs'
    [System.IO.Directory]::CreateDirectory($runsDir) | Out-Null
    $generatedSessionId = 'mock-sh-' + $PID
    $previousRuns = @(Get-ChildItem -Path $runsDir -Filter ($TaskId + '-*.jsonl') -ErrorAction SilentlyContinue).Count
    $round = 1
    if ($TaskId -match '-(\d+)$') { $round = [int]$Matches[1] }
    $codeErrorMode = ($mode -eq 'code-error') -or ($mode -eq 'repair-ok') -or ($mode -eq 'code-error-always') -or (($mode -eq 'timeout-then-code-error') -and ($round -ge 2))
    if (-not [string]::IsNullOrWhiteSpace($stateDir)) {
        [System.IO.Directory]::CreateDirectory($stateDir) | Out-Null
        $record = [ordered]@{
            taskId = $TaskId
            taskFile = $TaskFile
            sessionId = $SessionId
            generatedSessionId = $generatedSessionId
            feedbackFile = $FeedbackFile
            permissionMode = $PermissionMode
            approvalPolicy = $ApprovalPolicy
            provider = $Provider
            model = $Model
            reasoningEffort = $ReasoningEffort
        }
        [System.IO.File]::WriteAllText((Join-Path $stateDir ($stamp + '.json')), ($record | ConvertTo-Json -Compress), $utf8)
    }

    if ($TaskId -like '*-diagnose-*') {
        $jsonPath = Join-Path $runsDir ($TaskId + '.json')
        if ($mode -eq 'diagnose-invalid') {
            [System.IO.File]::WriteAllText($jsonPath, 'this is not json {', $utf8)
            [Console]::Error.WriteLine('mock diagnose failure')
            exit 1
        }
        $category = 'timeout'
        $isTimeout = $true
        $summary = 'mock 诊断：任务执行超时'
        $repair = ''
        if ($codeErrorMode) {
            $category = 'code_error'
            $isTimeout = $false
            $summary = 'mock 诊断：空指针异常'
            $repair = '修复空指针后重跑'
        }
        $payload = [ordered]@{ category = $category; is_timeout = $isTimeout; summary = $summary; repair_plan = $repair } | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText($jsonPath, $payload, $utf8)
        exit 0
    }

    $logFile = Join-Path $runsDir ($TaskId + '-' + $stamp + '.jsonl')
    [System.IO.File]::WriteAllText($logFile, ('{"type":"session","sessionId":"' + $generatedSessionId + '"}' + [Environment]::NewLine), $utf8)
    # 与真实 run-dsh.ps1 一致：同时落 .err.log，供诊断/修复提示词读取 stderr 尾部
    $errFile = Join-Path $runsDir ($TaskId + '-' + $stamp + '.err.log')
    [System.IO.File]::WriteAllText($errFile, ('mock stderr: 空指针异常 at handler.js:12' + [Environment]::NewLine), $utf8)

    $isHealResume = (-not [string]::IsNullOrWhiteSpace($FeedbackFile)) -and ($FeedbackFile -like '*selfheal-timeout*')

    if ($mode -eq 'code-error' -or $mode -eq 'diagnose-invalid' -or ($mode -eq 'code-error-always' -and -not ($TaskId -like '*-repair-*'))) {
        [Console]::Error.WriteLine('mock code error')
        exit 1
    }

    if ($mode -eq 'timeout-always') {
        Start-Sleep -Seconds 30
        exit 1
    }

    if ($mode -eq 'timeout-resume' -and -not $isHealResume) {
        Start-Sleep -Seconds 30
        exit 1
    }

    # 混合组合：修复轮必须快速失败，才能在第 2 轮触发熔断
    if ($mode -eq 'timeout-then-code-error' -and $TaskId -like '*-repair-*') {
        [Console]::Error.WriteLine('mock repair failed')
        exit 1
    }

    # 首跑超时（触发超时续跑），续跑非超时失败（进入修复分支）
    if ($mode -eq 'timeout-then-code-error') {
        if ($previousRuns -eq 0) { Start-Sleep -Seconds 30 }
        [Console]::Error.WriteLine('mock code error after timeout resume')
        exit 1
    }

    # 非超时失败 → 修复轮产出修复报告并成功；重启后续跑直接成功
    if ($mode -eq 'repair-ok' -and -not ($TaskId -like '*-repair-*') -and $previousRuns -eq 0) {
        [Console]::Error.WriteLine('mock code error before repair')
        exit 1
    }

    $reportPath = Join-Path $runsDir ($TaskId + '-report.md')
    $reportText = '# ' + $TaskId + ' report' + [Environment]::NewLine + [Environment]::NewLine + 'mock self-heal resume completed.' + [Environment]::NewLine
    [System.IO.File]::WriteAllText($reportPath, $reportText, $utf8)
    [Console]::Out.WriteLine('{"type":"final","reason":{"kind":"completed"},"ok":true,"exit_code":0,"session_id":"' + $generatedSessionId + '"}')
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
`;

let selfHealMockPromise = null;

async function ensureSelfHealMock() {
  if (!selfHealMockPromise) {
    selfHealMockPromise = (async () => {
      const root = path.join(tempRoot, 'self-heal-mock');
      await fs.mkdir(root, { recursive: true });
      const scriptPath = path.join(root, 'mock-run-dsh.ps1');
      await fs.writeFile(scriptPath, selfHealMockScript, 'utf8');
      return { scriptPath };
    })();
  }
  return selfHealMockPromise;
}

async function startSelfHealCase({ prefix, mode, restartService = null }) {
  const workspace = await makeWorkspace(prefix);
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
  const { scriptPath } = await ensureSelfHealMock();
  const stateDir = path.join(tempRoot, `${prefix}self-heal-state`);
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.mkdir(stateDir, { recursive: true });
  const resumeDir = path.join(tempRoot, `${prefix}resume`);
  await fs.rm(resumeDir, { recursive: true, force: true });
  await fs.mkdir(resumeDir, { recursive: true });
  const restartPorts = [];
  const runsDir = path.join(workspace, '.workflow', 'reqs', 'REQ-T02', 'runs');
  const previous = {
    PIPELINE_PANEL_RUN_DSH_SCRIPT: process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT,
    SELF_HEAL_MOCK_MODE: process.env.SELF_HEAL_MOCK_MODE,
    SELF_HEAL_MOCK_STATE: process.env.SELF_HEAL_MOCK_STATE,
    SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS: process.env.SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS,
  };
  process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = scriptPath;
  process.env.SELF_HEAL_MOCK_MODE = mode;
  process.env.SELF_HEAL_MOCK_STATE = stateDir;
  process.env.SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS = '10';

  const server = await startServer({
    resumeDir,
    restartService: restartService || (async (port) => { restartPorts.push(port); }),
  });
  return {
    workspace,
    server,
    runsDir,
    stateDir,
    resumeDir,
    restartPorts,
    checkpointPath: path.join(resumeDir, `.panel-resume-${server.port}.json`),
    async restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await server.close();
    },
  };
}

async function readSelfHealCalls(stateDir) {
  const names = (await fs.readdir(stateDir).catch(() => []))
    .filter((name) => name.endsWith('.json'))
    .sort();
  const records = [];
  for (const name of names) {
    const record = await readJsonFileSafe(path.join(stateDir, name));
    if (record) records.push(record);
  }
  return records;
}

async function waitForSelfHealCall(stateDir, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let calls = [];
  while (Date.now() < deadline) {
    calls = await readSelfHealCalls(stateDir);
    if (predicate(calls)) return calls;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待自愈 mock 调用超时: ${JSON.stringify(calls)}`);
}

async function waitForSessionsRecord(runsDir, taskId, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await readSessionsRecord(runsDir, taskId);
    } catch {
      last = null;
    }
    if (last && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待 sessions 记录超时: ${JSON.stringify(last)}`);
}

async function fileMissing(filePath) {
  try {
    await fs.access(filePath);
    return false;
  } catch {
    return true;
  }
}

test('AC-05: 子任务失败后自动只读诊断、落盘诊断 JSON 并推送 self_heal_diagnose', { timeout: 60_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-diagnose-', mode: 'code-error' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.ok, false);

    const calls = await readSelfHealCalls(ctx.stateDir);
    const diagnoseCalls = calls.filter((item) => String(item.taskId).startsWith('T01-diagnose-'));
    assert.deepEqual(
      diagnoseCalls.map((item) => item.taskId),
      ['T01-diagnose-1', 'T01-diagnose-2'],
      '每个修复轮各诊断一次: ' + JSON.stringify(calls),
    );
    for (const call of diagnoseCalls) {
      assert.equal(call.permissionMode, 'read-only');
      assert.equal(call.approvalPolicy, 'never');
      assert.match(call.taskFile, /T01-diagnose-\d-prompt\.md$/);
      // 诊断独立 TaskId，不污染主任务会话与报告
      assert.equal(call.sessionId, '');
    }
    assert.ok(await fileMissing(path.join(ctx.runsDir, 'T01-diagnose-1-report.md')));

    const diagnosePrompt = await fs.readFile(path.join(ctx.runsDir, 'T01-diagnose-1-prompt.md'), 'utf8');
    assert.match(diagnosePrompt, /"type":"session"/, '诊断提示缺少 .jsonl 日志尾部');
    assert.match(diagnosePrompt, /mock stderr: 空指针异常/, '诊断提示缺少 .err.log 日志尾部');
    assert.ok(!diagnosePrompt.includes('（无日志）'), '诊断提示日志上下文退化为空: ' + diagnosePrompt.slice(0, 800));

    const diagnosis = JSON.parse(await fs.readFile(path.join(ctx.runsDir, 'T01-diagnose-1.json'), 'utf8'));
    assert.equal(diagnosis.category, 'code_error');
    assert.equal(diagnosis.is_timeout, false);
    assert.match(diagnosis.summary, /空指针/);

    assert.ok(events.some((event) => event.kind === 'self_heal_start'), '缺少 self_heal_start');
    assert.ok(events.some((event) => event.kind === 'self_heal_diagnose' && /code_error/.test(event.text)), '缺少 self_heal_diagnose');
    assert.ok(!events.some((event) => event.kind === 'self_heal_timeout_resume'), '非超时类不应断点续跑');
    // 非超时类走修复轮：修复失败用满 2 轮后熔断，既不写检查点也不触发重启
    assert.deepEqual(
      calls.filter((item) => String(item.taskId).includes('-repair-')).map((item) => item.taskId),
      ['T01-repair-1', 'T01-repair-2'],
    );
    assert.ok(events.some((event) => event.kind === 'self_heal_repair_failed'), '缺少 self_heal_repair_failed');
    assert.ok(events.some((event) => event.kind === 'self_heal_exhausted' && event.level === 'error'), '缺少 self_heal_exhausted');
    assert.ok(await fileMissing(ctx.checkpointPath), '修复未成功时不得写检查点');
    assert.deepEqual(ctx.restartPorts, [], '修复未成功时不得重启服务');
    assert.equal(done.result.repair_exhausted, true);
    assert.equal(done.result.repair_rounds, 2);
    assert.match(String(done.result.self_heal_blocked_reason), /熔断/);

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.repair_exhausted === true);
    assert.equal(record.consecutive_repair_count, 2);
    assert.equal(record.last_failure_category, 'code_error');
    assert.deepEqual(record.repair_history.map((item) => item.round), [1, 2]);
    assert.deepEqual(record.repair_history.map((item) => item.action), ['non_timeout_repair', 'non_timeout_repair']);
    assert.deepEqual(record.repair_history.map((item) => item.ok), [false, false]);
    const sessionsRaw = JSON.parse(await fs.readFile(path.join(ctx.runsDir, 'sessions.json'), 'utf8'));
    assert.equal(sessionsRaw['T01-diagnose-1'], undefined);
    assert.equal(sessionsRaw['T01-repair-1'], undefined);
  } finally {
    await ctx.restore();
  }
});

test('AC-05: 诊断输出无效 JSON 且异常退出时回退为确定性兜底分类且不崩溃', { timeout: 60_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-fallback-', mode: 'diagnose-invalid' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.ok, false);

    const diagnosis = JSON.parse(await fs.readFile(path.join(ctx.runsDir, 'T01-diagnose-1.json'), 'utf8'));
    assert.equal(diagnosis.category, 'unknown');
    assert.equal(diagnosis.is_timeout, false);
    assert.match(diagnosis.summary, /兜底/);
    const diagnosis2 = JSON.parse(await fs.readFile(path.join(ctx.runsDir, 'T01-diagnose-2.json'), 'utf8'));
    assert.equal(diagnosis2.category, 'unknown');
    assert.ok(events.some((event) => event.kind === 'self_heal_diagnose' && /unknown/.test(event.text)));

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.repair_exhausted === true);
    assert.equal(record.last_failure_category, 'unknown');
    assert.equal(record.consecutive_repair_count, 2);
    assert.equal(done.result.repair_exhausted, true);
    assert.ok(await fileMissing(ctx.checkpointPath), '兜底分类同样按非超时处理，修复失败不写检查点');
    assert.deepEqual(ctx.restartPorts, []);
  } finally {
    await ctx.restore();
  }
});

test('AC-06: 超时诊断后以原会话断点续跑，成功即清零自愈计数', { timeout: 90_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-timeout-', mode: 'timeout-resume' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
      idleTimeoutSeconds: 10,
      hardTimeoutSeconds: 120,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 75_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.ok, true, JSON.stringify(done.result));
    assert.equal(done.result.repair_rounds, 1);
    assert.equal(done.result.report_source, 'agent');

    const calls = await readSelfHealCalls(ctx.stateDir);
    const taskCalls = calls.filter((item) => item.taskId === 'T01');
    assert.equal(taskCalls.length, 2, '应为 1 次首跑 + 1 次断点续跑: ' + JSON.stringify(taskCalls));
    const resumeCall = taskCalls[1];
    assert.match(resumeCall.feedbackFile, /T01-selfheal-timeout-1\.md$/);
    assert.equal(resumeCall.sessionId, taskCalls[0].generatedSessionId, '续跑必须带原会话 ID');
    assert.match(done.result.session_id, /^mock-sh-\d+$/);
    assert.equal(done.result.session_id, resumeCall.generatedSessionId);

    const feedback = await fs.readFile(path.join(ctx.runsDir, 'T01-selfheal-timeout-1.md'), 'utf8');
    assert.match(feedback, /断点继续/);
    assert.match(feedback, /T01-report\.md/);
    assert.ok(events.some((event) => event.kind === 'self_heal_timeout_resume' && event.level === 'warn'));
    assert.ok(!events.some((event) => event.kind === 'self_heal_blocked'), '超时类不应走 T03 占位');

    const report = await fs.readFile(path.join(ctx.runsDir, 'T01-report.md'), 'utf8');
    assert.match(report, /mock self-heal resume completed/);

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.ok === true);
    assert.equal(record.consecutive_repair_count, 0);
    assert.equal(record.repair_exhausted, false);
    assert.equal(record.last_failure_category, 'timeout');
    assert.equal(record.repair_history.length, 1);
    assert.equal(record.repair_history[0].round, 1);
    assert.equal(record.repair_history[0].category, 'timeout');
    assert.equal(record.repair_history[0].action, 'timeout_resume');
    assert.equal(record.repair_history[0].ok, true);
    assert.ok(record.repair_history[0].finishedAt);
  } finally {
    await ctx.restore();
  }
});

test('AC-08: 连续 3 次超时失败时前 2 次自愈、第 3 次熔断且不再诊断', { timeout: 150_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-exhausted-', mode: 'timeout-always' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
      idleTimeoutSeconds: 2,
      hardTimeoutSeconds: 30,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 120_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.ok, false);
    assert.equal(done.result.repair_rounds, 2);
    assert.equal(done.result.repair_exhausted, true);
    assert.match(String(done.result.self_heal_blocked_reason), /熔断/);
    assert.ok(events.some((event) => event.kind === 'self_heal_exhausted' && event.level === 'error'));

    const calls = await readSelfHealCalls(ctx.stateDir);
    const diagnoseCalls = calls.filter((item) => String(item.taskId).includes('-diagnose-'));
    assert.deepEqual(diagnoseCalls.map((item) => item.taskId), ['T01-diagnose-1', 'T01-diagnose-2']);
    const taskCalls = calls.filter((item) => item.taskId === 'T01');
    assert.equal(taskCalls.length, 3, '熔断后不得再起新进程: ' + JSON.stringify(taskCalls));
    assert.equal(taskCalls[0].feedbackFile, '');
    assert.match(taskCalls[1].feedbackFile, /T01-selfheal-timeout-1\.md$/);
    assert.match(taskCalls[2].feedbackFile, /T01-selfheal-timeout-2\.md$/);
    assert.equal(events.filter((event) => event.kind === 'self_heal_diagnose').length, 2);
    assert.equal(events.filter((event) => event.kind === 'self_heal_timeout_resume').length, 2);

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.repair_exhausted === true);
    assert.equal(record.consecutive_repair_count, 2);
    assert.equal(record.repair_exhausted, true);
    assert.equal(record.last_failure_category, 'timeout');
    assert.equal(record.repair_history.length, 2);
    assert.deepEqual(record.repair_history.map((item) => item.ok), [false, false]);
    assert.equal(record.ok, false);
  } finally {
    await ctx.restore();
  }
});

test('AC-08: 已用满 2 次修复额度的任务在流水线失败后熔断，流水线状态 FAILED', { timeout: 90_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'self-heal-pipeline-', reqDir: 'REQ-T02' });
  const previousEnv = {
    PIPELINE_PANEL_RUN_DSH_SCRIPT: process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT,
    SELF_HEAL_MOCK_MODE: process.env.SELF_HEAL_MOCK_MODE,
    SELF_HEAL_MOCK_STATE: process.env.SELF_HEAL_MOCK_STATE,
  };
  try {
    const { scriptPath } = await ensureSelfHealMock();
    const stateDir = path.join(tempRoot, 'self-heal-pipeline-state');
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.mkdir(stateDir, { recursive: true });
    process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = scriptPath;
    process.env.SELF_HEAL_MOCK_MODE = 'code-error';
    process.env.SELF_HEAL_MOCK_STATE = stateDir;

    await writeReqFile(ctx.workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
    await fs.mkdir(ctx.runsDir, { recursive: true });
    await fs.writeFile(path.join(ctx.runsDir, 'sessions.json'), JSON.stringify({
      T01: {
        session_id: 'sess-seeded',
        ok: false,
        consecutive_repair_count: 2,
        repair_exhausted: false,
        last_failure_category: 'timeout',
        repair_history: [
          { round: 1, category: 'timeout', action: 'timeout_resume', summary: '超时续跑未通过', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:10.000Z', ok: false },
          { round: 2, category: 'timeout', action: 'timeout_resume', summary: '超时续跑未通过', startedAt: '2026-01-01T00:01:00.000Z', finishedAt: '2026-01-01T00:01:10.000Z', ok: false },
        ],
      },
    }, null, 2), 'utf8');

    const started = await startPipeline(ctx.server, ctx.workspace, 'REQ-T02', { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: 'REQ-T02' },
      (body) => pipelineTerminal(body),
      60_000,
    );
    const terminal = status.activeRun?.status || status.persistedState?.status;
    assert.equal(terminal, 'FAILED');

    const calls = await readSelfHealCalls(stateDir);
    assert.equal(calls.filter((item) => String(item.taskId).includes('-diagnose-')).length, 0);
    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.repair_exhausted === true);
    assert.equal(record.consecutive_repair_count, 2);
    assert.equal(record.ok, false);
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await ctx.restore();
  }
});

test('AC-09: GET /api/jobs/kill 中止运行中的子任务不做诊断、不计自愈次数', { timeout: 60_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-kill-', mode: 'timeout-always' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
      idleTimeoutSeconds: 20,
      hardTimeoutSeconds: 60,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    // 先连上 SSE 再中止：kill 后 job.status 立刻变为 killed，晚连的订阅者只能拿到历史事件。
    const eventsPromise = readJobEvents(ctx.server.baseUrl, created.body.jobId, 45_000);
    await waitForSelfHealCall(ctx.stateDir, (calls) => calls.some((item) => item.taskId === 'T01'));

    const killed = await requestJson(ctx.server.baseUrl, '/api/jobs/kill', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: created.body.jobId }),
    });
    assert.equal(killed.status, 200, JSON.stringify(killed.body));

    const events = await eventsPromise;
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.ok, false);
    assert.ok(!events.some((event) => String(event.kind).startsWith('self_heal')), '人工中止不应触发自愈');

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.ok === false);
    assert.equal(record.consecutive_repair_count, 0);
    assert.equal(record.repair_exhausted, false);
    assert.deepEqual(record.repair_history || [], []);

    const calls = await readSelfHealCalls(ctx.stateDir);
    assert.equal(calls.filter((item) => String(item.taskId).includes('-diagnose-')).length, 0);
    assert.equal(calls.filter((item) => item.taskId === 'T01').length, 1, '中止后不得重启或续跑');
  } finally {
    await ctx.restore();
  }
});

test('AC-09: POST /api/pipeline/stop 中止运行中的子任务不做诊断、不计自愈次数', { timeout: 90_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'self-heal-pipeline-stop-', reqDir: 'REQ-T02' });
  const previousEnv = {
    PIPELINE_PANEL_RUN_DSH_SCRIPT: process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT,
    SELF_HEAL_MOCK_MODE: process.env.SELF_HEAL_MOCK_MODE,
    SELF_HEAL_MOCK_STATE: process.env.SELF_HEAL_MOCK_STATE,
  };
  try {
    const { scriptPath } = await ensureSelfHealMock();
    const stateDir = path.join(tempRoot, 'self-heal-pipeline-stop-state');
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.mkdir(stateDir, { recursive: true });
    process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = scriptPath;
    process.env.SELF_HEAL_MOCK_MODE = 'timeout-always';
    process.env.SELF_HEAL_MOCK_STATE = stateDir;

    await writeReqFile(ctx.workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
    const started = await startPipeline(ctx.server, ctx.workspace, 'REQ-T02', {
      mode: 'tasks_only',
      idleTimeoutSeconds: 20,
      hardTimeoutSeconds: 60,
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    await waitForSelfHealCall(stateDir, (calls) => calls.some((item) => item.taskId === 'T01'));

    const stopped = await stopPipeline(ctx.server, ctx.workspace, 'REQ-T02', started.body.runId);
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: 'REQ-T02' },
      (body) => pipelineTerminal(body),
      60_000,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'CANCELLED');

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.ok === false);
    assert.equal(record.consecutive_repair_count, 0);
    assert.equal(record.repair_exhausted, false);
    assert.deepEqual(record.repair_history || [], []);

    const calls = await readSelfHealCalls(stateDir);
    assert.equal(calls.filter((item) => String(item.taskId).includes('-diagnose-')).length, 0);
    assert.equal(calls.filter((item) => item.taskId === 'T01').length, 1, '停止后不得重启或续跑');
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await ctx.restore();
  }
});

test('AC-07: 非超时修复成功后写检查点并重启，新实例认领检查点自动续跑成功', { timeout: 150_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-restart-', mode: 'repair-ok' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
      permissionMode: 'danger-full-access',
      approvalPolicy: 'never',
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 120_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.ok, false);
    assert.equal(done.result.status, 'restarting');
    assert.equal(done.result.restart_pending, true);
    assert.match(String(done.result.restart_checkpoint), /\.panel-resume-\d+\.json$/);
    assert.ok(events.some((event) => event.kind === 'self_heal_repair_done' && event.level === 'info'));
    assert.ok(events.some((event) => event.kind === 'service_restarting' && event.level === 'warn'));
    assert.deepEqual(ctx.restartPorts, [ctx.server.port]);

    const checkpoint = JSON.parse(await fs.readFile(ctx.checkpointPath, 'utf8'));
    assert.equal(checkpoint.version, 1);
    assert.equal(checkpoint.triggerSource, 'manual_job');
    assert.equal(checkpoint.workDir, ctx.workspace);
    assert.equal(checkpoint.reqDir, 'REQ-T02');
    assert.equal(checkpoint.taskId, 'T01');
    assert.equal(checkpoint.pipelineRunId, '');
    assert.equal(checkpoint.pipelineMode, '');
    assert.equal(checkpoint.repairRound, 1);
    assert.equal(checkpoint.permissionMode, 'danger-full-access');
    assert.equal(checkpoint.approvalPolicy, 'never');
    assert.equal(checkpoint.autoWrapUp, false);
    assert.equal(checkpoint.dshMaxResumeRetries, 0);
    assert.equal(Date.parse(checkpoint.expiresAt) - Date.parse(checkpoint.createdAt), 600_000);

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.repair_history?.[0]?.ok === true);
    assert.equal(record.consecutive_repair_count, 1);
    assert.equal(record.repair_exhausted, false);
    assert.equal(record.repair_history.length, 1);

    const claimed = await ctx.server.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
    assert.equal(claimed.claimed, true, JSON.stringify(claimed));
    assert.equal(claimed.dispatched, true, JSON.stringify(claimed));
    assert.equal(claimed.triggerSource, 'manual_job');
    assert.equal(claimed.resumeFile, '.workflow/reqs/REQ-T02/runs/T01-selfheal-resume-1.md');
    assert.ok(await fileMissing(ctx.checkpointPath), '认领后检查点必须删除');
    assert.ok(await fileMissing(path.join(ctx.resumeDir, `.panel-resume-${ctx.server.port}.claiming.json`)));

    const resumeEvents = await readJobEvents(ctx.server.baseUrl, claimed.jobId, 120_000);
    const resumeDone = resumeEvents.find((event) => event.kind === 'done');
    assert.ok(resumeDone, '续跑缺少 done 事件: ' + JSON.stringify(resumeEvents.slice(-10)));
    assert.equal(resumeDone.result.ok, true, JSON.stringify(resumeDone.result));
    const calls = await readSelfHealCalls(ctx.stateDir);
    assert.deepEqual(calls.map((item) => item.taskId), ['T01', 'T01-diagnose-1', 'T01-repair-1', 'T01']);
    const repairPrompt = await fs.readFile(path.join(ctx.runsDir, 'T01-repair-1.md'), 'utf8');
    assert.match(repairPrompt, /"type":"session"/, '修复提示缺少 .jsonl 日志尾部');
    assert.match(repairPrompt, /mock stderr: 空指针异常/, '修复提示缺少 .err.log 日志尾部');
    assert.match(String(calls[3].feedbackFile), /T01-feedback-\d+\.md$/);
    const resumePrompt = await fs.readFile(
      path.join(ctx.runsDir, path.basename(String(calls[3].feedbackFile))),
      'utf8',
    );
    assert.match(resumePrompt, /断点续跑（T01，第 1 轮修复已完成）/);

    const again = await ctx.server.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
    assert.equal(again.claimed, false);
  } finally {
    await ctx.restore();
  }
});

test('AC-07: 流水线自愈重启落盘 RESTARTING，优雅关停不覆写，新实例认领并拉起续跑流水线', { timeout: 180_000 }, async () => {
  const resumeDir = path.join(tempRoot, 'self-heal-restart-pipeline-resume');
  await fs.rm(resumeDir, { recursive: true, force: true });
  await fs.mkdir(resumeDir, { recursive: true });
  const restartPorts = [];
  const ctx = await startPipelineCase({
    prefix: 'self-heal-restart-pipeline-',
    reqDir: 'REQ-T02',
    serverOptions: {
      resumeDir,
      restartService: async (port) => { restartPorts.push(port); },
    },
  });
  const previousEnv = {
    PIPELINE_PANEL_RUN_DSH_SCRIPT: process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT,
    SELF_HEAL_MOCK_MODE: process.env.SELF_HEAL_MOCK_MODE,
    SELF_HEAL_MOCK_STATE: process.env.SELF_HEAL_MOCK_STATE,
    SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS: process.env.SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS,
  };
  try {
    const { scriptPath } = await ensureSelfHealMock();
    const stateDir = path.join(tempRoot, 'self-heal-restart-pipeline-state');
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.mkdir(stateDir, { recursive: true });
    process.env.PIPELINE_PANEL_RUN_DSH_SCRIPT = scriptPath;
    process.env.SELF_HEAL_MOCK_MODE = 'repair-ok';
    process.env.SELF_HEAL_MOCK_STATE = stateDir;
    process.env.SELF_HEAL_DIAGNOSE_TIMEOUT_SECONDS = '10';

    await writeReqFile(ctx.workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
    const started = await startPipeline(ctx.server, ctx.workspace, 'REQ-T02', { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.runId;
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: 'REQ-T02' },
      (body) => (body.activeRun?.status || body.persistedState?.status) === 'RESTARTING',
      120_000,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'RESTARTING');
    assert.deepEqual(restartPorts, [ctx.server.port]);

    const checkpointPath = path.join(resumeDir, `.panel-resume-${ctx.server.port}.json`);
    const checkpoint = JSON.parse(await fs.readFile(checkpointPath, 'utf8'));
    assert.equal(checkpoint.triggerSource, 'pipeline');
    assert.equal(checkpoint.pipelineRunId, runId);
    assert.equal(checkpoint.pipelineMode, 'tasks_only');
    assert.equal(checkpoint.repairRound, 1);

    await performGracefulShutdown('SIGTERM', { server: ctx.server.rawServer, port: ctx.server.port, exit: false });
    const persisted = await readJsonFileSafe(path.join(ctx.runsDir, 'pipeline-state.json'));
    assert.equal(persisted.status, 'RESTARTING', '自愈重启态不得被优雅关停覆写为 CANCELLED');
    assert.equal(persisted.phase, 'RESTARTING');
    assert.equal(await fileMissing(checkpointPath), false, '检查点必须保留给新进程');

    const revived = await startServer({ resumeDir });
    try {
      const claimed = await revived.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
      assert.equal(claimed.claimed, true, JSON.stringify(claimed));
      assert.equal(claimed.dispatched, true, JSON.stringify(claimed));
      assert.equal(claimed.triggerSource, 'pipeline');
      assert.equal(claimed.runId, runId);
      assert.ok(await fileMissing(checkpointPath), '认领后检查点必须删除');
      assert.equal((await fetch(`${revived.baseUrl}/api/ping`)).status, 200);
      const resumeState = await readJsonFileSafe(path.join(ctx.runsDir, 'pipeline-state.json'));
      assert.notEqual(resumeState.status, 'RESTARTING', '认领后应进入续跑，不再停留在 RESTARTING');
      const again = await revived.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
      assert.equal(again.claimed, false);
      await stopPipeline(revived, ctx.workspace, 'REQ-T02', runId).catch(() => {});
    } finally {
      await revived.close();
    }
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await ctx.restore();
  }
});

test('AC-10: 自愈快照列表与回滚接口（空列表、未知快照 404、非法参数 400、未注册 403）', { timeout: 60_000 }, async () => {
  const workspace = await makeWorkspace('self-heal-snapshot-route-');
  await registerWorkspace(workspace);
  await writeReqFile(workspace, 'REQ-T02', 'tasks/T01.md', '# T01 任务书\n');
  const server = await startServer();
  try {
    const empty = await requestJson(
      server.baseUrl,
      `/api/reqs/self-heal-snapshots?workDir=${encodeURIComponent(workspace)}&reqDir=REQ-T02`,
    );
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.deepEqual(empty.body.snapshots, []);

    const missing = await requestJson(server.baseUrl, '/api/reqs/self-heal-rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workDir: workspace, reqDir: 'REQ-T02', snapshotId: 'repair-missing-1' }),
    });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));

    const traversal = await requestJson(server.baseUrl, '/api/reqs/self-heal-rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workDir: workspace, reqDir: 'REQ-T02', snapshotId: '../escape' }),
    });
    assert.equal(traversal.status, 400, JSON.stringify(traversal.body));

    const unregistered = await requestJson(
      server.baseUrl,
      `/api/reqs/self-heal-snapshots?workDir=${encodeURIComponent(path.join(tempRoot, 'claim-unregistered'))}&reqDir=REQ-T02`,
    );
    assert.equal(unregistered.status, 403, JSON.stringify(unregistered.body));
  } finally {
    await server.close();
  }
});

test('AC-07: confirm 模式先落盘待确认记录，claim-resume 后才认领检查点并续跑', { timeout: 150_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-confirm-', mode: 'repair-ok' });
  const postClaim = (workDir) => requestJson(ctx.server.baseUrl, '/api/pipeline/claim-resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workDir }),
  });
  try {
    const beforeJob = await postClaim(ctx.workspace);
    assert.equal(beforeJob.status, 409, JSON.stringify(beforeJob.body));

    await writeReqFile(ctx.workspace, 'REQ-T02', 'req-config.json', JSON.stringify({ selfHealResumeMode: 'confirm' }));
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
      permissionMode: 'danger-full-access',
      approvalPolicy: 'never',
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 120_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.status, 'restarting');
    assert.match(String(done.result.restart_checkpoint), /\.panel-resume-\d+\.json$/);
    assert.equal(await fileMissing(ctx.checkpointPath), false, '修复成功后必须先写检查点');

    const pendingPath = path.join(ctx.resumeDir, `.panel-resume-${ctx.server.port}.pending.json`);
    assert.equal(await fileMissing(pendingPath), true, '启动认领前不应有待确认记录');
    const gate = await ctx.server.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
    assert.equal(gate.claimed, false, JSON.stringify(gate));
    assert.equal(gate.pendingConfirm, true, JSON.stringify(gate));
    assert.equal(gate.taskId, 'T01');
    assert.equal(gate.reqDir, 'REQ-T02');
    assert.equal(gate.repairRound, 1);
    assert.equal(await fileMissing(ctx.checkpointPath), false, 'confirm 模式必须保留检查点本体');
    const pending = JSON.parse(await fs.readFile(pendingPath, 'utf8'));
    assert.equal(pending.taskId, 'T01');
    assert.equal(pending.workDir, ctx.workspace);
    assert.ok(Number.isFinite(Date.parse(pending.pendingAt)));

    const status = await requestJson(
      ctx.server.baseUrl,
      `/api/pipeline/status?workDir=${encodeURIComponent(ctx.workspace)}&reqDir=REQ-T02`,
    );
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.pendingResume?.taskId, 'T01');
    assert.equal(status.body.pendingResume?.repairRound, 1);

    const unregistered = await postClaim(path.join(tempRoot, 'claim-unregistered'));
    assert.equal(unregistered.status, 403, JSON.stringify(unregistered.body));

    const claimed = await postClaim(ctx.workspace);
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    assert.equal(claimed.body.claimed, true);
    assert.equal(claimed.body.dispatched, true);
    assert.ok(claimed.body.jobId);
    assert.equal(await fileMissing(pendingPath), true, '确认后必须清理待确认记录');
    assert.equal(await fileMissing(ctx.checkpointPath), true, '确认后检查点必须被认领删除');

    const claimedEvents = await readJobEvents(ctx.server.baseUrl, claimed.body.jobId, 120_000);
    assert.ok(claimedEvents.some((event) => event.kind === 'done'), '续跑任务缺少 done 事件');

    const again = await postClaim(ctx.workspace);
    assert.equal(again.status, 409, '重复确认必须被拒绝');
  } finally {
    await ctx.restore();
  }
});

test('AC-08: 超时续跑后再遇非超时失败，第 2 轮修复失败即熔断', { timeout: 150_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-mixed-', mode: 'timeout-then-code-error' });
  try {
    const created = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
      idleTimeoutSeconds: 2,
      hardTimeoutSeconds: 30,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const events = await readJobEvents(ctx.server.baseUrl, created.body.jobId, 120_000);
    const done = events.find((event) => event.kind === 'done');
    assert.ok(done, '缺少 done 事件: ' + JSON.stringify(events.slice(-10)));
    assert.equal(done.result.ok, false);
    assert.equal(done.result.repair_rounds, 2);
    assert.equal(done.result.repair_exhausted, true);
    assert.match(String(done.result.self_heal_blocked_reason), /熔断/);
    assert.equal(events.filter((event) => event.kind === 'self_heal_timeout_resume').length, 1);
    assert.equal(events.filter((event) => event.kind === 'self_heal_repair_failed').length, 1);
    assert.equal(events.filter((event) => event.kind === 'self_heal_exhausted').length, 1);

    const calls = await readSelfHealCalls(ctx.stateDir);
    assert.deepEqual(
      calls.map((item) => item.taskId),
      ['T01', 'T01-diagnose-1', 'T01', 'T01-diagnose-2', 'T01-repair-2'],
      '混合组合应依次为：首跑超时 → 诊断 → 超时续跑 → 诊断非超时 → 修复失败',
    );

    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.repair_exhausted === true);
    assert.equal(record.consecutive_repair_count, 2);
    assert.equal(record.last_failure_category, 'code_error');
    assert.deepEqual(record.repair_history.map((item) => item.action), ['timeout_resume', 'non_timeout_repair']);
    assert.equal(record.repair_history[1].ok, false);
    assert.ok(await fileMissing(ctx.checkpointPath), '熔断时不得写恢复检查点');
    assert.deepEqual(ctx.restartPorts, []);
  } finally {
    await ctx.restore();
  }
});

test('AC-08: 非超时失败两轮修复后续跑仍失败，第 3 次失败即熔断且不再重启', { timeout: 180_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-non-timeout-', mode: 'code-error-always' });
  try {
    const first = await postRunDsh(ctx.server.baseUrl, ctx.workspace, {
      autoSelfHeal: true,
      autoWrapUp: false,
      dshMaxResumeRetries: 0,
      permissionMode: 'danger-full-access',
      approvalPolicy: 'never',
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstEvents = await readJobEvents(ctx.server.baseUrl, first.body.jobId, 120_000);
    const firstDone = firstEvents.find((event) => event.kind === 'done');
    assert.ok(firstDone, '缺少 done 事件: ' + JSON.stringify(firstEvents.slice(-10)));
    assert.equal(firstDone.result.status, 'restarting');
    assert.equal(firstDone.result.repair_rounds, 1);
    assert.equal(firstDone.result.repair_exhausted, false);
    assert.ok(await fs.stat(ctx.checkpointPath).then(() => true, () => false), '第 1 轮修复后必须写检查点');

    const claim1 = await ctx.server.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
    assert.equal(claim1.claimed, true, JSON.stringify(claim1));
    assert.equal(claim1.resumeFile, '.workflow/reqs/REQ-T02/runs/T01-selfheal-resume-1.md');
    const secondEvents = await readJobEvents(ctx.server.baseUrl, claim1.jobId, 120_000);
    const secondDone = secondEvents.find((event) => event.kind === 'done');
    assert.ok(secondDone, '第 2 轮续跑缺少 done 事件: ' + JSON.stringify(secondEvents.slice(-10)));
    assert.equal(secondDone.result.status, 'restarting');
    assert.equal(secondDone.result.ok, false);
    assert.equal(secondDone.result.repair_rounds, 2);
    assert.equal(secondDone.result.repair_exhausted, false);
    const checkpoint2 = JSON.parse(await fs.readFile(ctx.checkpointPath, 'utf8'));
    assert.equal(checkpoint2.repairRound, 2);
    assert.equal(checkpoint2.taskId, 'T01');
    assert.equal(checkpoint2.triggerSource, 'manual_job');
    assert.deepEqual(ctx.restartPorts, [ctx.server.port, ctx.server.port]);

    const claim2 = await ctx.server.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
    assert.equal(claim2.claimed, true, JSON.stringify(claim2));
    assert.equal(claim2.resumeFile, '.workflow/reqs/REQ-T02/runs/T01-selfheal-resume-2.md');
    const thirdEvents = await readJobEvents(ctx.server.baseUrl, claim2.jobId, 120_000);
    const thirdDone = thirdEvents.find((event) => event.kind === 'done');
    assert.ok(thirdDone, '第 3 次续跑缺少 done 事件: ' + JSON.stringify(thirdEvents.slice(-10)));
    assert.equal(thirdDone.result.ok, false);
    assert.equal(thirdDone.result.repair_exhausted, true, JSON.stringify(thirdDone.result));
    assert.equal(thirdDone.result.repair_rounds, 2);
    assert.match(String(thirdDone.result.self_heal_blocked_reason), /熔断/);
    assert.equal(thirdEvents.filter((event) => event.kind === 'self_heal_repair_start').length, 0);
    assert.equal(thirdEvents.filter((event) => event.kind === 'service_restarting').length, 0);
    assert.equal(thirdEvents.filter((event) => event.kind === 'self_heal_exhausted').length, 1);
    assert.ok(await fileMissing(ctx.checkpointPath), '熔断后不得再写检查点');
    assert.deepEqual(ctx.restartPorts, [ctx.server.port, ctx.server.port], '熔断后不得再次重启');

    const calls = await readSelfHealCalls(ctx.stateDir);
    assert.deepEqual(
      calls.map((item) => item.taskId),
      ['T01', 'T01-diagnose-1', 'T01-repair-1', 'T01', 'T01-diagnose-2', 'T01-repair-2', 'T01'],
      '非超时+非超时组合：每轮诊断/修复各一次，第 3 次失败不再诊断',
    );
    const record = await waitForSessionsRecord(ctx.runsDir, 'T01', (item) => item.repair_exhausted === true);
    assert.equal(record.consecutive_repair_count, 2);
    assert.equal(record.last_failure_category, 'code_error');
    assert.deepEqual(record.repair_history.map((item) => item.action), ['non_timeout_repair', 'non_timeout_repair']);
  } finally {
    await ctx.restore();
  }
});

test('AC-10: 启动认领校验失败一律删除检查点且不派发（TTL/版本/工作区/标识/预算/损坏）', { timeout: 120_000 }, async () => {
  const ctx = await startSelfHealCase({ prefix: 'self-heal-claim-', mode: 'timeout-always' });
  const claimingPath = path.join(ctx.resumeDir, `.panel-resume-${ctx.server.port}.claiming.json`);
  try {
    await fs.mkdir(ctx.runsDir, { recursive: true });
    const base = {
      version: 1,
      triggerSource: 'manual_job',
      workDir: ctx.workspace,
      reqDir: 'REQ-T02',
      taskId: 'T01',
      pipelineRunId: '',
      pipelineMode: '',
      sessionId: '',
      repairRound: 1,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const expectReject = async (patch, pattern) => {
      await fs.writeFile(ctx.checkpointPath, JSON.stringify({ ...base, ...patch }), 'utf8');
      const result = await ctx.server.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
      assert.equal(result.claimed, false, JSON.stringify(result));
      assert.match(String(result.reason), pattern);
      assert.ok(await fileMissing(ctx.checkpointPath), '校验失败必须放弃认领（检查点已删除）');
      assert.ok(await fileMissing(claimingPath), '校验失败必须清理 .claiming.json');
      assert.equal((await fetch(`${ctx.server.baseUrl}/api/ping`)).status, 200, '校验失败不得影响服务');
    };
    const seedSessions = (record) => fs.writeFile(
      path.join(ctx.runsDir, 'sessions.json'),
      JSON.stringify({ T01: record }),
      'utf8',
    );

    await expectReject({ expiresAt: new Date(Date.now() - 60_000).toISOString() }, /已过期/);
    await expectReject({ version: 2 }, /版本不支持/);
    await expectReject({ workDir: path.join(tempRoot, 'self-heal-claim-unregistered') }, /工作区未注册/);
    await expectReject({ taskId: '../escape' }, /非法 taskId/);
    await expectReject({ reqDir: '..\\escape' }, /非法 reqDir/);
    await expectReject({ reqDir: 'REQ-MISSING' }, /需求目录不存在/);
    await expectReject({ repairRound: 3 }, /越界/);
    await expectReject({ repairRound: 2 }, /尚未落盘修复计数/);

    await seedSessions({ consecutive_repair_count: 2, repair_exhausted: true });
    await expectReject({ repairRound: 2 }, /熔断/);
    await seedSessions({ consecutive_repair_count: 2, repair_exhausted: false });
    await expectReject({ repairRound: 1 }, /陈旧检查点/);
    await seedSessions({ consecutive_repair_count: 3, repair_exhausted: false });
    await expectReject({ repairRound: 2 }, /超过上限/);

    await fs.writeFile(ctx.checkpointPath, 'this is not json {', 'utf8');
    const broken = await ctx.server.rawServer.processResumeCheckpointOnStartup({ port: ctx.server.port });
    assert.equal(broken.claimed, false);
    assert.match(String(broken.reason), /无法解析/);
    assert.ok(await fileMissing(ctx.checkpointPath));
    assert.ok(await fileMissing(claimingPath));
  } finally {
    await ctx.restore();
  }
});

test('T03(1): verify 命令失败时短路独立验收并落客观证据', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-verify-cmd-fail-' });
  try {
    await fs.mkdir(path.join(ctx.reqRoot, 'tasks'), { recursive: true });
    await fs.writeFile(
      path.join(ctx.reqRoot, 'tasks', 'T01.md'),
      [
        '---',
        'id: T01',
        'verify:',
        '  - name: 必败自检',
        '    argv:',
        '      - node',
        '      - -e',
        '      - console.error("BOOM-COMMAND"); process.exit(1)',
        '    timeout_seconds: 60',
        '---',
        '',
        '# T01',
        '',
      ].join('\n'),
      'utf8',
    );
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'verify_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'FAILED');

    const evidence = await readJsonFileSafe(path.join(ctx.runsDir, 'verify-evidence.json'));
    assert.ok(evidence, '未生成 verify-evidence.json');
    assert.equal(evidence.commandsStatus, 'FAILED');
    assert.deepEqual(evidence.failedTaskIds, ['T01']);
    assert.equal(evidence.results.length, 1);
    assert.equal(evidence.results[0].name, '必败自检');
    assert.equal(evidence.results[0].passed, false);
    assert.equal(evidence.results[0].exitCode, 1);
    assert.match(evidence.results[0].stderrTail, /BOOM-COMMAND/);

    const agyState = await readJsonFileSafe(ctx.agyStateFile);
    assert.equal(
      (agyState?.calls || []).filter((call) => call.role === 'verify').length,
      0,
      '命令失败后不应再调 agy 验收',
    );

    const detail = await requestJson(
      ctx.server.baseUrl,
      `/api/reqs/detail?${new URLSearchParams({ workDir: ctx.workspace, reqDir: ctx.reqDir })}`,
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.verifyEvidence?.commandsStatus, 'FAILED');
  } finally {
    await ctx.restore();
  }
});

test('T03(2): verify 命令全部通过后继续 agy 验收并按 PASSED 放行', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 'pipeline-verify-cmd-pass-' });
  try {
    await fs.mkdir(path.join(ctx.reqRoot, 'tasks'), { recursive: true });
    await fs.writeFile(
      path.join(ctx.reqRoot, 'tasks', 'T01.md'),
      [
        '---',
        'id: T01',
        'verify:',
        '  - name: 必过自检',
        '    argv:',
        '      - node',
        '      - -e',
        '      - process.exit(0)',
        '    timeout_seconds: 60',
        '---',
        '',
        '# T01',
        '',
      ].join('\n'),
      'utf8',
    );
    process.env.PIPELINE_VERIFY_SEQUENCE = '["PASSED"]';
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'verify_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'PASSED');

    const evidence = await readJsonFileSafe(path.join(ctx.runsDir, 'verify-evidence.json'));
    assert.ok(evidence, '未生成 verify-evidence.json');
    assert.equal(evidence.commandsStatus, 'PASSED');
    assert.deepEqual(evidence.failedTaskIds, []);
    assert.equal(evidence.results.length, 1);
    assert.equal(evidence.results[0].passed, true);
    assert.equal(evidence.results[0].exitCode, 0);

    const agyState = await readJsonFileSafe(ctx.agyStateFile);
    assert.equal(
      (agyState?.calls || []).filter((call) => call.role === 'verify').length,
      1,
      '命令通过后应继续 agy 验收',
    );
  } finally {
    await ctx.restore();
  }
});

test('T05: stages.coding.provider 指向自定义 CLI 时动态路由任务，且不拉起 dsh', { timeout: 90_000 }, async () => {
  const callsFile = path.join(tempRoot, `t05-provider-calls-${Date.now()}.jsonl`);
  const providerId = 't05-mock-coding-cli';
  const { defaultProviderRegistry } = await import('../src/providers/registry.mjs');
  const { GenericCliProvider } = await import('../src/providers/generic-cli.mjs');
  defaultProviderRegistry.register(new GenericCliProvider({
    id: providerId,
    name: 'T05 Mock Coding CLI',
    command: process.execPath,
    buildArgs: () => ['-e', `
      const fs = require('fs');
      fs.mkdirSync('.workflow/reqs/REQ-T05/runs', { recursive: true });
      fs.writeFileSync('.workflow/reqs/REQ-T05/runs/T01-report.md', '自定义 provider 执行完成');
      fs.appendFileSync(${JSON.stringify(callsFile)}, 'called\\n');
      console.log('custom coding provider done');
    `],
  }));

  const ctx = await startPipelineCase({ prefix: 'pipeline-t05-', reqDir: 'REQ-T05' });
  try {
    await writeReqFile(
      ctx.workspace,
      ctx.reqDir,
      'tasks/T01.md',
      '# T01 任务书\n\n## 目标\n\n- 由自定义 coding provider 完成任务\n',
    );
    await writeReqFile(
      ctx.workspace,
      ctx.reqDir,
      'req-config.json',
      JSON.stringify({ stages: { coding: { provider: providerId } } }),
    );

    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.activeRun?.status || status.persistedState?.status, 'PASSED');

    assert.equal(await readJsonFileSafe(ctx.dshStateFile), null, '自定义 provider 路由后不应拉起 dsh');
    const report = await fs.readFile(path.join(ctx.runsDir, 'T01-report.md'), 'utf8');
    assert.equal(report, '自定义 provider 执行完成');

    const sessions = await readJsonFileSafe(path.join(ctx.runsDir, 'sessions.json'));
    assert.equal(sessions?.T01?.report_source, 'external');
    assert.equal(sessions?.T01?.provider, providerId);

    const calls = (await fs.readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(calls.length, 1, '自定义 provider 应只被调用一次');
  } finally {
    await ctx.restore();
  }
});

async function registerMockCodingProvider(id, targetRelPath) {
  const { defaultProviderRegistry } = await import('../src/providers/registry.mjs');
  const { GenericCliProvider } = await import('../src/providers/generic-cli.mjs');
  defaultProviderRegistry.register(new GenericCliProvider({
    id,
    name: id,
    command: process.execPath,
    buildArgs: () => ['-e', `const fs=require('fs');const path=require('path');const p=${JSON.stringify(targetRelPath)};fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,'leak');console.log('scope-provider-done');`],
  }));
}

function gitInit(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['init'], { cwd, windowsHide: true });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git init exit ${code}`))));
  });
}

async function startScopeCase(providerId, { enforcement, allowedGlobs = ['src/**'] }) {
  const ctx = await startPipelineCase({ prefix: `pipeline-t06-${enforcement}-`, reqDir: 'REQ-T06' });
  await gitInit(ctx.workspace);
  await writeReqFile(
    ctx.workspace,
    ctx.reqDir,
    'tasks/T01.md',
    `---\nid: T01\ntitle: 范围门禁任务\nallowed_globs:\n${allowedGlobs.map((glob) => `  - ${glob}`).join('\n')}\n---\n# T01 任务书\n\n## 目标\n\n- 修改目标文件\n`,
  );
  await writeReqFile(
    ctx.workspace,
    ctx.reqDir,
    'req-config.json',
    JSON.stringify({ scopeEnforcement: enforcement, stages: { coding: { provider: providerId } } }),
  );
  return ctx;
}

test('T06: strict 模式下越界修改导致任务 failed、流水线 FAILED 且记录 scopeViolations', { timeout: 90_000 }, async () => {
  const providerId = `t06-strict-${Date.now()}`;
  await registerMockCodingProvider(providerId, 'outside/leak.txt');
  const ctx = await startScopeCase(providerId, { enforcement: 'strict' });
  try {
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.persistedState?.status, 'FAILED');
    assert.match(status.persistedState?.error || '', /修改越界/);
    const taskState = status.persistedState?.taskStates?.T01;
    assert.equal(taskState?.status, 'failed');
    assert.deepEqual(taskState?.scopeViolations, ['outside/leak.txt']);
  } finally {
    await ctx.restore();
  }
});

test('T06: warn 模式下越界修改只记录 scopeViolations 并允许任务通过', { timeout: 90_000 }, async () => {
  const providerId = `t06-warn-${Date.now()}`;
  await registerMockCodingProvider(providerId, 'outside/leak.txt');
  const ctx = await startScopeCase(providerId, { enforcement: 'warn' });
  try {
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.persistedState?.status, 'PASSED');
    const taskState = status.persistedState?.taskStates?.T01;
    assert.equal(taskState?.status, 'passed');
    assert.deepEqual(taskState?.scopeViolations, ['outside/leak.txt']);
  } finally {
    await ctx.restore();
  }
});

test('T06: .workflow/reqs/<REQ>/runs 下的报告写入自动豁免，不产生 scopeViolations', { timeout: 90_000 }, async () => {
  const providerId = `t06-exempt-${Date.now()}`;
  await registerMockCodingProvider(providerId, '.workflow/reqs/REQ-T06/runs/T01-report.md');
  const ctx = await startScopeCase(providerId, { enforcement: 'strict' });
  try {
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
    );
    assert.equal(status.persistedState?.status, 'PASSED');
    const taskState = status.persistedState?.taskStates?.T01;
    assert.equal(taskState?.status, 'passed');
    assert.equal(taskState?.scopeViolations, undefined);
  } finally {
    await ctx.restore();
  }
});

async function waitForEventsJsonl(file, lastSeq, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    const lines = text.split(/\r?\n/).filter(Boolean);
    const last = lines.length ? JSON.parse(lines.at(-1)).seq : 0;
    if (last === lastSeq) return lines;
    if (Date.now() > deadline) {
      throw new Error(`events.jsonl 未在 ${timeoutMs}ms 内写完（last=${last}, expect=${lastSeq}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('T07: 事件 jsonl 含单调递增 seq，SSE since 游标只回放后续事件', { timeout: 90_000 }, async () => {
  const providerId = `t07-${Date.now()}`;
  await registerMockCodingProvider(providerId, 'src/ok.txt');
  const ctx = await startScopeCase(providerId, { enforcement: 'warn' });
  try {
    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'tasks_only' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.runId;
    const status = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId },
      pipelineTerminal,
    );
    const lastSeq = status.persistedState?.lastSeq;
    assert.ok(Number.isInteger(lastSeq) && lastSeq > 0, '持久化快照缺少 lastSeq');

    const eventsFile = path.join(ctx.runsDir, `${runId}-events.jsonl`);
    const lines = await waitForEventsJsonl(eventsFile, lastSeq);
    const seqs = lines.map((line) => JSON.parse(line).seq);
    assert.equal(seqs[0], 1);
    for (let index = 1; index < seqs.length; index += 1) {
      assert.ok(seqs[index] > seqs[index - 1], 'events.jsonl 的 seq 必须单调递增');
    }
    assert.equal(seqs.at(-1), lastSeq);

    const streamUrl = (since) => `${ctx.server.baseUrl}/api/pipeline/stream?${new URLSearchParams({
      workDir: ctx.workspace,
      reqDir: ctx.reqDir,
      runId,
      ...(since === undefined ? {} : { since: String(since) }),
    })}`;
    const sinceRes = await fetch(streamUrl(3), { signal: AbortSignal.timeout(10_000) });
    assert.equal(sinceRes.status, 200);
    const replayed = parseSsePayload(await sinceRes.text());
    assert.ok(replayed.length > 0);
    assert.ok(replayed.every((event) => Number.isInteger(event.seq) && event.seq > 3));
    assert.equal(new Set(replayed.map((event) => event.seq)).size, replayed.length);

    const fullRes = await fetch(streamUrl(), { signal: AbortSignal.timeout(10_000) });
    const full = parseSsePayload(await fullRes.text());
    assert.equal(replayed.length, full.filter((event) => event.seq > 3).length);

    const badRes = await fetch(streamUrl(-1), { signal: AbortSignal.timeout(10_000) });
    assert.equal(badRes.status, 400);
  } finally {
    await ctx.restore();
  }
});

test('T07: pruneRunsJsonl 仅保留最近 20 个 jsonl 文件', { timeout: 30_000 }, async () => {
  const { pruneRunsJsonl } = await import('../src/orchestrator/state.mjs');
  const dir = await fs.mkdtemp(path.join(tempRoot, 'prune-jsonl-'));
  try {
    const base = Date.now() - 25_000;
    for (let index = 0; index < 25; index += 1) {
      const file = path.join(dir, `run-${String(index).padStart(2, '0')}.jsonl`);
      await fs.writeFile(file, '{}\n');
      const stamp = new Date(base + index * 1000);
      await fs.utimes(file, stamp, stamp);
    }
    const result = await pruneRunsJsonl(dir);
    assert.equal(result.kept.length, 20);
    assert.equal(result.removed.length, 5);
    const remaining = (await fs.readdir(dir)).filter((name) => name.endsWith('.jsonl')).sort();
    assert.equal(remaining.length, 20);
    assert.ok(!remaining.includes('run-00.jsonl'));
    assert.ok(remaining.includes('run-24.jsonl'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('T08: task-attach 写任务报告并更新 sessions.json，非法 taskId 拒绝', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 't08-attach-' });
  try {
    const attached = await requestJson(ctx.server.baseUrl, '/api/reqs/task-attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workDir: ctx.workspace,
        reqDir: ctx.reqDir,
        taskId: 'T01',
        content: '# T01 报告\n\n面板外回填内容\n',
      }),
    });
    assert.equal(attached.status, 200, JSON.stringify(attached.body));
    assert.equal(attached.body.ok, true);
    assert.equal(attached.body.relPath, 'runs/T01-report.md');
    assert.equal(attached.body.sessionsUpdated, true);
    const report = await fs.readFile(path.join(ctx.runsDir, 'T01-report.md'), 'utf8');
    assert.match(report, /面板外回填内容/);
    const sessions = JSON.parse(await fs.readFile(path.join(ctx.runsDir, 'sessions.json'), 'utf8'));
    assert.equal(sessions.T01.ok, true);
    assert.equal(sessions.T01.report_source, 'attached');

    const handoff = await requestJson(ctx.server.baseUrl, '/api/reqs/task-attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workDir: ctx.workspace,
        reqDir: ctx.reqDir,
        target: 'prd',
        content: '# PRD 回填\n',
      }),
    });
    assert.equal(handoff.status, 200, JSON.stringify(handoff.body));
    assert.equal(handoff.body.relPath, '02-prd.md');
    assert.match(await fs.readFile(path.join(ctx.reqRoot, '02-prd.md'), 'utf8'), /PRD 回填/);

    const badTask = await requestJson(ctx.server.baseUrl, '/api/reqs/task-attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, taskId: '../evil', content: 'x' }),
    });
    assert.equal(badTask.status, 400, JSON.stringify(badTask.body));
    const badTarget = await requestJson(ctx.server.baseUrl, '/api/reqs/task-attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, target: '../../x', content: 'x' }),
    });
    assert.equal(badTarget.status, 400, JSON.stringify(badTarget.body));
    const empty = await requestJson(ctx.server.baseUrl, '/api/reqs/task-attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, taskId: 'T01', content: '   ' }),
    });
    assert.equal(empty.status, 400, JSON.stringify(empty.body));
  } finally {
    await ctx.restore();
  }
});

test('T08: verify-run 手动执行客观验收命令并返回证据', { timeout: 60_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 't08-verify-' });
  try {
    const evidence = await requestJson(ctx.server.baseUrl, '/api/reqs/verify-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workDir: ctx.workspace,
        reqDir: ctx.reqDir,
        extraCommands: ['node -e "process.exit(0)"'],
      }),
    });
    assert.equal(evidence.status, 200, JSON.stringify(evidence.body));
    assert.equal(evidence.body.commandsStatus, 'PASSED');
    assert.equal(evidence.body.ok, true);
    assert.equal(evidence.body.evidencePath, 'runs/verify-evidence.json');
    assert.equal(evidence.body.results.length, 1);
    assert.equal(evidence.body.results[0].passed, true);
    const onDisk = JSON.parse(await fs.readFile(path.join(ctx.runsDir, 'verify-evidence.json'), 'utf8'));
    assert.equal(onDisk.commandsStatus, 'PASSED');

    const invalid = await requestJson(ctx.server.baseUrl, '/api/reqs/verify-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDir: ctx.workspace, reqDir: ctx.reqDir, extraCommands: 'not-array' }),
    });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  } finally {
    await ctx.restore();
  }
});

test('T08: bin/reqp.mjs 输出单行 JSON，失败码与退出码符合约定', { timeout: 120_000 }, async () => {
  const ctx = await startPipelineCase({ prefix: 't08-cli-' });
  const runCli = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repoRoot, 'bin', 'reqp.mjs'), ...args, '--base', ctx.server.baseUrl], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('exit', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
  try {
    const list = await runCli(['req', 'list', '--work-dir', ctx.workspace]);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(list.stdout.split(/\r?\n/).length, 1, list.stdout);
    assert.equal(JSON.parse(list.stdout).ok, true);

    const attach = await runCli([
      'task', 'attach', 'T02',
      '--work-dir', ctx.workspace,
      '--req-dir', ctx.reqDir,
      '--content', 'CLI 回填报告',
    ]);
    assert.equal(attach.code, 0, attach.stderr);
    assert.equal(JSON.parse(attach.stdout).relPath, 'runs/T02-report.md');
    assert.match(await fs.readFile(path.join(ctx.runsDir, 'T02-report.md'), 'utf8'), /CLI 回填报告/);

    const bad = await runCli(['task', 'attach', '../evil', '--work-dir', ctx.workspace, '--req-dir', ctx.reqDir, '--content', 'x']);
    assert.equal(bad.code, 1, bad.stdout);
    assert.match(bad.stderr, /^error: /);
    assert.equal(bad.stdout, '');

    const usage = await runCli(['pipeline', 'stop', '--work-dir', ctx.workspace, '--req-dir', ctx.reqDir, '--run-id', 'x']);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /^error: usage: /);

    const started = await startPipeline(ctx.server, ctx.workspace, ctx.reqDir, { mode: 'full' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const terminal = await waitForPipeline(
      ctx.server.baseUrl,
      { workDir: ctx.workspace, reqDir: ctx.reqDir, runId: started.body.runId },
      pipelineTerminal,
      90_000,
    );
    assert.ok(['PASSED', 'FAILED'].includes(terminal.persistedState?.status), JSON.stringify(terminal));
    const events = await runCli([
      'events', 'tail',
      '--work-dir', ctx.workspace,
      '--req-dir', ctx.reqDir,
      '--run-id', started.body.runId,
      '--since', '0',
    ]);
    assert.equal(events.code, 0, events.stderr);
    const payload = JSON.parse(events.stdout);
    assert.equal(payload.ok, true);
    assert.ok(Array.isArray(payload.events) && payload.events.length > 0);
    assert.ok(payload.lastSeq >= 1);
    assert.deepEqual(payload.events.map((event) => event.seq), payload.events.map((event) => event.seq).slice().sort((a, b) => a - b));
  } finally {
    await ctx.restore();
  }
});
