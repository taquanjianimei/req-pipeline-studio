# 三端 AI 流水线控制台（Req Pipeline Studio）

零依赖本地可视化操作面板，把 **Gemini 桌面端 → Google Antigravity → DeepSeek Harness (`dsh`)** 全流程的脚本命令、文档交接、门禁校验、任务派发与实时日志流统一包装到浏览器界面中。

## 启动与启停

* **双击启动**：直接双击 `start.cmd`（幂等启动：已在运行则直接打开浏览器 `http://127.0.0.1:3842`，不会重复拉起 node 进程）。
* **命令行启动**：
  ```powershell
  pwsh -NoProfile -ExecutionPolicy Bypass -File "d:\workspace\ai-research\start.ps1"
  ```
* **指定端口 / 不自动弹浏览器 / 前台运行**：
  ```powershell
  pwsh -File "d:\workspace\ai-research\start.ps1" -Port 3949 -NoBrowser
  pwsh -File "d:\workspace\ai-research\start.ps1" -Foreground
  ```
  默认在隐藏窗口后台启动；`-Foreground` 保留原前台运行 `node server.mjs` 的方式。
* **一键启停**：`toggle.cmd`（或 `toggle.ps1`）支持 `-Action`：

  | 命令 | 行为 |
  | --- | --- |
  | `toggle.cmd` / `-Action toggle` | 未运行则启动并打开浏览器；已运行则按 `activeCount` 二次确认后优雅关闭（`-Force` 跳过确认）。 |
  | `-Action start` | 幂等启动：已运行则直接打开浏览器并返回 0，未运行则启动并等待 `/api/ping` 就绪。 |
  | `-Action stop` | 未运行提示后返回 0；已运行则调用关停接口，10 秒未退出按 PID 树兜底清理。 |
  | `-Action restart` | 先关闭旧实例并等待端口释放，再启动新实例并等待 `/api/ping` 就绪。 |

  ```powershell
  pwsh -File "d:\workspace\ai-research\toggle.ps1" -Action restart -Port 3949 -NoBrowser
  pwsh -File "d:\workspace\ai-research\toggle.ps1" -Action stop -Force -Quiet
  ```
  `-Quiet` 抑制桌面弹窗，适合自动化调用；`stop`/`restart` 是显式命令，存在活跃流水线/任务时会直接执行，请先确认无任务运行。
* **桌面快捷方式**：
  ```powershell
  install-desktop-shortcut.cmd
  install-desktop-shortcut.cmd -Action toggle -Port 3949 -ShortcutName "Req Pipeline Studio 3949"
  ```
  也可使用控制台顶栏的「桌面快捷方式」按钮（后端调用同一脚本）。快捷方式以隐藏窗口运行 `toggle.ps1 -Action <start|toggle>`，不会常驻黑色终端。
* **启动日志与排障**：后台启动的 stdout/stderr 统一写入仓库根目录 `.panel-launcher-<Port>.log`。启动失败时脚本返回非 0 退出码，并输出日志路径与末尾错误；若端口被非面板进程占用，会提示先用 `netstat -ano | findstr :<Port>` 定位占用进程。所有本机 `/api/ping` 探活与关停请求均绕过 `HTTP_PROXY`（PowerShell 7 使用 `-NoProxy`，Windows PowerShell 5.1 使用空 `WebProxy`），代理环境变量不会影响启停判断。

## 核心功能

1. **多项目工作区切换**：顶部下拉切换本机任意代码仓库（自动记住常用仓库），每个仓库的 `.workflow/reqs/` 即该项目的三端共享工作区。
2. **环境与通道实时探活**：自动检测桌面端内置 `dsh.cmd`、`compc`（默认 `DeepSeek-V4.1-Flash`）与 `wb`（本地 `127.0.0.1:8788` `deepseek-v4.1-flash`）连通状态。
3. **新建需求（包装 `req-init.ps1`）**：可视化创建 `.workflow/reqs/<REQ_DIR>/`、`feat/<REQ_DIR>` 分支（或独立 Git worktree）、`.workflow/.gitignore` 和 `00-context.md`。
4. **交接文档中心**：
   * 在线查看/编辑 `00-context.md`、`01-research.md`、`02-prd.md`、`03-plan.md`、`04-verify.md`、`tasks/Txx.md`、`runs/*-report.md`（支持 `Ctrl+S` 保存）。
   * **一键复制 `00-context.md`** 发给 Gemini 桌面端。
   * **一键切换 `02-prd.md` 的 `DRAFT ⇄ READY`** 并实时运行 `req-init.ps1 -CheckOnly` 门禁检查。
   * **一键复制 Antigravity 触发口令**（自动带项目路径、需求名与模型通道）。
5. **子任务与 `dsh` 派发（包装 `run-dsh.ps1`）**：
   * 卡片式展示每个子任务的会话 ID、尝试次数、累计 token、改动文件与**越界文件红标告警**。
   * 支持切换 `compc`/`wb` 通道、首次执行、弹窗填反馈走 `-FeedbackFile` + `-SessionId` 返工续接、清空会话重跑、实时 SSE 事件流查看与强制中止。
6. **Git 审查与运行日志**：一键查看 `git status --short`、`git diff --ignore-cr-at-eol --stat` 以及历史 `runs/*.jsonl` 日志。

## 面板外 CLI（`bin/reqp.mjs`）

给 Gemini 桌面端等不具备浏览器操作能力的客户端回填产物、触发流水线与验收。零依赖，需本机面板已启动（默认 `127.0.0.1:3842`）；每次调用成功输出**单行 JSON**，失败输出 `error: <code>: <message>` 并以退出码 1 结束，参数错误退出码 2。

```powershell
# 需求
node bin/reqp.mjs req list --work-dir D:\repo
node bin/reqp.mjs req detail --work-dir D:\repo --req REQ-001
node bin/reqp.mjs req new --work-dir D:\repo --name REQ-002 --title "新需求"

# 流水线
node bin/reqp.mjs pipeline start --work-dir D:\repo --req REQ-001 --mode full
node bin/reqp.mjs pipeline status --work-dir D:\repo --req REQ-001 --run <id>
node bin/reqp.mjs pipeline stop --work-dir D:\repo --req REQ-001 --run <id> --yes

# 回填任务报告 / 交接文档（Gemini 桌面端产出可直接写回）
node bin/reqp.mjs task attach --work-dir D:\repo --req REQ-001 --task T01 --file .\T01-report.md
node bin/reqp.mjs task attach --work-dir D:\repo --req REQ-001 --target prd --stdin

# 手动验收与事件
node bin/reqp.mjs verify run --work-dir D:\repo --req REQ-001 --task T01
node bin/reqp.mjs events tail --work-dir D:\repo --req REQ-001 --run <id> --since 0
```

`--req-dir`/`--run-id`/`--content` 是等价长别名，位置参数写法也兼容。`task attach --target report` 会同时把 `runs/sessions.json` 中该任务标记为 `ok:true`、`report_source:"attached"`（加 `--no-mark-passed` 可关闭）。连接非默认端口用 `--port 3843` 或 `--base http://127.0.0.1:3843`。

## 安全边界

* 仅绑定本机 `127.0.0.1`，不对外网/局域网暴露。
* 所有命令执行严格走白名单脚本参数数组（`shell: false`），杜绝命令注入；文档读写严格限定在所选工作区的 `.workflow/reqs/<REQ_DIR>/` 内。
