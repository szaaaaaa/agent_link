# Windows Codex 回写与在线接续

此 Hook 在 Codex **提交下一条消息时**把当前会话的未读跨端历史和 Git 变更提醒带入模型。会话空闲时它不会自行触发，也不会添加原生问答气泡。新会话不会自动承接其他逻辑线程。

1. 运行 `agent-link install --codex-hook`。安装器把 Agent Link 的 `UserPromptSubmit` 注册到 `$CODEX_HOME/hooks.json`（未设置时为 `~/.codex/hooks.json`），保留已有 Hook。需要修改已有文件时，首次修改前会在 Agent Link 数据目录备份为 `codex-hooks.before-agent-link.json`。Codex 进程的 `PATH` 需要能找到 `node`。
2. 重启 Codex，通过 `/hooks` 审查并信任以 `hook CodexPrompt` 结尾的命令。安装器不会自动信任，也不改 `config.toml`。
3. 通过 `agent-link watch <项目目录>` 开启共享（已经共享的目录可以跳过），然后打开 `agent-link status` 中已绑定的 Codex 会话。若会话已分叉，先[选择保留的分支或合并结论](../../docs/windows-mvp-acceptance.md#分叉后怎么操作)。

Agent Link 只为启用工作区内的已绑定会话提供上下文。Codex 正常完成该轮且 rollout 内出现匹配的注入标记后，Daemon 才确认该端已经读到历史。Hook 失败、超时或尚未信任时，Codex 可继续正常运行；同步端不会假定历史已送达。

## 原生问答回写

- Windows Daemon 默认尝试回写未被锁定的 legacy（含首份镜像）和 paginated 会话。回写前排空目标本地轮次；检测到分叉或拿不到排他租约时保留积压。也可彻底退出目标客户端后执行 `agent-link sync-offline <thread_id> codex --closed`。要关闭自动回写，在 **Daemon 的启动环境**设置 `AGENT_LINK_CODEX_AUTO_SYNC=0` 后重启 Daemon。
- Paginated 回写需能启动 Codex CLI。Daemon 查找默认 npm 安装或 PATH 上的 `codex.exe`；也可在其启动环境设置 `AGENT_LINK_CODEX_CLI`，指向绝对路径的 `.exe` 或 JS 启动器（不支持 `.cmd`）。找不到 CLI 时不会写入任何问答。写入后通过官方 app-server 投影；失败时保留已记账的落盘内容，下次重跑投影，不重复追加已落盘的问答。
- 选定分支后，`SYNCED` 表示分支已统一。用 Agent Link 设置窗口或 `agent-link status <项目目录>` 检查 Codex 的回写状态：`waiting_for_unlock` 表示文件仍被占用，`error` 时看 `backfill_error`，`projection_pending: 1` 表示仍需由 Codex 建立分页索引。`last_timeline_turn_id` 与 `head_turn_id` 一致，且没有待投影，才表示原生问答已补齐。
- Codex 释放会话文件后，Daemon 自动补写，无需重启 Daemon 或重新选择分支。要查看新问答，等状态显示「已补齐」再打开原会话；过早重新打开可能让 Codex 再次占用文件。已发生的对话会保留，积压问答追加在末尾。当前 Codex Desktop 没有已验证的应用内即时刷新入口。
- Codex 把首份镜像迁移为 `paginated` 并替换文件时，Agent Link 会在独占锁下核对原会话 ID、工作区和每一轮已有问答。全部匹配且无旧写入台账时，用新文件的末尾恢复回写。有原生续聊、投递待确认、旧写入台账或历史不匹配时，保留积压并报告失败。

`scripts/verify-m2.mjs` 可用实际 Codex Desktop 后端作为 `CODEX_CLI`，另设 `CODEX_PROJECTOR_CLI` 验证由独立安装的 CLI 回写。测试覆盖选 Pi 后在持锁会话中续聊、同一 Daemon 在解锁后自动补写、投影重试，以及新进程读取同一会话的完整问答。脚本不启动 Codex Desktop 图形窗口。
