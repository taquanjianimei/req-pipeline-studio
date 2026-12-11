# 优化方向评估：对标 Orca / Paseo

| 项 | 内容 |
| --- | --- |
| 文档类型 | 架构评估 / 优化方向建议（待评审，未落地任何代码） |
| 评估对象 | 本仓（Req Pipeline Studio）`main` @ `63d817a` |
| 评估方法 | 全量代码走查（符号级定位 + 定向读取），非运行期压测 |
| 对标对象 | [Orca](https://github.com/geohot/orca) 生态文档、[Paseo](https://paseo.sh/docs) 官方文档 |
| 作者 | DSH（lead agent）+ 3 个只读审计子代理 |
| 状态 | **草案 v1，等外部评审** |

## 0. 给评审者的说明

这份文档的目的是**被反驳**，不是被通过。请优先攻击以下四类问题：

1. **事实错误**：附录 A 的每条 `file:line` 是否支持正文结论？有没有"看起来对但其实不成立"的推断？
2. **优先级错配**：P0 是否真的比 P1 更该先做？有没有被我低估的、必须先解决的前置问题？
3. **过度设计**：P0/P1 里哪几条属于"为了理论健壮性扩大改动范围"？本项目明确优先级是 **稳定性 > 简单性 > 性能**。
4. **遗漏**：有没有比 P0 三项更高价值、但本文没提到的方向？

标注约定：✅ = 代码/文档已证实；⚠️ = 合理推断但未逐行验证；❓ = 需要运行期或外部信息确认。

---

## 1. 一页纸结论

**存在优化方向，但不在"功能数量"这条轴上。**

本项目在"需求级批处理 + 门禁 + 文件化状态机"上比 Orca / Paseo 更深——它们本质是**会话级 ADE**（人坐在编辑器里驱动多个 agent），本项目是**需求级流水线**（无人值守、产物即状态）。照抄它们的 UI 面积会稀释定位。

真正的差距收敛为三条"可信度"问题：

| # | 缺口 | 一句话 | 证据 |
| --- | --- | --- | --- |
| 1 | 验收没有客观证据 | 任务是否满足，靠 agy 在 `04-verify.md` 里写 `status: PASSED`；面板不执行任何校验命令 | ✅ `src/orchestrator/pipeline.mjs:97`、`:174` |
| 2 | 任务契约仍是自然语言 | `tasks/Txx.md` 靠中英双标题正则解析，scope / 依赖 / 验收标准全靠"文风稳定" | ✅ `src/orchestrator/dag.mjs:28`、`:139` |
| 3 | 对外没有 agent 可调用的接口 | "三端统一"目前是：agy 与 dsh 由流水线驱动，**Gemini 桌面端靠人工复制 `00-context.md` 再粘回来** | ✅ `README.md:44-52`、`src/routes/`（无 CLI/MCP） |

另有一个**缺陷级**问题应立即修：dsh provider 的 spawn 失败分支不 settle，`pwsh` 缺失或 EPERM 时 job 永久 `running`，连取消都无效（✅ `src/providers/dsh.mjs:618-621`，对比 agy 有 1.5s 兜底 `src/providers/agy.mjs:635-638`）。

**结论性建议**：先做 3 项 P0（约 1–2 周，均为低风险收敛性改动），再按路线图推进 P1；**不要**引入 worktree-per-task、插件体系、移动端、嵌套 agent 编排。

---

## 2. 方法与证据边界

### 2.1 做了什么

- `git ls-files` 取全量清单，按模块分组定向读取；未做全仓逐行通读。
- 三个只读子代理并行审计：provider 层（`src/providers/*`）、自愈与工作区层（`src/self-heal/*`、`src/workspace/*`、`public/app.js`）、编排与路由层（后者上下文耗尽未产出，由主线程亲自读完）。
- 外部资料：Orca 文档站（orchestration / worktrees / decision gates / CLI receipts）、Paseo 官方文档（providers / workspaces / orchestration / cli）。
- 未启动服务、未跑测试、未做压测。文中"性能"类判断均为结构性推断（⚠️）。

### 2.2 一处审计结论的自我推翻（记录在案）

审计曾报告"`/api/jobs/*` 缺少本地写请求守卫，存在 CSRF/本地攻击面"。**该结论不成立**：`src/routes/index.mjs:18-24` 在分发前对所有 `POST/PUT/DELETE` 统一调用 `assertLocalWriteRequest`，`src/routes/pipeline.mjs:42-47` 只是额外重复校验一次。守卫实现见 `src/infra/http.mjs:47-79`（Host 必须命中本地白名单、Origin 必须同机且端口匹配）。

保留此条是为了说明：本文其余结论虽经交叉核对，仍建议按第 0 节的方式逐条攻击。

### 2.3 明确未覆盖

- 运行期行为（并发下的真实冲突率、SSE 在弱网下的表现、`runs/*.jsonl` 的实际增长速度）。
- agy / dsh / Gemini 桌面端三家 CLI 的**当前版本**事件格式是否仍与解析器匹配。
- 打包/分发路径（本项目目前假设"本机安装 + 本机运行"）。

---

## 3. 系统现状（一手事实）

### 3.1 规模

| 模块组 | 文件数 | 行数 | 说明 |
| --- | --- | --- | --- |
| `src/orchestrator/` | 5 | 1123 | dag / pipeline / prompts / runtime / state |
| `src/providers/` | 8 | 2199 | contract / registry / agy / dsh / claude / codex / custom / generic-cli |
| `src/routes/` | 8 | 1437 | index / system / providers / workspaces / reqs / pipeline / jobs / static |
| `src/self-heal/` | 4 | 1489 | diagnose / repair / checkpoint / job-runner |
| `src/workspace/` | 2 | 789 | requirements / git |
| `src/config/` | 3 | 427 | constants / req-config / store |
| `src/infra/` | 3 | 312 | http / process / fs-safe |
| `server.mjs` | 1 | 245 | http 入口 + 静态资源 + 生命周期 |
| `public/app.js` | 1 | 3080 | 单文件前端（`innerHTML` 全量重绘 + 手写 SSE） |
| **合计** | — | **11101** | 零运行时依赖 |
| `tests/` | 3 | 5101（76 个 `test()`） | dag 5 / providers 9 / server 62 |

### 3.2 架构分层

```
浏览器 (public/app.js, 手写 SSE + 全量重绘)
   │  HTTP 127.0.0.1:3842（27 条路径 / 约 40 个方法分支）
server.mjs ── src/routes/index.mjs（统一 assertLocalWriteRequest → 分发）
   ├── routes/reqs.mjs        需求创建 / 文档读写 / PRD 门禁 / git diff / 任务配置
   ├── routes/pipeline.mjs    启动 / 状态 / SSE 流 / 终止
   ├── routes/jobs.mjs        单任务 dsh 派发 / 流 / 强杀
   ├── routes/providers.mjs   provider 列表 / custom 增删 / dsh 通道探活
   ├── routes/workspaces.mjs  工作区注册
   └── routes/system.mjs      health / models / 快捷方式 / 关停
   │
src/orchestrator/pipeline.mjs  6 阶段状态机 + 3 处门禁 + 返工循环
   ├── dag.mjs        任务书解析 / 依赖分层 / 声明范围冲突分波
   ├── state.mjs      内存状态 + .pipeline-state.json 原子写 + 事件广播
   └── runtime.mjs    activeJobs / activePipelines / 健康缓存（可注入，便于测试）
   │
src/providers/registry.mjs → agy（plan/verify）| dsh（coding）| claude | codex | custom
   │                         ↑ generic-cli 模板（PATH 扫描 + stream-json 逐行解析）
src/self-heal/  diagnose → repair → 自我重启 → checkpoint 续跑（连续 2 次熔断）
src/workspace/  requirements（PRD/任务书/报告解析）| git（分支、diff、checkpoint）
```

### 3.3 流水线语义（`src/orchestrator/pipeline.mjs`）

- 阶段：`init → plan → tasks → coding → verify → report`；`mode ∈ {full, tasks_only, resume, verify_only, pr_only}` ✅ `src/config/constants.mjs`
- 门禁 3 处：
  1. PRD 门禁（原生检查 `checkPrdGateNative`），**仅 `mode !== 'tasks_only'` 时执行** ✅ `src/routes/pipeline.mjs:104-120`
  2. 计划产物存在性 `checkPlanningArtifacts` ✅ `src/orchestrator/pipeline.mjs:86`
  3. 验收产物 `checkVerificationArtifact` —— 只读 `04-verify.md` 的 `status:` 字段 ✅ `:97`
- 返工：`maxReworkRounds` 默认 2、路由上限 3 ✅ `constants.mjs:68`、`routes/pipeline.mjs:94-102`；自愈修复另有 `MAX_CONSECUTIVE_REPAIRS = 2` 熔断 ✅ `constants.mjs:124`
- 并发：DAG 拓扑分层 + 声明范围冲突贪心分波，`maxParallelTasks` **默认 1、硬顶 4** ✅ `dag.mjs:139-153`、`constants.mjs:60,69`
- 互斥：同工作区同时只允许一条流水线 + 无 running job，否则 409 ✅ `routes/pipeline.mjs:131-138`
- 启动即返回：`createPipelineRun` → `sendJson(200)` → `void runPipeline(run)`（fire-and-forget，靠 SSE 与状态文件回读）✅ `routes/pipeline.mjs:140-181`

### 3.4 执行层（provider）

- `src/providers/contract.mjs:74-80` 定义了 4 方法契约（`health / listModels / validateOptions / spawn`），spawn 应返回 `{pid, kill, promise}`；`normalizeAgentEvent`（`:8-18`）、`normalizeAgentResult`（`:20-35`）定义统一事件/结果形状。
- **实际存在 4 种形态**：agy 独立实现（结果含 `conversationId/responseText/finishedReason`，未过 `normalizeAgentResult`）；claude/codex/custom 走 `generic-cli` 模板；dsh 完全异构（首参是自愈 job 对象、返回 `Promise` 而非 handle，读写 `job.killRequested/watchedLogFile/logFiles`）。✅
- 编排层**绕过契约**：planning/verify 走 `registry.resolveForStage` + `provider.spawn`，coding 直接 `startDshJob`；`DshProvider.spawn` 在生产路径无调用者。✅ `pipeline.mjs:37-38` vs `:259`、`dsh.mjs:680-682`
- `capabilities` 无服务端约束力，仅前端当徽章用（给不支持 effort 的 provider 传 effort 不会被拒）。✅
- 无 ACP / JSON-RPC / MCP：全仓 `jsonrpc|Content-Length|agent client protocol` 零命中；适配方式统一是"CLI 子进程 + stdout/JSONL 逐行解析"。✅
- 三家 Gemini 侧的接入现状：agy 走 `agy -p ... --output-format stream-json`；Gemini 桌面端**无程序化接入**，靠人工复制文档。✅ `README.md`

### 3.5 状态与事件

- 内存：`activePipelines: Map<runId, run>`，`run.events` 上限 800 条（`PIPELINE_EVENT_LIMIT`）✅ `constants.mjs:67`、`state.mjs:80-94`
- 持久化：`.workflow/reqs/<REQ>/.pipeline-state.json`，原子写 + 串行链（`run.persistChain`）✅ `state.mjs:67-78`
- 快照字段：`runId/status/phase/currentTaskId/reworkRound/tasks/taskStates/startedAt/finishedAt/error` —— **不含事件** ✅ `state.mjs:20-37`
- 重启恢复：读到 `running` 但内存无对应 run → 收敛为 `INTERRUPTED` 并回写 ✅ `state.mjs:58-63`
- SSE：先回放内存事件，再挂 client；15s 心跳；`run.clients.size === 0` 时清定时器 ✅ `routes/pipeline.mjs:223-288`
- **事件无 append-only 日志、无游标、前端 `onerror` 即 `close()`** ✅ `public/app.js:1040-1093`

### 3.6 自愈链路

`diagnose`（分类错误、判超时）→ `repair`（起修复 agent）→ `toggle.ps1 -Action restart`（自我重启，绕过无权限写仓）+ 重启后按 `checkpoint` 续跑 → 连续 2 次失败熔断。checkpoint 用 `rename` 抢锁防双开，TTL 10 分钟。✅ `src/self-heal/*`、`constants.mjs:124`

风险点：修复 agent 默认 `danger-full-access` + `approval never` ✅ `self-heal/job-runner.mjs:82-83`；修复前无快照；认领即自动续跑。✅

### 3.7 安全边界（已具备，不要改坏）

- 仅绑 `127.0.0.1`；写请求统一校验 Host/Origin/端口 ✅ `src/infra/http.mjs:47-79`
- 命令执行走白名单脚本 + 参数数组（`shell: false`）✅ `README.md`；路径限定在 `.workflow/reqs/<REQ>/` 内 ✅ `src/infra/fs-safe.mjs`
- 请求体 5MB 上限 ✅ `src/infra/http.mjs:18-31`

---

## 4. 对标对象摘要

### 4.1 Orca

定位：面向"多个 agent 并行干活"的运行期 + CLI + 文档站生态。关键机制：

| 机制 | 内容 | 对本项目的启示 |
| --- | --- | --- |
| Run / Task / Dispatch / Message 四元组 | Task 有 `pending → ready → dispatched → completed/failed/blocked` 六态；Dispatch 是"谁有权标记 worker_done"的裁决者；Message 带 `status/dispatch/worker_done/escalation/question/heartbeat` 类型 | 我们的任务态太粗（无"已派发/等待决策"），rework 语义与 dispatch 语义混在 `taskStates` 里 |
| Decision gate | 任务可以阻塞等一个显式决策，而不是靠轮询日志猜 | 我们没有任何人工/程序化闸门，只有"跑完看报告" |
| Worktree 一等公民 | `worker-start --worktree current\|new-child`，每个 worker 有独立 worktree 与 checkpoint | 我们只有需求级 worktree（可选），任务级共享同一目录 |
| CLI 收据 | `orca status --json` 等命令对 agent 友好：单行 JSON、失败非零退出 + `error: <code>: <message>` | 我们零 CLI，agent 无法自驱动 |
| 嵌套编排 | worker 里再起 worker，深度默认 4，靠 coordinator inbox 通信 | 我们两级（阶段 × provider）已够用，不建议加层 |

### 4.2 Paseo

定位：daemon + 多客户端（桌面/Web/手机/CLI）的通用 agent 编排器。关键机制：

| 机制 | 内容 | 对本项目的启示 |
| --- | --- | --- |
| provider = 契约 | 每个 provider 是一份"怎么起、怎么流、怎么回话、支持哪些 mode"的契约；分 native 与 **ACP 通用适配器**（Cursor / Gemini CLI / Kimi / Qwen 等 30+） | 我们的 agy 适配是 bespoke parser；ACP 正是"gemini 腿"的正解（P2-8） |
| Workspace 三档 isolation | 项目目录 / 新建 worktree / 复用已存在 worktree；**只删自己创建的 worktree** | 若要并行，这是唯一正确的隔离模型；语义细节值得抄 |
| MCP + CLI 双通道 | agent 可起 agent、按 ID 发 prompt、查进度、收集结果、跨 host 操作、按 profile 选设置 | 我们的 P1-7 目标形态 |
| schedules / heartbeats | 定时起新 agent；周期唤醒同一 agent 续跑 | 我们已有 checkpoint 续跑，缺"触发器" |
| 多客户端 + daemon | 一个 daemon 服务多端，事件同步 | 我们 server 与 UI 同进程、只监听本地、无 token；远程/多人场景才需要 |

---

## 5. 差距矩阵

| 维度 | 本项目 | Orca | Paseo | 差距性质 | 处理 |
| --- | --- | --- | --- | --- | --- |
| 工作单元 | 需求（PRD → 任务书 → 代码） | Run / Task / Dispatch | Project → Workspace → Session | 语义粒度不同，不是缺陷 | 不追平 |
| 任务状态机 | `pending/running/PASSED/FAILED/BLOCKED` | 六态 + dispatch 裁决 | 会话级 | 缺"已派发/等决策" | P1-5 顺带补 `dispatched` |
| 验收可信度 | LLM 自述 `PASSED` | Decision gate + worker 回报 | 交互式人在环 | **结构性缺陷** | **P0-1** |
| 任务契约 | 自然语言 + 正则 | 结构化 task spec | agent profiles | **结构性缺陷** | **P0-2** |
| 文件隔离 | 需求级 worktree（可选），任务级共享 | worker 级 worktree + checkpoint | 三档 isolation | 结构性差距，但并行默认关闭 | P1-4 分两步 |
| 越界修改 | 事后 diff 红标告警，不阻断 | worktree 边界即物理隔离 | 物理隔离 | 告警不等于约束 | P1-4 第一步 |
| 人工闸门 | 无 | Decision gate | 交互式 | 中等 | P1-6 |
| 可回滚 | 自愈无快照 | worktree checkpoint | worktree | 高风险路径裸奔 | P1-6 |
| 事件/审计 | 内存 800 条，SSE 断线不重连 | 会话恢复 | daemon 事件流 | 中等 | P1-5 |
| 对外接口 | 仅 HTTP + 前端 | CLI（agent 友好收据） | CLI + MCP + 远程 host | **"三端统一"的最大缺口** | **P1-7** |
| Provider 适配 | 4 种形状并存，解析靠启发式 | 内置多 agent，统一 `--json` | ACP 通用适配 | 最脆弱的一层 | P0-3（收口）+ P2-8（ACP） |
| 调度/触发器 | 无 | 定时自动化 + 平台触发器 | schedules + heartbeats | 廉价可补 | P2-10 |
| 成本治理 | 展示 token 数（⚠️），无预算/限额 | — | — | 数据有、闭环无 | P2-11 |
| 扩展性 | 无插件体系（`customProviders` 声明式模板 = 最小扩展点） | 插件市场 | skills / profiles | **不属于本项目问题** | 不做 |

---

## 6. 优化方向

> 排序依据：先修"每次交付都受影响"的，再修"偶发但昂贵"的，最后才是"能力扩展"。每条给出失败模式与验收口径，便于评审者只挑一段反驳。

### P0-1 验收从"LLM 自述"升级为"可执行证据"（最高 ROI）

**现象（✅ 代码证实）**
`verify` 阶段只是让 agy 读代码、自己跑测试、把结论写进 `04-verify.md`；面板只检查文件存在与 `status:` 字符串（`src/orchestrator/pipeline.mjs:97`、`:174`）。整个仓库没有任何"由面板执行校验命令并采集退出码"的路径。

**失败模式**
模型自查通过、测试实际红着 → 门禁放行 → 交付即事故。且返工循环（`maxReworkRounds`）作用于错误信号上，等于放大不可信。

**方案草案**

1. 任务书声明可执行验收（与 P0-2 的 schema 同源）：
   ```yaml
   verify:
     - cmd: npm test -- --runInBand
       expect: exit0
       timeoutSeconds: 600
     - cmd: pwsh ./scripts/check-scope.ps1
       expect: exit0
   ```
2. 面板在 verify 阶段自行 `spawn`（复用 `src/infra/process.mjs` 的 `runProcess`，`shell:false` + 参数数组），采集 `exitCode`、耗时、stdout/stderr 尾部 N 行，落到 `.workflow/reqs/<REQ>/runs/<taskId>-verify.json`。
3. 判定：任一 `expect` 不满足 → 该任务 `FAILED`，携带"失败命令 + 尾部日志"进入返工；全部满足才算 `PASSED`。
4. `04-verify.md` 的 `status: PASSED` 降级为"证据齐备的汇总声明"，不再单独作为门禁依据。
5. 前端任务卡增加一列"验收证据"（命令、退出码、耗时、日志展开）。

**为什么不选"再派一个 LLM 当 reviewer"**
Paseo 的独立 reviewer skill 解决的是"交互式会话里没人复核"的问题；本项目的问题是**没有客观信号**，再加一个 LLM 只会叠加同源不确定性。评审时若认为"命令不可用/环境缺失"是常态，请提出：是否需要 `expect: skip-with-reason`（记录豁免理由）——我倾向**不要**，先让失败暴露。

**工作量** M（1 个新模块 + verify 子态 + 前端一列）｜**风险** 低（不改数据模型主干）｜**验收口径** 构造一个 `verify` 必失败的任务，流水线必须产出 `FAILED` + 证据文件，且不进入 report 阶段。

---

### P0-2 任务契约结构化，门禁机器可判

**现象（✅ 代码证实）**
`parseTaskSpecMetadata`（`src/orchestrator/dag.mjs:28`）用正则匹配中英双标题提取 scope / 依赖；`scopesOverlap`（`:139`）在"任一任务未声明 scope"时直接判冲突，于是并行只对"全部声明了 scope 的任务"生效。产物解析（`src/workspace/requirements.mjs`，642 行）同样是文本约定驱动。

**失败模式**
任务书写作风格漂移 → 依赖解析错误 → 波次错乱或静默串行；错误发生在最不该出错的地方（排程）。

**方案草案**

1. `tasks/Txx.md` 顶部 YAML front-matter：
   ```yaml
   ---
   id: T01
   title: 新增订阅只读校验
   dependsOn: []
   allowedGlobs: ["src/dataset/access/**", "src/api/dataset/subscribe*"]
   verify: [...]        # 与 P0-1 共用
   ac: [AC-1, AC-3]     # 映射 02-prd.md 的验收编号
   ---
   ```
2. 解析失败（缺字段/未知 `dependsOn`/glob 非法）→ 启动即 400，附具体行号与缺失字段；**不再启发式兜底**。
3. 保留一个版本的旧格式降级路径（无 front-matter 时走现有正则），并在 UI 标注"待迁移"。
4. 三个门禁改为"schema 校验 + 产物存在性 + 证据齐全"，实现统一在 `src/workspace/requirements.mjs` 内，避免门禁逻辑散落。

**工作量** M（解析器重写 + 存量需求迁移 + 测试）｜**风险** 中（存量目录需迁移；用降级路径兜）｜**验收口径** 缺 `allowedGlobs` 的任务书必须在 `POST /api/pipeline/start` 被拒（而不是等分波时静默串行）。

---

### P0-3 Provider 契约收口 + 看门狗补齐

**现象（✅ 代码证实，四条）**

| # | 问题 | 证据 |
| --- | --- | --- |
| 1 | dsh spawn 错误分支只记 stderr、不 settle → job 永挂、取消无效 | `src/providers/dsh.mjs:618-621`（agy 有兜底：`agy.mjs:635-638`） |
| 2 | coding 阶段绕过 registry，`DshProvider.spawn` 是死代码 | `pipeline.mjs:259` vs `:37-38`、`dsh.mjs:680-682` |
| 3 | `capabilities` 无服务端约束力 | 全仓无人读取，仅 `public/app.js` 当徽章 |
| 4 | `finalText` 由截断预览拼接，下游拿到残缺正文 | `claude.mjs:45`（截 500 字符）→ `generic-cli.mjs:145` |

**方案草案**

1. 统一 `spawn → { pid, kill, promise }`；所有分支（spawn error / 超时 / 正常退出）必须在 kill 后 N 秒内 settle，`promise` 必须 resolve 一个 `normalizeAgentResult` 形状。
2. coding 走 `registry.resolveForStage('coding')`，`startDshJob` 降为 `DshProvider` 内部实现；编排层只认契约。
3. `capabilities` 参与校验：请求了 provider 不支持的 `model/effort/mode` 直接 400。
4. parser 输出 `text`（完整）+ `preview`（截断），`finalText` 只取完整正文；预览仅用于 UI 折叠。
5. 内置 provider 不可被 `customProviders` 覆盖：启动路径也走 `registerCustom` 的校验（现在 `.panel-config.json` 里写 `id: "dsh"` 即可劫持，✅ `custom.mjs:137-146` vs `registry.mjs:33-36`）。

**工作量** S–M｜**风险** 低｜**验收口径** ① `pwsh` 不可用时 job 30s 内落 `failed`；② 把 coding provider 换成 claude 后确实由 claude 执行；③ 传非法 effort 得 400。

---

### P1-4 并行的"隔离"：先技术强制，再考虑 worktree

**判断：worktree 不是第一优先。**
理由：并行默认关闭（`maxParallelTasks=1`，✅ `constants.mjs:60`），当前真实暴露面是"返工/自愈改到别的任务所属文件"。这个问题用"派发前把 `allowedGlobs` 编译成白名单并在执行器内阻断"就能覆盖 80%，成本远低于 worktree 编排。

**两步走**
- 第一步（S）：派发时把任务声明的 `allowedGlobs` 作为允许写集合传给执行器；越界写入 → 该任务 `FAILED`（可配置为 `warn` 过渡）。配合 P0-2，这条才成立。
- 第二步（L，仅当确实需要并行）：按波次创建 worktree + 合并队列；语义抄 Paseo——**只清理自己创建的 worktree**，且不删他人 worktree；失败波次不合并。

**工作量** 第一步 S / 第二步 L｜**风险** 第一步低、第二步高（git 状态复杂）｜**建议** 只做第一步，第二步等有真实并行需求再立项。

---

### P1-5 事件溯源 + 可恢复游标 + 审计

**现象（✅）** 事件只在内存 800 条、不落盘（`state.mjs:80-94`），快照不含事件（`:20-37`）；SSE 断线即 `close()`（`public/app.js:1040-1093`）；前端去重集合超阈值整体清空。

**方案** `.workflow/reqs/<REQ>/runs/<runId>/events.jsonl` append-only（含 `seq`）；`GET /api/pipeline/stream?since=<seq>` 支持续传；前端指数退避重连；`/api/pipeline/status` 返回 `lastSeq`。

**收益**：审计可查、多客户端可行、崩溃后精确恢复（不再只靠状态文件猜）、为 P1-7 铺路。
**工作量** M｜**风险** 低（新增旁路，不改现有 SSE 语义）｜**验收口径** 断开浏览器 30s 重连后，界面事件与 `events.jsonl` 前缀一致、无重复无丢失。

---

### P1-6 自愈可回滚 + 认领闸门

**现象（✅）** 修复 agent 默认 `danger-full-access` + `approval never`（`self-heal/job-runner.mjs:82-83`），唯一约束是提示词里的"禁止 commit/push"；修复前无快照；checkpoint 认领即自动续跑。

**方案** ① repair 前记录受影响文件快照（`git stash create` 或复制白名单文件），失败时 UI 提供"查看 diff / 一键回滚"；② checkpoint 认领支持"自动 / 需确认"两档，默认自动以保持无人值守；③ 重启后首次续跑在事件流里明确标注"自愈续跑 round N"。

**工作量** S–M｜**风险** 低｜**验收口径** 修复 agent 改坏文件后能一键回到修复前状态。

---

### P1-7 对外能力面：CLI / MCP，让三端真正"统一"

**现象（✅）** 三个执行体里，Gemini 桌面端完全靠人工复制 `00-context.md` 再粘回；agy / dsh 由面板硬编码调度。没有 agent 能自己调起来的接口。

**方案** 抽出 `reqp` CLI（对 agent 友好，收据式输出）+ 一个薄 MCP server，动词最小集：

| 动词 | 语义 | 对应现有端点 |
| --- | --- | --- |
| `reqp req new/list/detail` | 需求创建与查询 | `/api/reqs*` |
| `reqp pipeline start/status/stop` | 流水线 | `/api/pipeline/*` |
| `reqp task run/attach/feedback` | 单任务派发、**外部结果回填**（Gemini 桌面端产物）、返工反馈 | `/api/jobs/*` + 新增 |
| `reqp verify run` | 执行 P0-1 的验收命令 | 新增 |
| `reqp events tail --since` | 事件订阅 | P1-5 |

输出约定：成功 → 单行 JSON + `exit 0`；失败 → `exit 非零` + stderr `error: <code>: <message>`；破坏性操作需 `--yes`。

**工作量** M–L｜**风险** 中（API 需版本化，建议先 `experimental.` 前缀，稳定后再毕业）｜**验收口径** Gemini 桌面端产物可通过 `reqp task attach --file` 回填并被 verify 消费，全程不点浏览器。

---

### P2（按需，别现在做）

| # | 方向 | 说明 | 触发条件 |
| --- | --- | --- | --- |
| P2-8 | ACP 通用适配 | 用 ACP 客户端替换 agy 的 bespoke parser；Gemini CLI / Cursor 等直接接入 | 接第 4 个 CLI，或 agy 升版解析崩了 |
| P2-9 | daemon + 远程 + 多客户端 | 拆 daemon 与 UI，加 token 鉴权与 WS | 团队共享 / 手机看进度 |
| P2-10 | 调度与触发器 | cron 定时跑、PRD 变 READY 自动接力、git push 触发 | 有稳定需求流 |
| P2-11 | 成本与并发治理 | token 预算/限额、provider 并发信号量、忙时排队替代 409 | 多人共用一台机 |
| P2-12 | 去 Windows/PowerShell 绑定 | `req-init.ps1` / `run-dsh.ps1` / `toggle.ps1` Node 化 | 要上 Linux / CI |

---

## 7. 明确不做（非目标）及理由

| 不做 | 理由 |
| --- | --- |
| Worktree-per-task 作为第一优先 | 并行默认关闭；先修验收可信度，否则只是把不可信并行化 |
| 插件市场 / 主题 / 浏览器 / Design Mode / 语音 | Orca、Paseo 靠 UI 面积留人；本项目价值在无人值守批处理，加重 UI 是逆定位 |
| 移动端 / 多仓并行 IDE | 同上 |
| 嵌套 agent 编排（4 层 depth、coordinator inbox） | 现有"阶段 × provider"两级足够；再叠调度会破坏"文件即真相"的可恢复性 |
| 通用权限矩阵 UI | 本地单用户场景下收益低；先把"危险默认值 + 无快照"两个真风险修掉 |

---

## 8. 路线图

| 批次 | 内容 | 时长 | 出口条件 |
| --- | --- | --- | --- |
| 第 1 批 | P0-3 四条（其中 2 条属缺陷修复）→ P0-1 验收证据化 → P1-6 自愈快照 | 1–2 周 | ①`verify` 失败必 `FAILED`；②`pwsh` 缺失时 job 30s 内 `failed`；③自愈可回滚 |
| 第 2 批 | P0-2 契约 schema（含存量迁移）→ P1-5 事件溯源与游标 → P1-4 第一步（范围强制） | 2–3 周 | ①缺字段任务书启动即 400；②断线重连事件无重无漏；③越界写入被阻断 |
| 第 3 批 | P1-7 CLI/MCP；之后视需要评估 P2-8 ACP、P2-9 remote | 视资源 | Gemini 桌面端产物可程序化回填 |

依赖关系：P0-1 与 P0-2 共用 schema（先定 schema 再做 runner）；P1-4 第一步依赖 P0-2；P1-7 依赖 P1-5（事件订阅）。

---

## 9. 确定性缺陷清单（可独立于方向单独修）

| 严重度 | 现象 | 位置 | 置信度 |
| --- | --- | --- | --- |
| 高 | dsh spawn 失败不 settle，job 永挂且不可取消 | `src/providers/dsh.mjs:618-621` | ✅ |
| 高 | 修复 agent 全权执行、无快照、无回滚 | `src/self-heal/repair.mjs:99-201`、`src/self-heal/job-runner.mjs:82-83` | ✅ |
| 高 | 内置 provider 可被配置文件里的 custom 劫持 | `src/providers/custom.mjs:137-146` vs `src/providers/registry.mjs:33-36` | ✅ |
| 中 | `finalText` 取截断预览，报告/摘要可能残缺 | `src/providers/claude.mjs:45`、`src/providers/generic-cli.mjs:145` | ✅ |
| 中 | checkpoint 认领即自动续跑，无人工闸门 | `src/self-heal/checkpoint.mjs` | ✅ |
| 中 | `runs/*.jsonl` 无轮转，单调增长 | 全仓无 prune/rotate | ✅ |
| 中 | job SSE 出错即 close，不重连 | `public/app.js:1040-1093` | ✅ |
| 中 | 流缓冲无上限（stdout/stderr 无界累加） | `src/providers/dsh.mjs:496-497`、`generic-cli.mjs:163-169` | ✅ |
| 低 | `saveConfig` 直接 `writeFile`，非原子 | `src/config/store.mjs:26-28` | ✅ |
| 低 | provider 层测试缺口（agy 仅 parse/spawn mock；dsh spawn 错误分支、generic kill 无覆盖） | `tests/providers.test.mjs` | ⚠️ |
| 低 | health 假阳性：dsh 只看文件存在；通道只做 TCP 连通 | `src/providers/dsh.mjs:660-669`、`:222-223` | ✅ |

---

## 10. 开放问题（请评审者回答）

1. **P0-1 的前提**：本项目运行的机器上，任务级验收命令是否可靠可执行（依赖已装、耗时可控）？若不可靠，是否需要"证据降级"通道，降级的豁免要不要进报告？
2. **P0-1 与 P0-2 的耦合**：先做 schema（阻塞 runner）还是先做 runner（用启发式取命令）？我倾向先 schema，但会让第 1 批变长。
3. **P0-2 的迁移成本**：存量 `.workflow/reqs/*/tasks/*.md` 有多少需要手工补 front-matter？是否可以只对新需求强制？
4. **P0-3 第 2 条**是否值得做：coding 强制走 registry 会改变 `run-dsh.ps1` 的调用点，收益是"换 provider 生效"，代价是改动执行主路径。是否属于为假设场景增加复杂度？
5. **P1-4 第一步**的阻断语义：越界写入是"任务失败"还是"回滚该文件并告警"？前者简单但可能误杀（工具生成文件如 lockfile），后者复杂。
6. **P1-5 的事件体量**：单次流水线事件量级是多少（是否会出现 GB 级 jsonl）？若会，是否需要按阶段分文件 + 上限。
7. **P1-7 的接口优先级**：CLI 优先还是 MCP 优先？还是只做 HTTP 契约 + 一个极薄 CLI（不引入 MCP 依赖）？
8. **术语一致性**：`PASSED` 同时出现在"任务状态"和"验收文件 status"两处，是否该拆成 `task.status` 与 `verification.result` 两个字段？
9. **是否应该引入队列**：现在忙时直接 409。队列会让"三端统一"更像调度系统，但破坏"一个工作区一条流水线"的简单假设。
10. **文档定位确认**：本仓是否长期只服务单机单用户？若是，P2-9 可永久搁置，且安全模型无需 token 鉴权。

---

## 附录 A：证据索引

| 结论 | 位置 |
| --- | --- |
| 写请求统一守卫（推翻 CSRF 缺口结论） | `src/routes/index.mjs:18-31`；`src/infra/http.mjs:47-79` |
| 流水线启动校验与互斥 | `src/routes/pipeline.mjs:48-182`、`:131-138` |
| PRD 门禁仅非 `tasks_only` 生效 | `src/routes/pipeline.mjs:104-120` |
| 3 处门禁实现 | `src/orchestrator/pipeline.mjs:86-97`、`:129`、`:174` |
| coding 绕过 registry | `src/orchestrator/pipeline.mjs:259` vs `:37-38` |
| DAG 分层与冲突判定、并行上限 | `src/orchestrator/dag.mjs:28`、`:139`、`:152-153`；`src/config/constants.mjs:60,69` |
| 事件内存上限 / 快照字段 / INTERRUPTED 收敛 | `src/orchestrator/state.mjs:20-37`、`:58-63`、`:80-94`；`constants.mjs:67` |
| provider 契约与归一化 | `src/providers/contract.mjs:8-35`、`:74-80` |
| dsh spawn 无 settle / agy 有兜底 | `src/providers/dsh.mjs:618-621`、`src/providers/agy.mjs:635-638` |
| 预览截断污染正文 | `src/providers/claude.mjs:45`、`src/providers/generic-cli.mjs:145` |
| 内置 provider 覆盖绕过校验 | `src/providers/custom.mjs:137-146`、`src/providers/registry.mjs:24-36` |
| 自愈默认全权 + 熔断阈值 | `src/self-heal/job-runner.mjs:82-83`、`constants.mjs:124` |
| 前端 SSE 断线即关 / 去重清空 | `public/app.js:1040-1093` |
| 配置写入非原子 | `src/config/store.mjs:26-28` |
| 规模与测试 | `src/**`（11101 行）、`tests/*.mjs`（76 个 test） |

## 附录 B：术语

- **门禁（gate）**：阶段推进前必须满足的条件检查。
- **返工（rework）**：验收失败后回到 coding 重跑一轮。
- **自愈（self-heal）**：任务异常后 diagnose → repair → 重启 → checkpoint 续跑。
- **波次（wave）**：DAG 同一层内、声明范围互不冲突、可并行执行的任务组。
- **收据（receipt）**：CLI 输出单行 JSON + 明确退出码，便于 agent 解析。

## 附录 C：参考链接

- Orca 文档：<https://github.com/geohot/orca>
- Paseo providers：<https://paseo.sh/docs/providers>
- Paseo workspaces：<https://paseo.sh/docs/workspaces>
- Paseo orchestration：<https://paseo.sh/docs/orchestration>
- Paseo CLI：<https://paseo.sh/docs/cli>
