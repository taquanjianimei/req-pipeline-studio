# Req Pipeline Studio 最终优化方案（评审定稿 v2）

| 项 | 内容 |
| --- | --- |
| 文档类型 | 架构评审定稿 / 最终优化方案 |
| 评审对象 | `docs/optimization-orca-paseo-review.md`（草案 v1） |
| 代码基线 | `D:\unworkspace\req-pipeline-studio` `main` @ `63d817a` |
| 核心原则 | **稳定性 > 简单性 > 性能**；保持零运行时第三方依赖 |
| 配套文档 | `docs/dsh-execution-plan.md`（面向 `dsh` 的逐任务可执行方案） |
| 状态 | **已评审定稿，可进入执行** |

---

## 1. 对草案 v1 的评审结论

草案 v1 的**大方向判断准确**：本项目定位是“需求级无人值守流水线（产物即状态）”，不应照抄 Orca / Paseo 的会话级 ADE UI 面积、插件市场、worktree-per-task 或嵌套多级编排；真正的短板集中在**验收缺乏客观证据、任务契约松散、Provider 确定性缺陷、以及对外缺少 agent 可调用接口**。

但对照 `63d817a` 源码逐行核查后，发现草案存在 **5 处事实/设计偏差**、**2 处遗漏的高危缺陷**，以及 **2 处需收敛的过度设计风险**。本定稿已全部修正。

### 1.1 事实核验与纠偏清单

| # | 草案 v1 说法 | 源码实测事实 | 定稿修正 |
| --- | --- | --- | --- |
| 1 | 流水线模式包含 `pr_only`（第 3.3 节） | `src/config/constants.mjs:65` 实际为 `['full', 'plan_only', 'tasks_only', 'verify_only', 'resume']`，无 `pr_only` | 修正为 `plan_only` |
| 2 | 状态文件路径为 `.workflow/reqs/<REQ>/.pipeline-state.json`（第 3.5 节） | `src/orchestrator/state.mjs:10-12` 实际为 `.workflow/reqs/<REQ>/runs/pipeline-state.json` | 统一按 `runs/pipeline-state.json` 设计 |
| 3 | `tasks/Txx.md` 依赖与范围全靠正文正则，提议引入 camelCase `dependsOn`（第 1 节、P0-2） | `src/orchestrator/dag.mjs:31-67` 与 `src/orchestrator/prompts.mjs:7` **已支持** YAML frontmatter `depends_on`（snake_case），仅 `allowedFiles` 走正文正则；且 `dag.mjs:108` 会**静默丢弃未知依赖 ID** | 保留并扩展 snake_case 契约（`depends_on`、`allowed_globs`、`verify`、`ac`），未知依赖改为启动即 400 报错 |
| 4 | P0-1 用单字符串 `cmd: npm test -- --runInBand` 配合 `runProcess(..., shell: false)`（第 6 节） | Windows 下 `npm` 实为 `npm.cmd`，且 `src/infra/process.mjs:27-30` 的 `buildSpawnSpec` 要求显式可执行名 + 参数数组，禁止参数含双引号/换行/NUL | `verify` 项改为结构化 `{ argv: ["npm", "test"], expect: "exit0", timeout_seconds: 300 }`，禁止自由 shell 字符串 |
| 5 | P1-6 用 `git stash create` 做修复前快照（第 6 节）；P1-4 第一步在执行器内拦截越界写入（第 6 节） | `git stash create` **不包含 untracked 新建文件**且非 git 目录失败；`dsh`/`claude`/`codex` 为外部黑盒 CLI，面板无法拦截其运行期 `write()` 系统调用 | 快照改用“基线清单 + diff 补丁 + 备份目录”；越界约束改为“执行前基线 + 结束后 `git status` 增量门禁” |

### 1.2 草案遗漏的 2 处真实缺陷（已纳入 Batch 1）

1. **并行流水线取消时漏杀兄弟任务（高危）**：`src/orchestrator/state.mjs:121-130` 的 `finalizePipeline` 仅终止 `run.activeChild`（单个），未遍历 `run.activeChildren`（Map）。当 `maxParallelTasks > 1` 且用户终止流水线时，同波次其余并行 `dsh` 任务会残留为孤儿进程。
2. **PREFLIGHT 硬编码强依赖 `agy` 和 `dsh`（阻塞多 Provider 路由）**：`src/routes/pipeline.mjs:121-130` 无视 `reqConfig.stages` 阶段路由配置，始终校验 `health.agy?.available` 与 `health.dshPath`。若不改为按实际路由到的 Provider 动态探活，切换 `claude`/`codex` 将在 PREFLIGHT 阶段直接失败。

### 1.3 过度设计收敛

- **P0-3 第 2 条（强行把 `startDshJob` 塞进 `DshProvider.spawn`）**：`startDshJob`（`src/self-heal/job-runner.mjs`，648 行）耦合了 jsonl tail、idle/hard 超时、auto-wrapup、resume retry 与自愈重启，重写为统一 `{pid, kill, promise}` 句柄风险极高且极易破坏 `tests/server.test.mjs` 的 62 个用例。**定稿收敛**：当 `coding` 路由为 `dsh` 时继续走成熟的 `startDshJob`；仅当路由到非 `dsh`（`claude`/`codex`/custom）时走 `provider.spawn` 通用执行器并回写标准报告与 `sessions.json`。
- **P1-7（MCP + CLI 同时落地）**：本项目零运行时依赖，先做零依赖极薄 CLI（`bin/reqp.mjs`）打通 Gemini 桌面端回填与脚本化调用；MCP 仅作为未来按需包装层，不提前引入协议维护负担。

---

## 2. 草案 10 个开放问题的最终裁决

为避免执行期反复拉扯，对草案第 10 节的全部开放问题给出明确结论：

| # | 问题 | 最终裁决 |
| --- | --- | --- |
| 1 | P0-1 机器上验收命令是否可靠？是否允许降级豁免？ | **允许显式声明 `optional: true` 的非阻断项，默认 `required` 失败即阻断**；不引入“静默跳过”通道，环境缺失必须暴露在证据文件与报告中。 |
| 2 | P0-1 与 P0-2 的先后顺序？ | **先定最小契约 Schema（T02），紧接做 Verify Runner（T03）**，两者同属 Batch 1，共享同一套解析与校验模块。 |
| 3 | P0-2 存量任务书迁移成本？ | **渐进兼容**：保留旧版正则解析作为降级路径（标注 `legacyContract: true`），新生成的任务书（更新 `prompts.mjs`）默认输出完整 frontmatter；仅对显式启用严格校验或已声明 frontmatter 的任务书执行 400 硬拒绝。 |
| 4 | coding 强制走 registry 是否过度设计？ | **采用混合务实方案**：`resolveForStage('coding')` 为 `dsh` 时保留 `startDshJob`，非 `dsh` 时走 `provider.spawn`，兼顾稳定性与多 Provider 切换。 |
| 5 | P1-4 越界写入是“失败”还是“回滚并告警”？ | **默认 `warn`（记录越界清单并在 UI 高亮），支持 `scopeEnforcement: 'strict'` 切为任务 `FAILED`**；内置放行 `.workflow/reqs/<REQ>/` 与可配置忽略 glob（如 `package-lock.json`），避免误杀。 |
| 6 | P1-5 事件日志体量控制？ | **单次运行独立文件** `runs/<runId>-events.jsonl`，单条事件文本截断上限 4KB，单文件超过 20MB 触发截断保护；同需求目录保留最近 20 个 `*.jsonl` 日志文件，超限自动清理最旧文件。 |
| 7 | P1-7 CLI 优先还是 MCP 优先？ | **CLI 优先（零依赖 `bin/reqp.mjs`）**，通过现有本地 HTTP API + 新增少量端点驱动，单行 JSON 收据输出；MCP 留待后续按需封装。 |
| 8 | `PASSED` 术语是否拆分？ | **拆分**：任务执行态使用 `task.status`（`pending/running/passed/failed/skipped/restarting`），客观命令校验结果使用 `verification.commandsStatus`（`PASSED/FAILED/SKIPPED`），最终人工/agy 独立验收使用 `verification.verdict`（`PASSED/FAILED/BLOCKED`）。 |
| 9 | 是否引入任务队列替代 409？ | **不引入**。保持“单工作区同时一条流水线”的简单确定性模型，避免并发写冲突与状态复杂度上升。 |
| 10 | 本仓是否长期服务单机单用户？ | **是**。维持 `127.0.0.1` + Host/Origin 本地守卫，不引入 token 鉴权与远端 daemon（P2-9 永久搁置，除非定位变更）。 |

---

## 3. 最终优化范围与技术方案

### Batch 1：稳定性止血 + 客观验收闭环（P0，目标 1–2 周）

#### B1-1 确定性缺陷与稳定性止血（对应任务 `T01`）
1. **`dsh` spawn 失败必 settle + kill 兜底**（`src/providers/dsh.mjs`）：`child.on('error')` 必须清理定时器、标记 `settled/finished` 并 `resolve({ exitCode: 1, ... })`；超/取消 kill 后增加 1500ms 兜底强制 settle，杜绝 job 永挂。
2. **阻止内置 Provider 被配置文件劫持**（`src/providers/custom.mjs`、`src/providers/registry.mjs`）：`registerCustomProviders` 改为调用 `registry.registerCustom(spec)`（并在启动加载时忽略非法项记录 warn 日志，不拖垮服务启动）。
3. **修复 `finalText` 截断与噪音污染**（`src/providers/claude.mjs`、`src/providers/generic-cli.mjs`）：事件对象区分 `text`（UI 展示预览，可截断）与 `fullText`（完整正文）；`generic-cli.mjs` 仅将 `kind === 'assistant'` 或 `kind === 'result'` 的完整正文累加到 `finalText`，不再把 `init`/`tool_use` 混入。
4. **流缓冲封顶**（`src/providers/dsh.mjs`、`src/providers/generic-cli.mjs`）：`stdoutBuf` / `stderrBuf` 统一限制上限（如 256KB，超限保留尾部），防止长输出 OOM。
5. **修复并发取消漏杀子任务**（`src/orchestrator/state.mjs`）：`finalizePipeline` 同步遍历 `run.activeChildren` 终止全部在跑子进程/handle，再清空 Map。
6. **配置写入原子化**（`src/config/store.mjs`）：`saveConfig` 改用 `writeJsonAtomic`。

#### B1-2 任务契约结构化与校验（对应任务 `T02`）
1. **统一 YAML Frontmatter Schema（兼容既有 `depends_on`）**：
   ```yaml
   ---
   id: T01
   title: 修复 dsh spawn 异常悬挂
   depends_on: [T00]
   allowed_globs:
     - src/providers/dsh.mjs
     - tests/providers.test.mjs
   verify:
     - name: provider-tests
       argv: ["node", "--test", "tests/providers.test.mjs"]
       expect: exit0
       timeout_seconds: 120
   ac: [AC-01, AC-02]
   ---
   ```
2. **严格依赖与格式校验**（`src/orchestrator/dag.mjs`）：
   - `depends_on` 中出现不存在的 Task ID → 抛出 400 错误（列出非法 ID），不再静默忽略。
   - `allowed_globs` 优先取 frontmatter，缺省时降级读取正文「允许修改的文件」章节并标记 `legacyContract: true`。
   - `verify` 项校验：`argv` 必须为非空字符串数组，`expect` 仅允许 `exit0`，`timeout_seconds` 限幅 `5..1800`。
   - 同步更新 `src/orchestrator/prompts.mjs` 的规划提示词，引导 `agy` 新建任务书直接生成标准 frontmatter。

#### B1-3 客观验收执行器（Verify Runner）与短路返工（对应任务 `T03`）
1. **新增 `src/orchestrator/verify-runner.mjs`**：
   - 收集所有参与任务的 `verify` 命令（外加 `req-config.json` 可选的需求级 `verifyCommands`）。
   - 复用 `src/infra/process.mjs` 的 `runProcess`（`shell: false` + `argv` 数组 + `cwd: workDir` + 超时控制），采集 `exitCode`、`timedOut`、`durationMs`、`stdoutTail`（最多 80 行 / 16KB）、`stderrTail`。
   - 落盘证据至 `.workflow/reqs/<REQ>/runs/verify-evidence.json`（含 `commandsStatus: 'PASSED' | 'FAILED' | 'SKIPPED'` 及逐条命令结果）。
2. **流水线编排顺序升级**（`src/orchestrator/pipeline.mjs`）：
   - 进入 `VERIFYING` 后，**先跑 Verify Runner**。
   - 若存在任意非 optional 命令失败 → **直接短路判定本轮验收 `FAILED`**，自动生成结构化失败摘要（含失败任务 ID、命令、退出码、尾部日志）并驱动返工循环，**省去无效的 `agy` 验收调用**。
   - 若客观命令全部通过（或未声明命令）→ 再启动 `agy` 独立验收，并将 `runs/verify-evidence.json` 路径注入 `buildVerificationPrompt`，要求 `04-verify.md` 引用客观证据。
3. **API 与前端展示**：需求详情接口返回最新 `verifyEvidence`，前端任务/验收区展示命令、退出码、耗时与折叠日志。

#### B1-4 自愈确定性快照、一键回滚与认领闸门（对应任务 `T04`）
1. **新增 `src/self-heal/snapshot.mjs`**：
   - 修复开始前采集工作区基线（记录 `git status --porcelain` 与受控文件快照，备份脏文件原始内容到 `runs/snapshots/<repairTaskId>/`，兼容 untracked 新文件与非 git 目录）。
   - 提供 `rollbackSelfHealSnapshot(workDir, reqDir, snapshotId)`：恢复修复前已存在的被改文件，并清理修复轮次新产生的未跟踪文件，不执行 `git reset --hard`。
2. **API 与 UI**：新增 `GET /api/reqs/self-heal-snapshots` 与 `POST /api/reqs/self-heal-rollback`，失败修复卡显示“一键回滚”。
3. **认领闸门**（`src/self-heal/checkpoint.mjs`、`src/config/req-config.mjs`）：支持 `selfHealResumeMode: 'auto' | 'confirm'`（默认 `auto` 保持无人值守；设为 `confirm` 时启动仅挂起待认领检查点，提供 `POST /api/pipeline/claim-resume` 人工放行）。

---

### Batch 2：契约强制、可恢复事件流与三端打通（P1，目标 2–3 周）

#### B2-1 Coding 动态路由 + PREFLIGHT 按需探活 + `capabilities` 校验（对应任务 `T05`）
1. `executeSinglePipelineTask` 调用 `defaultProviderRegistry.resolveForStage('coding', reqConfig)`：
   - `providerId === 'dsh'`：保持现有 `startDshJob` 路径不变。
   - 其他 provider（`claude`/`codex`/custom）：走 `provider.spawn`，结束后将 `finalText` 写入 `runs/<taskId>-report.md` 并更新 `sessions.json`。
2. `src/routes/pipeline.mjs` 的 PREFLIGHT 改为按实际路由到的 `planning`/`coding`/`verify` Provider 执行 `health()` 检查，不再写死 `agy` 与 `dsh`。
3. `BaseAgentProvider.validateOptions` 增加 `capabilities` 约束：不支持 `effort` 却显式传 `effort` 时返回 400。

#### B2-2 任务边界（`allowed_globs`）事后增量门禁（对应任务 `T06`）
1. 新增 `src/orchestrator/scope-guard.mjs`：
   - 任务启动前拍取工作区修改文件基线（`git status --porcelain`）。
   - 任务结束后计算本任务新增/修改的文件集合，排除 `.workflow/reqs/<REQ>/` 与可配置忽略 glob，逐一匹配该任务 `allowed_globs`。
   - 发现越界文件时记录 `scopeViolations` 写入事件流与 `taskStates[taskId]`；当 `scopeEnforcement === 'strict'` 时直接判定任务 `failed`，默认 `warn` 告警不阻断。

#### B2-3 事件溯源、SSE 游标续传与日志轮转（对应任务 `T07`）
1. `pushPipelineEvent` 分配单调递增 `seq`，内存仍保留最近 `PIPELINE_EVENT_LIMIT` 条，同时异步串行追加写入 `.workflow/reqs/<REQ>/runs/<runId>-events.jsonl`（单文件上限 20MB）。
2. `GET /api/pipeline/stream?runId=...&since=<seq>` 优先从内存或 `events.jsonl` 回放 `seq > since` 的增量事件；`GET /api/pipeline/status` 返回 `lastSeq`。
3. `public/app.js` 改造 SSE 订阅：记录最新 `seq`，`onerror` 时执行指数退避重连（1s → 2s → 4s → 最大 15s，携带 `since`），不再直接 `close()`；去重集合改用定长滑动窗口。
4. 新增 `runs/*.jsonl` 保留清理工具（每次启动新任务/流水线时按需求目录保留最近 20 个 `.jsonl` 文件）。

#### B2-4 极薄 Agent 友好 CLI 与外部产物回填（对应任务 `T08`）
1. 新增 `POST /api/reqs/task-attach`：支持将外部代理（如 Gemini 桌面端）产出的报告或文档直接回填到 `.workflow/reqs/<REQ>/runs/<taskId>-report.md` 或指定交接文档，并更新 `sessions.json` 状态。
2. 新增零依赖 CLI `bin/reqp.mjs`（并在 `package.json` 或说明文档注册调用方式 `node bin/reqp.mjs ...`），最小动词集：
   - `reqp req list|detail|new`
   - `reqp pipeline start|status|stop`
   - `reqp task attach|run`
   - `reqp verify run`
   - `reqp events tail --run <id> [--since <seq>]`
3. 收据约定：成功输出单行 JSON + `exit 0`；失败输出 `error: <code>: <message>` 到 `stderr` + 非零退出码。

---

## 4. 明确不做（非目标）

- **不做 Worktree-per-task**：默认串行（`maxParallelTasks=1`），先用 `T06` 边界门禁解决越界问题；仅在真实高频并行冲突出现后再立项。
- **不做 UI 重构、插件市场、移动端、远程 Daemon**：保持零依赖单机架构，不引入鉴权与多端同步复杂度。
- **不做多层嵌套 Agent 编排**：维持“阶段 × Provider”两级确定性状态机。
- **暂不做 ACP 通用适配（P2-8）与调度触发器（P2-10）**：待接入第 4 个外部 CLI 或有稳定定时需求流时再评估。

---

## 5. 最终路线图与出口门禁

| 批次 | 包含任务 | 预计周期 | 出口门禁（全部满足方可合入） |
| --- | --- | --- | --- |
| **Batch 1（P0）** | `T01` 稳定性止血 → `T02` 任务契约 → `T03` Verify Runner → `T04` 自愈快照与回滚 | 1–2 周 | ① 既有 76 个测试全绿；② `pwsh` 缺失时 `dsh` job 必在 5s 内落 `failed`；③ 未知 `depends_on` 启动即 400；④ `verify` 命令失败必短路判 `FAILED` 且落盘 `verify-evidence.json`；⑤ 自愈改坏文件可一键回滚 |
| **Batch 2（P1）** | `T05` Coding 动态路由 → `T06` 边界门禁 → `T07` 事件溯源与重连 → `T08` `reqp` CLI 与回填 | 2–3 周 | ① 切换 coding 到 `claude`/mock provider 可跑通且不依赖 `dsh`；② 越界写入在 `strict` 模式下阻断；③ SSE 断线重连事件无重无漏；④ `node bin/reqp.mjs task attach` 可回填外部产物并被后续验收消费 |
