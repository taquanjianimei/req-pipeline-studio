import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseTaskSpecMetadata,
  scopesOverlap,
  buildTaskExecutionWaves,
  formatDagPlanSummary,
} from '../src/orchestrator/dag.mjs';
import { validateReqConfig } from '../server.mjs';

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
  - T99
---
# T02 无文件边界声明
`;
  const spec2 = parseTaskSpecMetadata('T02', md2, ['T01', 'T02']);
  assert.deepEqual(spec2.dependsOn, ['T01']);
  assert.equal(spec2.hasExplicitScope, false);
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
