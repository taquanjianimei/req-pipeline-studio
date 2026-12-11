import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  parseTaskSpecMetadata,
  scopesOverlap,
  buildTaskExecutionWaves,
  formatDagPlanSummary,} from '../src/orchestrator/dag.mjs';
import { validateReqConfig } from '../server.mjs';
import { finalizePipeline } from '../src/orchestrator/state.mjs';

test('parseTaskSpecMetadata 解析 inline/multiline depends_on 与允许修改的文件章节', () => {
  const md1 = `---
depends_on: [T01, T02]
---
# T03 联调

## 允许修改的文件
- \`src/routes/jobs.mjs\`（更新接口）
- \`public/app.js\`

## 改动步骤
- 修改 \`unrelated/should-not-match.mjs\`
`;
  const spec1 = parseTaskSpecMetadata('T03', md1, ['T01', 'T02', 'T03']);
  assert.deepEqual(spec1.dependsOn, ['T01', 'T02']);
  assert.deepEqual(spec1.allowedFiles, ['src/routes/jobs.mjs', 'public/app.js']);
  assert.equal(spec1.hasExplicitScope, true);

  const md2 = `---
depends_on:
  - T01
---
# T02 无文件边界声明
`;
  const spec2 = parseTaskSpecMetadata('T02', md2, ['T01', 'T02']);
  assert.deepEqual(spec2.dependsOn, ['T01']);
  assert.equal(spec2.hasExplicitScope, false);
  assert.equal(spec2.legacyContract, true);
});

test('parseTaskSpecMetadata 解析完整 frontmatter（allowed_globs / verify / ac）', () => {
  const md = `---
id: T02
title: 任务契约升级
depends_on: [T01]
allowed_globs:
  - src/orchestrator/dag.mjs
  - tests/dag.test.mjs
ac: [AC-P0-04, AC-P0-05]
verify:
  - name: dag-unit
    argv: ["node", "--test", "tests/dag.test.mjs"]
    expect: exit0
    timeout_seconds: 60
  - name: lint
    argv:
      - node
      - --version
    optional: true
---
# T02 正文
`;
  const spec = parseTaskSpecMetadata('T02', md, ['T01', 'T02']);
  assert.equal(spec.id, 'T02');
  assert.equal(spec.title, '任务契约升级');
  assert.deepEqual(spec.dependsOn, ['T01']);
  assert.deepEqual(spec.allowedGlobs, ['src/orchestrator/dag.mjs', 'tests/dag.test.mjs']);
  assert.equal(spec.legacyContract, false);
  assert.equal(spec.hasExplicitScope, true);
  assert.deepEqual(spec.ac, ['AC-P0-04', 'AC-P0-05']);
  assert.deepEqual(spec.verify, [
    { name: 'dag-unit', argv: ['node', '--test', 'tests/dag.test.mjs'], expect: 'exit0', timeoutSeconds: 60, optional: false },
    { name: 'lint', argv: ['node', '--version'], expect: 'exit0', timeoutSeconds: 300, optional: true },
  ]);
});

test('parseTaskSpecMetadata 拒绝未知 depends_on 依赖', () => {
  const md = `---
depends_on: [T01, T99]
---
# T02
`;
  assert.throws(
    () => parseTaskSpecMetadata('T02', md, ['T01', 'T02']),
    (err) => err.statusCode === 400 && /T99/.test(err.message),
  );
});

test('parseTaskSpecMetadata 拒绝非法 verify（空 argv / 非法 expect / 越界超时）', () => {
  const wrap = (verifyLines) => `---\nverify:\n${verifyLines}\n---\n# T01\n`;
  assert.throws(
    () => parseTaskSpecMetadata('T01', wrap('  - name: empty\n    argv: []'), ['T01']),
    /argv/,
  );
  assert.throws(
    () => parseTaskSpecMetadata('T01', wrap('  - name: bad\n    argv: ["node"]\n    expect: exit1'), ['T01']),
    /expect/,
  );
  assert.throws(
    () => parseTaskSpecMetadata('T01', wrap('  - name: slow\n    argv: ["node"]\n    timeout_seconds: 2'), ['T01']),
    /timeout_seconds/,
  );
});

test('parseTaskSpecMetadata 无 frontmatter 的旧任务书标记 legacyContract', () => {
  const md = `# T05 旧任务书
## 允许修改的文件
- \`src/routes/jobs.mjs\`
`;
  const spec = parseTaskSpecMetadata('T05', md, ['T05']);
  assert.deepEqual(spec.allowedFiles, ['src/routes/jobs.mjs']);
  assert.equal(spec.legacyContract, true);
  assert.deepEqual(spec.allowedGlobs, []);
  assert.deepEqual(spec.verify, []);
});

test('scopesOverlap 精准识别同文件、目录前缀与缺省边界冲突', () => {
  const a = { hasExplicitScope: true, allowedFiles: ['src/routes/jobs.mjs'] };
  const b = { hasExplicitScope: true, allowedFiles: ['public/app.js'] };
  const c = { hasExplicitScope: true, allowedFiles: ['src/routes'] };
  const d = { hasExplicitScope: false, allowedFiles: [] };

  assert.equal(scopesOverlap(a, b), false);
  assert.equal(scopesOverlap(a, c), true);
  assert.equal(scopesOverlap(a, d), true);
});

test('buildTaskExecutionWaves 按菱形 DAG + 无冲突文件自动并行分波', () => {
  const specs = [
    { taskId: 'T01', dependsOn: [], allowedFiles: ['src/config/constants.mjs'], hasExplicitScope: true },
    { taskId: 'T02', dependsOn: ['T01'], allowedFiles: ['src/providers/claude.mjs'], hasExplicitScope: true },
    { taskId: 'T03', dependsOn: ['T01'], allowedFiles: ['src/providers/codex.mjs'], hasExplicitScope: true },
    { taskId: 'T04', dependsOn: ['T01'], allowedFiles: ['src/providers/claude.mjs'], hasExplicitScope: true }, // 与 T02 冲突
    { taskId: 'T05', dependsOn: ['T02', 'T03', 'T04'], allowedFiles: ['server.mjs'], hasExplicitScope: true },
  ];

  const parallelPlan = buildTaskExecutionWaves(specs, { maxConcurrency: 3 });
  assert.deepEqual(parallelPlan.waves, [
    ['T01'],
    ['T02', 'T03'],
    ['T04'],
    ['T05'],
  ]);
  assert.match(formatDagPlanSummary(parallelPlan), /W2\[T02 \|\| T03\]/);

  // maxConcurrency = 1 时退化为严格拓扑串行
  const serialPlan = buildTaskExecutionWaves(specs, { maxConcurrency: 1 });
  assert.deepEqual(serialPlan.waves, [['T01'], ['T02'], ['T03'], ['T04'], ['T05']]);
});

test('buildTaskExecutionWaves 检测循环依赖并抛出 400 错误', () => {
  const cyclic = [
    { taskId: 'T01', dependsOn: ['T02'], allowedFiles: ['a.js'], hasExplicitScope: true },
    { taskId: 'T02', dependsOn: ['T01'], allowedFiles: ['b.js'], hasExplicitScope: true },
  ];
  assert.throws(() => buildTaskExecutionWaves(cyclic, { maxConcurrency: 2 }), /环路/);
});

test('validateReqConfig 校验 maxParallelTasks 范围 1..4 并兼容旧配置', () => {
  const def = validateReqConfig({});
  assert.equal(def.maxParallelTasks, null);

  const ok = validateReqConfig({ maxParallelTasks: 3 });
  assert.equal(ok.maxParallelTasks, 3);

  assert.throws(() => validateReqConfig({ maxParallelTasks: 0 }), /1\.\.4/);
  assert.throws(() => validateReqConfig({ maxParallelTasks: 5 }), /1\.\.4/);
});

test('finalizePipeline 收尾时杀掉 activeChildren 里的全部子进程', { timeout: 60_000 }, async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'req-panel-finalize-'));
  const reqRoot = path.join(workDir, '.workflow', 'reqs', 'REQ-T01');
  await fs.mkdir(reqRoot, { recursive: true });

  const children = [0, 1].map(() => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  }));
  const exited = children.map((child) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未被终止')), 20000);
    child.once('close', () => { clearTimeout(timer); resolve(); });
    child.once('error', reject);
  }));
  await Promise.all(children.map((child) => new Promise((resolve) => child.once('spawn', resolve))));

  const jobs = children.map((child) => ({ taskId: 'T01', child, logFiles: [], killRequested: false }));
  const run = {
    runId: 'run-finalize-test',
    workDir,
    reqDir: 'REQ-T01',
    reqRoot,
    mode: 'execute',
    status: 'running',
    phase: 'coding',
    taskStates: {},
    reworkRound: 0,
    maxReworkRounds: 1,
    verifyingCount: 0,
    startedAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
    events: [],
    clients: new Map(),
    activeChildren: new Map(),
    activeChild: null,
  };
  jobs.forEach((job, index) => run.activeChildren.set(`T0${index + 1}`, { type: 'dsh', job }));

  try {
    await finalizePipeline(run, 'CANCELLED');
    await Promise.all(exited);
    assert.equal(run.activeChildren.size, 0);
    assert.ok(jobs.every((job) => job.killRequested === true), '每个子任务都标记了 killRequested');
  } finally {
    for (const child of children) child.kill();
    await fs.rm(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('T06: matchGlob 支持单星、双星、精确路径、目录前缀与反斜杠归一化', async () => {
  const { matchGlob } = await import('../src/orchestrator/scope-guard.mjs');

  assert.equal(matchGlob('src/a.js', 'src/a.js'), true);
  assert.equal(matchGlob('./src/a.js', 'src/a.js'), true);
  assert.equal(matchGlob('src\\a.js', 'src/a.js'), true);
  assert.equal(matchGlob('src/deep/a.js', 'src/*'), false);
  assert.equal(matchGlob('src/deep/a.js', 'src/**'), true);
  assert.equal(matchGlob('src/deep/a.js', 'src/**/*.js'), true);
  assert.equal(matchGlob('src/a.js', '**/*.js'), true);
  assert.equal(matchGlob('tests/x.test.mjs', 'tests/*.test.mjs'), true);
  assert.equal(matchGlob('tests/deep/x.test.mjs', 'tests/*.test.mjs'), false);
  assert.equal(matchGlob('src/metrics/a.js', 'src/metrics'), true);
  assert.equal(matchGlob('src/metrics/a.js', 'src/metrics/'), true);
  assert.equal(matchGlob('src/metrics.js', 'src/metrics'), false);
  assert.equal(matchGlob('a/b/c.txt', '**/c.txt'), true);
  assert.equal(matchGlob('x.txt', '?.txt'), true);
  assert.equal(matchGlob('xy.txt', '?.txt'), false);
  assert.equal(matchGlob('', '*'), false);
});
