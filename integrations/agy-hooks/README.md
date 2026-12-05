# Antigravity 集成与实测

## Windows 桌面版（2.34+）

在 Agent Link 设置里点「注册 Antigravity 桌面插件」，或用已初始化的 Agent Link 执行 `node dist/cli.js plugin-setup antigravity`。注册会把原生插件写到 `~/.gemini/config/plugins/agent-link/`，不需要下载 `agy.exe`；旧安装只迁移 Agent Link 自己的 Antigravity Hook，不改 Pi、Codex 或其他插件。

完全退出并重启 Antigravity，打开 **Customizations → Installed** 确认 Agent Link 已启用。打开会话右上角 **⋯ → Plugins → Agent Link**，在侧栏选择当前聊天的共享工作区。列表显示该目录最近 30 条共享会话的标题和续聊指令；复制 `#link <thread_id>` 到聊天里发送。侧栏只读，不发送消息或读取问答正文。启停仍在 **Installed**，且只有 Agent Link 白名单内的目录可以接续。

## 旧版直接 Hook 安装

在仓库执行 `npm ci && npm run build`，然后执行 `node dist/cli.js install`。安装器注册 Pi 扩展，并将 `agent-link` 命名组加入 `~/.gemini/config/hooks.json`，不覆盖其他 Hook。第一次修改现有 Hook 配置前，会将原文件备份到 Agent Link 数据目录的 `hooks.before-agent-link.json`。已有同名手写配置、损坏的 JSON 或已编辑的自启文件会阻止安装；请手动处理冲突后重试。

接着用 `node dist/cli.js watch <绝对项目目录>` 启用同步，重启客户端加载设置。安装器本身不会启动 Daemon。只有显式传入 `install --autostart` 才注册当前用户的系统启动项：Windows 登录计划任务、macOS LaunchAgent 或 Linux systemd user unit。需要立即运行时用 `node dist/cli.js daemon start`。

PreInvocation 默认使用官方协议的首调用编号 `0`。若在特定客户端实测出不同编号，可用 `AGENT_LINK_AGY_FIRST_INVOCATION` 覆盖，修改后需要重启 Daemon。

Windows Antigravity CLI 已验证首调用是 `0`，正常结束为 `NO_TOOL_CALL`。Desktop 2.37 和 CLI 都曾因 `metadata.user_markdown` 拒绝整个 Hook 响应，Agent Link 现在只返回 `systemMessage`。从桌面侧栏或 `agent-link status <项目目录>` 查看会话号，在 Antigravity 会话里发送 `#link <thread_id>`，也可带上你的问题。历史在该轮进入模型。Agent Link 在正常 Stop 的转录中核对同一轮的系统注入标记后，才推进已读位置或确认换绑。取消、缺少标记或等待确认期间目标已有新轮次时，保留原绑定。

Antigravity → Pi / Codex 可以生成原生问答镜像并回写。Pi / Codex → Antigravity CLI 和 IDE 通过 Hook 接续。Windows 桌面版可以另外启用下述离线补写。

## Windows 桌面版离线补写

在 Agent Link 后台进程的启动环境中设置 `AGENT_LINK_AGY_AUTO_SYNC=1` 后重启后台。启用后，后台在已共享目录的会话绑定到 Antigravity Desktop 后，等待该客户端完全关闭，再将新的 Pi 和 Codex 问答补进同一条桌面会话。打开原会话前，可用设置窗口或 `agent-link status <项目目录>` 确认已补齐。

这项功能默认关闭，使用 Antigravity Desktop 2.37 的私有 SQLite 会话格式。后台检查文件身份、格式、独占锁和未读原生步骤，并在写入前保存增量备份。分叉时等待处理，CLI 和 IDE 继续通过 Hook 接续。

用 `AGY_CLI=<官方可执行文件绝对路径> node scripts/verify-agy.mjs` 复验；脚本使用临时 HOME 和本机模拟 Gemini，不使用真实账号或 API Key。

## 在真实客户端跑协议探针

1. 执行 `node scripts/probe-agy.mjs prepare`。它打印一个临时工作区路径，只在其中写入 `.agents/hooks.json`。每个客户端分别创建一个临时工作区。
2. 在 Antigravity 2.0、IDE 或 `agy` CLI 中打开该路径，确认客户端信任并允许执行这个临时工作区的 Hook。新开会话，发送普通问句，再发送一条会触发多次模型调用的无害请求，例如读取一个临时文本文件后总结。确认提示 `Agent Link UI probe: indigo lantern 407.` 是否出现、出现在哪个界面。核对模型可见性时不要在提问中复述标记；能查看模型请求或客户端追踪时，以其中实际输入为准。
3. 检查临时工作区的 `events.jsonl`，记录客户端及版本、两轮的首个 `invocationNum`（`null` 表示字段未出现）、同轮后续调用计数、`Stop.terminationReason`，以及 `transcriptFile` 是 `primary`、`full`、`other` 还是 `missing`。探针只记录协议元数据，不写入会话 ID、用户正文、文件路径或模型输出。没有日志时，先检查 Hook 是否加载及其工作目录是否是 `.agents`。
4. 长字段验收应使用临时会话的 `transcript.jsonl` / `transcript_full.jsonl`，只提交脱敏后的字段结构与截断样例。完成后关闭会话并删除探针创建的临时目录；无需改动全局 Hook。
