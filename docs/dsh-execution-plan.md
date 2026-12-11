# Req Pipeline Studio 优化执行方案（DSH 执行手册）

| 项 | 内容 |
| --- | --- |
| 目标仓库 | `D:\unworkspace\req-pipeline-studio`（基线 `main` @ `63d817a`） |
| 依据文档 | `docs/optimization-plan-final.md`（评审定稿 v2） |
| 执行代理 | DeepSeek Harness（`dsh`） |
| 原则 | **稳定性 > 简单性 > 性能**；零运行时第三方依赖；每任务独立可测 |

---

## 0. 给 DSH 的全局硬约束（所有任务必须遵守）

1. **零新增第三方依赖**：只能使用 Node.js 内置模块（`node:fs`、`node:path`、`node:http`、`node:child_process`、`node:crypto`、`node:test`、`node:assert` 等）。
2. **禁止破坏性 Git 操作**：禁止执行 `git commit`、`git push`、`git reset --hard`、`git clean -fd`。
3. **严格遵守文件边界**：每个任务只允许修改该任务 `allowed_globs` 声明的文件（以及对应的测试文件），禁止顺手重构无关代码。
4. **保持向后兼容**：既有 76 个测试（`node --test tests/*.test.mjs`）必须持续全绿；现有 `.panel-config.json`、`req-config.json` 与无 frontmatter 的存量 `tasks/Txx.md` 必须兼容。
5. **Windows 优先兼容**：所有子进程调用维持 `shell: false`，路径处理使用 `node:path`，临时写盘统一使用 `src/infra/fs-safe.mjs` 的原子写工具。
6. **每任务必做自测与汇报**：每完成一个任务，必须运行该任务指定的 `verify` 命令及全量回归，输出“改动文件清单 + 关键设计 + 自测命令与结果”。

---

## 1. 任务依赖与波次总览（DAG）

```text
Batch 1 (P0 稳定性与客观验收):
  Wave 1: T01 (稳定性止血) || T02 (任务契约 Schema)
  Wave 2: T03 (Verify Runner 客观验收, 依赖 T02) || T04 (自愈快照与回滚, 依赖 T01)

Batch 2 (P1 契约强制、事件溯源与 CLI):
  Wave 3: T05 (Coding 动态路由与校验, 依赖 T01) || T06 (边界事后门禁, 依赖 T02) || T07 (事件溯源与 SSE 重连, 依赖 T01)
  Wave 4: T08 (reqp CLI 与外部产物回填, 依赖 T03, T07)
```

> 建议串行或按波次交给 `dsh` 执行；Batch 1 全部通过全量回归后，再启动 Batch 2。

---

## 2. Batch 1 任务详细规格（P0）

### T01：Provider 与编排稳定性止血

```yaml
id: T01
title: Provider 与编排稳定性止血（dsh settle / 劫持防护 / 截断修复 / 并发终止 / 原子配置）
depends_on: []
allowed_globs:
  - src/providers/dsh.mjs
  - src/providers/custom.mjs
  - src/providers/claude.mjs
  - src/providers/generic-cli.mjs
  - src/orchestrator/state.mjs
  - src/config/store.mjs
  - tests/providers.test.mjs
  - tests/server.test.mjs
verify:
  - name: providers-unit
    argv: ["node", "--test", "tests/providers.test.mjs"]
    expect: exit0
    timeout_seconds: 120
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P0-01, AC-P0-02, AC-P0-03]
```

**改动要点**
1. `src/providers/dsh.mjs`（`runDshProcess`，约 485–640 行）：
   - 抽取统一的 `finish(code, extraErr)` 函数，确保幂等（`if (finished) return; finished = true; settled = true;`）。
   - `child.on('error', (err) => { ...; finish(1, err); })` 必须立即 settle，清理 `idleTimer`/`hardTimer`/`tailTimer`。
   - `onTimeout` 在调用 `killProcessTree(child.pid)` 后增加 1500ms 兜底定时器（参考 `agy.mjs:635-638`），防止子进程拒绝关闭导致 Promise 挂死。
   - 给 `stdoutBuf` 与 `stderrBuf` 增加 256KB 上限（超限保留尾部 256KB），避免长输出 OOM。
2. `src/providers/custom.mjs`（`registerCustomProviders`，约 137–146 行）：
   - 改为调用 `registry.registerCustom(spec)`，禁止配置文件覆盖内置 Provider（`agy`/`dsh`/`claude`/`codex`）。
   - 启动批量加载时对单条非法配置捕获异常并 `console.warn`，跳过非法项而不阻塞其他合法配置。
3. `src/providers/claude.mjs` 与 `src/providers/generic-cli.mjs`：
   - `parseClaudeStreamLine` 在 `assistant` 与 `result` 事件中保留 `fullText`（未截断完整文本），`text` 仍用于 UI 展示（`assistant` 可保留 500 字预览）。
   - `generic-cli.mjs` 的 `handleLine` 中：仅当 `parsed.fullText` 存在或 `parsed.kind === 'assistant' || parsed.kind === 'result'` 时累加到 `finalText`（优先取 `parsed.fullText ?? parsed.text`），避免 `init`/`tool_use` 污染 `finalText`；同时给 `stdoutBuf` / `stderr` 增加 256KB 尾部截断上限。
4. `src/orchestrator/state.mjs`（`finalizePipeline`，约 121–133 行）：
   - 在终止 `run.activeChild` 之外，遍历 `run.activeChildren`（`Map`），对所有在跑的 `handle` 调用 `kill()`、对所有 `job` 置 `killRequested = true` 并 `killProcessTree(pid)`，最后清空 `run.activeChildren`。
5. `src/config/store.mjs`（`saveConfig`，约 26–28 行）：
   - 引入 `writeJsonAtomic`（来自 `../infra/fs-safe.mjs`）替换直接 `fs.writeFile`。

**必补测试**
- `tests/providers.test.mjs`：
  1. mock/触发 `dsh` spawn `ENOENT`（不可用可执行文件）时 `runDshProcess` 在 3s 内 resolve 且 `exitCode !== 0`。
  2. `registerCustomProviders` 传入 `{ id: 'dsh', command: 'echo' }` 时不覆盖内置 `dsh`。
  3. `parseClaudeStreamLine` 超 500 字符的 assistant 文本在 `fullText` 中保持完整，且 `init`/`tool_use` 不污染 `finalText`。

---

### T02：任务契约 Schema 升级与强校验

```yaml
id: T02
title: 任务契约 YAML Frontmatter 扩展（depends_on / allowed_globs / verify / ac）与校验
depends_on: []
allowed_globs:
  - src/orchestrator/dag.mjs
  - src/orchestrator/prompts.mjs
  - src/workspace/requirements.mjs
  - src/routes/pipeline.mjs
  - tests/dag.test.mjs
  - tests/server.test.mjs
verify:
  - name: dag-unit
    argv: ["node", "--test", "tests/dag.test.mjs"]
    expect: exit0
    timeout_seconds: 60
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P0-04, AC-P0-05]
```

**改动要点**
1. `src/orchestrator/dag.mjs`（`parseTaskSpecMetadata`）：
   - 保持零依赖轻量 YAML frontmatter 解析器，扩展支持以下字段（兼容 snake_case 与 camelCase 别名，主推 snake_case）：
     - `id`（字符串，可选，默认文件名）
     - `title`（字符串，可选）
     - `depends_on` / `dependsOn`（数组或单值）
     - `allowed_globs` / `allowedGlobs`（字符串数组，支持内联 `[a, b]` 与多行 `- a`）
     - `ac`（字符串数组，如 `[AC-01, AC-02]`）
     - `verify`（对象数组：每项含 `name`、`argv` 字符串数组、`expect` 默认 `exit0`、`timeout_seconds` 默认 300、`optional` 默认 `false`）
   - **未知依赖报错**：当传入 `validTaskIds` 且 `depends_on` 中包含不在 `validTaskIds` 内的 ID 时，不再静默过滤，直接抛出 `createHttpError(400, ...)`（指明任务 ID 与未知依赖名）。
   - **范围解析降级兼容**：若 frontmatter 声明了 `allowed_globs`，以 frontmatter 为准且 `legacyContract = false`；否则降级解析正文「允许修改的文件」章节并标记 `legacyContract = true`。
   - **verify 项校验**：`argv` 必须是非空字符串数组且元素不含 NUL/换行；`expect` 仅支持 `exit0`；`timeout_seconds` 须为 `5..1800` 整数；不合法时抛出 400。
2. `src/orchestrator/prompts.mjs`（`buildPlanningPrompt` & `buildPlanningRetryPrompt`）：
   - 更新提示词，明确要求规划生成的 `tasks/Txx.md` 顶部包含标准 YAML frontmatter（`depends_on`、`allowed_globs`、`verify`、`ac`）。
3. `src/routes/pipeline.mjs`（`POST /api/pipeline/start`）：
   - 对已有任务书的模式（`tasks_only`、`verify_only`、`resume` 且任务书已存在），启动前调用 `loadTaskDagPlan` 预校验契约与环路，不合法直接返回 400（不启动后台 run）。

**必补测试**
- `tests/dag.test.mjs`：
  1. 解析包含 `depends_on`、`allowed_globs`、`verify`、`ac` 的完整 frontmatter。
  2. 未知 `depends_on`（如 `T99`）必须抛出 400 错误。
  3. 非法 `verify`（空 `argv`、非法 `expect`）必须抛出 400 错误。
  4. 无 frontmatter 的旧任务书仍可通过正文正则解析并标记 `legacyContract: true`。

---

### T03：客观验收执行器（Verify Runner）与短路返工

```yaml
id: T03
title: 客观验收执行器 Verify Runner、证据落盘与流水线短路返工
depends_on: [T02]
allowed_globs:
  - src/orchestrator/verify-runner.mjs
  - src/orchestrator/pipeline.mjs
  - src/orchestrator/prompts.mjs
  - src/workspace/requirements.mjs
  - src/routes/reqs.mjs
  - public/app.js
  - public/styles.css
  - tests/server.test.mjs
verify:
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P0-06, AC-P0-07]
```

**改动要点**
1. 新增 `src/orchestrator/verify-runner.mjs`：
   - 导出 `runVerificationCommands({ workDir, reqRoot, taskSpecs, extraCommands = [], onEvent = null, isCancelled = null })`。
   - 顺序执行所有声明的 `verify` 命令：使用 `runProcess(argv[0], argv.slice(1), { cwd: workDir, timeoutMs: timeout_seconds * 1000 })`（`shell: false`）。
   - 记录每条命令的 `{ taskId, name, argv, optional, exitCode, timedOut, durationMs, passed, stdoutTail, stderrTail }`（尾部最多 80 行 / 16KB）。
   - 汇总状态：`commandsStatus` 为 `SKIPPED`（无命令）/ `PASSED`（所有非 optional 命令均通过）/ `FAILED`（任一非 optional 命令失败）。
   - 原子写入 `.workflow/reqs/<REQ>/runs/verify-evidence.json`（含 `generatedAt`、`commandsStatus`、`failedTaskIds`、`results`）。
   - 导出 `formatVerifyFailureFeedback(evidence)`，生成给返工阶段使用的精简失败摘要（失败任务、命令、退出码、stderr/stdout 尾部）。
2. `src/orchestrator/pipeline.mjs`（`executeVerification` 与 `runPipeline`）：
   - 进入 `VERIFYING` 后，先加载任务书并执行 `runVerificationCommands`。
   - 推送事件 `kind: 'verify_commands_done'`（携带 `commandsStatus` 与通过/失败数）。
   - **短路逻辑**：若 `evidence.commandsStatus === 'FAILED'`，直接返回 `{ verdict: 'FAILED', source: 'verify_commands', failedTaskIds: evidence.failedTaskIds, feedback: formatVerifyFailureFeedback(evidence) }`，**跳过 `agy` 独立验收**，直接进入返工循环（或用尽轮次后终态 `FAILED`），且返工目标优先取 `evidence.failedTaskIds`。
   - 若 `commandsStatus` 为 `PASSED` 或 `SKIPPED`，再调用 `agy` 执行独立验收。
3. `src/orchestrator/prompts.mjs`（`buildVerificationPrompt` / `buildVerificationRetryPrompt`）：
   - 在验收提示词中补充：“若 `.workflow/reqs/<REQ>/runs/verify-evidence.json` 存在，请先读取客观命令验收结果并在 `04-verify.md` 中引用”。
4. `src/workspace/requirements.mjs` & `src/routes/reqs.mjs` & `public/app.js`：
   - 需求详情返回 `verifyEvidence`（读取 `runs/verify-evidence.json`，不存在则为 `null`）。
   - 前端在验收/任务区域新增“客观验收证据”展示块（命令名、退出码、耗时、可折叠日志）。

**必补测试**
- `tests/server.test.mjs`：
  1. 构造带必败 `verify` 命令（如 `node -e "process.exit(2)"`）的任务书，启动 `verify_only` 或 `full` 流水线：必须落盘 `runs/verify-evidence.json`（`commandsStatus: 'FAILED'`），流水线直接判 `FAILED` 且**不调用 agy**。
  2. 构造带必过 `verify` 命令（`node -e "process.exit(0)"`）的任务书：`verify-evidence.json` 为 `PASSED` 后再进入 `agy` 独立验收。

---

### T04：自愈确定性快照、一键回滚与认领闸门

```yaml
id: T04
title: 自愈执行前确定性快照、一键回滚 API/UI 与检查点认领闸门
depends_on: [T01]
allowed_globs:
  - src/self-heal/snapshot.mjs
  - src/self-heal/repair.mjs
  - src/self-heal/checkpoint.mjs
  - src/config/constants.mjs
  - src/config/req-config.mjs
  - src/routes/reqs.mjs
  - src/routes/pipeline.mjs
  - public/app.js
  - tests/server.test.mjs
verify:
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P0-08, AC-P0-09]
```

**改动要点**
1. 新增 `src/self-heal/snapshot.mjs`：
   - `captureWorkspaceSnapshot({ workDir, runsDir, snapshotId })`：
     - 记录快照前工作区变更文件清单（`git status --porcelain`；非 git 目录则记录空基线并标记 `isGitRepo: false`）。
     - 将快照前已修改的普通文件原样备份到 `runs/snapshots/<snapshotId>/files/`，并记录 `manifest.json`（含 `createdAt`、`preExistingDirty`、`preExistingUntracked`、`backedUpFiles`）。
     - 若文件数 > 200 或单文件 > 2MB，跳过大文件备份并在 manifest 标注 `truncated: true`，不阻塞自愈。
   - `rollbackWorkspaceSnapshot({ workDir, runsDir, snapshotId })`：
     - 对比当前 `git status --porcelain` 与 manifest：
       - 修复期间新创建的 untracked 文件（不在 `preExistingUntracked` 中，且不在 `.workflow/reqs/` 内）→ 删除。
       - 修复前已脏且已备份的文件 → 从 `files/` 恢复。
       - 修复前干净但被修复改脏的 tracked 文件 → `git checkout -- <file>` 还原。
     - 严禁调用 `git reset --hard`。
2. `src/self-heal/repair.mjs`：
   - 在 `executeSelfHealRepair` 启动修复进程前调用 `captureWorkspaceSnapshot`（`snapshotId = repairTaskId`），返回对象附加 `snapshotId`，并在事件流输出 `self_heal_snapshot_captured`。
3. `src/routes/reqs.mjs` & `public/app.js`：
   - 新增 `GET /api/reqs/self-heal-snapshots?workDir=...&reqDir=...` 列出可用快照。
   - 新增 `POST /api/reqs/self-heal-rollback`（`{ workDir, reqDir, snapshotId }`）执行回滚并返回恢复文件清单。
   - 前端在自愈/运行区显示最近快照与“回滚到修复前”按钮（带确认弹窗）。
4. `src/self-heal/checkpoint.mjs` & `src/config/req-config.mjs`：
   - `req-config.json` 新增可选字段 `selfHealResumeMode: 'auto' | 'confirm'`（默认 `'auto'`）。
   - 为 `'confirm'` 时，服务启动扫描到检查点时不自动派发，而是标记为 `pending_confirm` 暴露在状态接口中，新增 `POST /api/pipeline/claim-resume` 人工确认后才续跑。

**必补测试**
- `tests/server.test.mjs`：
  1. 对临时 git 仓库创建快照 → 修改 tracked 文件 + 新建 untracked 文件 → 调用 `rollbackWorkspaceSnapshot` 后，tracked 文件恢复原状、新建 untracked 文件被移除、原有脏改动被保留。
  2. `selfHealResumeMode: 'confirm'` 时启动不自动续跑，调用 `POST /api/pipeline/claim-resume` 后恢复。

---

## 3. Batch 2 任务详细规格（P1）

### T05：Coding 动态路由、PREFLIGHT 按需探活与 `capabilities` 校验

```yaml
id: T05
title: Coding 阶段多 Provider 务实路由、PREFLIGHT 按需探活与 capabilities 校验
depends_on: [T01]
allowed_globs:
  - src/orchestrator/pipeline.mjs
  - src/routes/pipeline.mjs
  - src/providers/contract.mjs
  - src/providers/registry.mjs
  - src/providers/generic-cli.mjs
  - tests/providers.test.mjs
  - tests/server.test.mjs
verify:
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P1-01, AC-P1-02]
```

**改动要点**
1. `src/providers/contract.mjs` & `src/providers/generic-cli.mjs`：
   - 在 `BaseAgentProvider.validateOptions(options)` 中增加 `capabilities` 约束校验：若 `!this.capabilities.supportsEffort` 且 `options.effort` 非空，抛出 `createHttpError(400, ...)`；若 `!this.capabilities.supportsPermissions` 且 `options.mode` 非空，抛出 400。
2. `src/orchestrator/pipeline.mjs`（`executeSinglePipelineTask`）：
   - 先调用 `defaultProviderRegistry.resolveForStage('coding', taskConfig)`。
   - 若 `providerId === 'dsh'`：保持现有 `startDshJob` 逻辑完全不变。
   - 若 `providerId !== 'dsh'`：构建任务执行 prompt（指向任务书路径、返工反馈及报告输出路径），调用 `provider.spawn(...)`，将 `handle` 登记到 `run.activeChild` 与 `run.activeChildren`，等待 `handle.promise`；若 `result.ok` 则确保 `runs/<taskId>-report.md` 有内容（若外部 agent 未自行写入，则将 `result.finalText` 原子写入）并更新 `sessions.json`。
3. `src/routes/pipeline.mjs`（`POST /api/pipeline/start` PREFLIGHT）：
   - 根据 `mode` 与 `reqConfig.stages` 计算本次实际会用到的 stage 集合（如 `tasks_only` 只用 `coding`、`verify_only` 只用 `verify`、`plan_only` 只用 `planning`）。
   - 对实际命中的唯一 `providerId` 集合做探活检查，不再无条件强校验 `agy` 与 `dsh`。

**必补测试**
- `tests/providers.test.mjs`：向 `ClaudeCodeProvider`（`supportsEffort: false`）传 `{ effort: 'high' }` 返回 400。
- `tests/server.test.mjs`：将 `reqConfig.stages.coding.provider` 设为自定义 mock CLI provider，在未配置 `dsh` 时仍可通过 `tasks_only` 模式的 PREFLIGHT 并成功执行任务、产出报告。

---

### T06：任务边界（`allowed_globs`）事后增量门禁

```yaml
id: T06
title: 任务允许修改范围（allowed_globs）事后增量校验与告警/阻断门禁
depends_on: [T02]
allowed_globs:
  - src/orchestrator/scope-guard.mjs
  - src/orchestrator/pipeline.mjs
  - src/config/constants.mjs
  - src/config/req-config.mjs
  - tests/dag.test.mjs
  - tests/server.test.mjs
verify:
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P1-03]
```

**改动要点**
1. 新增 `src/orchestrator/scope-guard.mjs`：
   - 实现零依赖 glob 匹配函数 `matchGlob(filePath, pattern)`（支持 `*`、`**`、`?` 及目录前缀，统一 `/` 分隔符）。
   - `captureChangedFiles(workDir)`：通过 `git status --porcelain` 获取当前脏文件与 untracked 文件集合（含内容指纹或 mtime，以识别任务期间对已有脏文件的二次修改）。
   - `evaluateTaskScope({ workDir, reqDir, allowedGlobs, beforeSnapshot, ignoreGlobs = [] })`：计算本次任务改动的文件集合，自动豁免 `.workflow/reqs/<reqDir>/**` 与 `ignoreGlobs`（默认可配），返回 `{ checked, violations, touchedFiles }`。
2. `src/config/req-config.mjs` & `src/config/constants.mjs`：
   - `req-config.json` 新增可选字段 `scopeEnforcement: 'warn' | 'strict'`（默认 `'warn'`）与 `scopeIgnoreGlobs: string[]`。
3. `src/orchestrator/pipeline.mjs`（`executeSinglePipelineTask`）：
   - 当任务声明了 `allowedGlobs` 且工作区是 git 仓库时：任务前拍基线，任务通过后执行 `evaluateTaskScope`。
   - 若 `violations.length > 0`：写入 `run.taskStates[taskId].scopeViolations` 并推送 `kind: 'scope_violation'` 事件；若 `scopeEnforcement === 'strict'`，将任务置为 `failed` 并抛出异常中止/进入返工。

**必补测试**
- `tests/dag.test.mjs`：`matchGlob` 覆盖单星、双星、精确路径、Windows 反斜杠归一化。
- `tests/server.test.mjs`：`strict` 模式下修改越界文件导致任务 `failed`；`warn` 模式下记录 `scopeViolations` 但允许通过；修改 `.workflow/reqs/<REQ>/runs/...` 自动豁免。

---

### T07：事件溯源（`events.jsonl`）、SSE 游标续传与日志轮转

```yaml
id: T07
title: 流水线事件落盘、SSE since 游标续传、前端退避重连与 jsonl 轮转清理
depends_on: [T01]
allowed_globs:
  - src/orchestrator/state.mjs
  - src/orchestrator/pipeline.mjs
  - src/routes/pipeline.mjs
  - src/self-heal/job-runner.mjs
  - public/app.js
  - tests/server.test.mjs
verify:
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P1-04, AC-P1-05]
```

**改动要点**
1. `src/orchestrator/state.mjs`：
   - `run` 增加 `nextSeq`（从 1 递增）与 `eventWriteChain`（异步串行追加链）。
   - `pushPipelineEvent` 为每条事件附加 `seq`，单条 `text` 超过 4096 字符时截断；异步追加写入 `.workflow/reqs/<REQ>/runs/<runId>-events.jsonl`（文件超过 20MB 时停止追加并写一次截断标记）。
   - `buildPipelineSnapshot` 新增 `lastSeq` 字段。
   - 新增 `readPipelineEventsSince(reqRoot, runId, sinceSeq)`（优先内存，不足时从 `events.jsonl` 读取）。
   - 新增 `pruneRunsJsonl(runsDir, { keep = 20 })`：按修改时间保留最近 20 个 `.jsonl` 文件，删除更旧日志。
2. `src/routes/pipeline.mjs`（`GET /api/pipeline/stream`）：
   - 解析 query 参数 `since`（非负整数，默认 0）与 `Last-Event-ID` header。
   - SSE 消息附带 `id: <seq>\ndata: <json>\n\n`；连接建立时只回放 `seq > since` 的事件，再挂接实时流。
3. `public/app.js`（约 1040–1093 行）：
   - 记录当前流水线最后收到的 `lastSeq`。
   - `EventSource.onerror` 不再直接放弃，改为关闭旧连接后按指数退避（1s → 2s → 4s → 8s → 15s，最多重连 10 次）携带 `?since=${lastSeq}` 重连；收到终态事件或用户主动切需求时停止重连。
   - 去重集合改为定长滑动窗口（如最近 2000 个 key），不再整体清空导致重复渲染。

**必补测试**
- `tests/server.test.mjs`：
  1. 流水线运行后 `runs/<runId>-events.jsonl` 存在且每行含单调递增 `seq`。
  2. 请求 `GET /api/pipeline/stream?runId=...&since=3` 仅返回 `seq > 3` 的事件且无重复。
  3. `pruneRunsJsonl` 在存在 25 个 `.jsonl` 文件时仅保留最新的 20 个。

---

### T08：Agent 友好极薄 CLI（`bin/reqp.mjs`）与外部产物回填

```yaml
id: T08
title: 零依赖 reqp CLI（单行 JSON 收据）与外部产物回填接口（打通 Gemini 桌面端）
depends_on: [T03, T07]
allowed_globs:
  - bin/reqp.mjs
  - src/routes/reqs.mjs
  - src/routes/index.mjs
  - README.md
  - tests/server.test.mjs
verify:
  - name: full-regression
    argv: ["node", "--test", "tests/dag.test.mjs", "tests/providers.test.mjs", "tests/server.test.mjs"]
    expect: exit0
    timeout_seconds: 240
ac: [AC-P1-06, AC-P1-07]
```

**改动要点**
1. `src/routes/reqs.mjs`：
   - 新增 `POST /api/reqs/task-attach`：参数 `{ workDir, reqDir, taskId, target = 'report', content, markPassed = true }`。
     - `target === 'report'` 时写入 `.workflow/reqs/<REQ>/runs/<taskId>-report.md`（路径严格经 `resolveInside` 与 `isSafeTaskId` 校验），并可选更新 `runs/sessions.json` 中对应 `taskId` 的 `{ ok: true, report_source: 'attached', updated_at }`。
     - `target` 也支持交接文档白名单（`01-research.md`、`02-prd.md`、`03-plan.md`、`04-verify.md`）。
   - 新增 `POST /api/reqs/verify-run`：手动触发对指定需求执行 T03 的 `runVerificationCommands`，返回客观证据 JSON。
2. 新增 `bin/reqp.mjs`（零依赖，调用本地 `http://127.0.0.1:${PIPELINE_PANEL_PORT || 3842}`，自动携带 `Origin: http://127.0.0.1:${port}` 与 `Host` 以通过本地写请求守卫）：
   - 支持子命令：
     - `reqp req list --work-dir <dir>`
     - `reqp req detail --work-dir <dir> --req <reqDir>`
     - `reqp req new --work-dir <dir> --name <slug> [--title <title>]`
     - `reqp pipeline start --work-dir <dir> --req <reqDir> [--mode full]`
     - `reqp pipeline status --work-dir <dir> --req <reqDir>`
     - `reqp pipeline stop --run <runId> --yes`
     - `reqp task attach --work-dir <dir> --req <reqDir> --task <Txx> --file <path> [--target report]`
     - `reqp verify run --work-dir <dir> --req <reqDir>`
     - `reqp events tail --run <runId> [--since <seq>]`
   - **收据输出约定**：
     - 成功：`stdout` 输出单行 JSON，`exit 0`。
     - 失败：`stderr` 输出 `error: <code>: <message>`，`exit 1`（参数错误 `exit 2`）。
3. `README.md`：补充 `reqp` CLI 常用命令示例及 Gemini 桌面端回填工作流说明。

**必补测试**
- `tests/server.test.mjs`：
  1. `POST /api/reqs/task-attach` 成功回填 `T01-report.md` 并更新 `sessions.json`；非法 `taskId` 或路径穿越返回 400。
  2. 通过 `runProcess('node', ['bin/reqp.mjs', 'req', 'list', ...])` 与 `task attach` 验证单行 JSON 收据与退出码（成功 0 / 失败非 0）。

---

## 4. 给 DSH 的分批下发指令模板

### 第一批下发（Batch 1：T01 → T02 → T03 → T04）

> 请严格按 `docs/dsh-execution-plan.md` 的 Batch 1（`T01`、`T02`、`T03`、`T04`）顺序实施。
> 1. 严格遵守第 0 节全局硬约束（零新增依赖、禁止 `git commit`/`push`/`reset --hard`、只改声明的 `allowed_globs`）。
> 2. 每完成一个任务立即执行对应 `verify` 命令与全量回归 `node --test tests/dag.test.mjs tests/providers.test.mjs tests/server.test.mjs`，确认全绿后再进入下一个任务。
> 3. 全部完成后输出每个任务的改动文件、新增测试用例及实测结果摘要。

### 第二批下发（Batch 2：T05 → T06 → T07 → T08，待 Batch 1 验收通过后执行）

> Batch 1 已验收通过，请按 `docs/dsh-execution-plan.md` 的 Batch 2（`T05`、`T06`、`T07`、`T08`）顺序实施。
> 1. 严格遵守第 0 节全局硬约束与各任务 `allowed_globs`。
> 2. 每任务完成后运行全量回归测试 `node --test tests/dag.test.mjs tests/providers.test.mjs tests/server.test.mjs`，并验证 `node bin/reqp.mjs` CLI 端到端收据输出。
> 3. 完成后输出最终验收报告与变更清单。
