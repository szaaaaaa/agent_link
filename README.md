# Agent Link

Agent Link 在本机按项目目录共享 Pi、Codex 和 Antigravity 的会话。比如，你在 Pi 里讨论完一个改动，可以在 Codex 中打开同一项目的会话镜像继续聊，也可以用 Antigravity 的 `#link` 接续。

正式版和更新记录见 [GitHub Releases](https://github.com/szaaaaaa/agent_link/releases)。仓库的默认分支是 `dev`。

## 用图形界面安装和设置（Windows x64）

1. 从[最新正式版](https://github.com/szaaaaaa/agent_link/releases/latest)下载 `Agent-Link-Setup.exe` 并双击安装。安装包自带 Node，不需要打开终端。
2. 打开 **Agent Link App → 安装插件…**；第一次点进去会提示初始化插件模式，并备份、迁移旧版 Agent Link 的安装项。
3. **Pi Desktop**：在支持该设置的版本打开 **设置 → 集成 → Agent Link**，打开开关后重启 Pi Desktop。**Codex**：在 Agent Link App 点击「安装到 Codex」，它会注册本地市场并安装 Agent Link。重启 Codex 后按客户端提示审查 Hook。**Antigravity 桌面版（2.34+）**：点击「注册 Antigravity 桌面插件」，无需安装 Antigravity CLI。重启后从会话右上角 **⋯ → Plugins → Agent Link** 打开侧栏，选择该聊天所在的共享工作区，即可查看会话和续聊指令。在 **Customizations → Installed** 管理启停。
4. 回到 Agent Link App，点击「选择并共享文件夹…」。插件停用时保留旧记录；重启用时可能补同步积压历史。

安装包由 Windows 上的 `npm run package:windows` 生成到 `release/Agent-Link-Setup.exe`（构建机需 Inno Setup）。以下命令仅作为开发和故障排查入口。

## 源码安装

需要 Node.js **22.13.0 或更高版本**。在包含本 README 的项目目录中打开 PowerShell：

```powershell
npm ci
npm run build
npm install -g .
agent-link install --app-only
```

`--app-only` 安装 App 入口，不注册各 Agent 的全局 Hook，也不自动开启目录共享。旧版用户先看下方的迁移说明。

### 在各 Agent 内启停

先安装或打开 **Agent Link**，再按各客户端的步骤启用：

| 客户端 | 安装及开关 |
|---|---|
| Pi Desktop（含本次设置页的构建） | 设置 → 集成 → Agent Link →「让 Pi 参与共享」。开启后重启 Pi Desktop 加载扩展。 |
| Pi CLI | `pi install "<install --app-only 返回的 pi_package>"`。用 `pi config` 在 **Personal** 范围启停 Agent Link 扩展，或用 `pi remove` 移除。重新加载 Pi 后扩展状态生效。 |
| Codex | 在 App 安装目录（即包含 `.agents/plugins/marketplace.json` 的目录）注册本地市场：`codex plugin marketplace add "<该目录>"`，然后在 Codex 的 Plugins 中安装 Agent Link，或执行 `codex plugin add agent-link@agent-link-local`。按提示审查并信任 Hook，不跳过信任。 |
| Antigravity | 在 Windows 的 Agent Link 设置里注册，或执行 `agent-link plugin-setup antigravity`。在 Desktop 的 **Customizations → Installed** 管理开关；CLI 用户可用 `agy plugin enable agent-link` / `agy plugin disable agent-link`。 |

App 只管理共享目录和显示各端状态。插件关闭时暂停该端读写，不影响其他端，不删除已有记录；重新开启会继续处理尚未同步的历史。如果不希望共享某个目录的历史，请在 App 保持该目录未共享。插件模式看客户端的**个人／全局**设置，不读取临时运行参数或项目级插件覆盖。请让客户端和 App 使用同一用户及数据目录。

从旧安装迁移时，先停 Daemon，从 Pi 的 `extensions` 移除 Agent Link 生成的 `agent-link.ts`，从 Antigravity 的 `hooks.json` 移除 `agent-link` 组；如果给 Codex 装过直接 Hook，从 `UserPromptSubmit` 移除指向 Agent Link 的那一条。保留其他扩展、Hook 及 Agent Link 数据，随后执行 `install --app-only`。不迁移也可继续使用旧版直连安装：`agent-link install` 注册 Pi 扩展和 Antigravity Hook；加 `--codex-hook` 会额外注册 Codex Hook，仍需在 Codex 内审查并信任。

## 开始共享

选择客户端中打开的项目目录。共享按目录启用，包含该目录**已有和新建**的会话；子目录不会自动加入，目前不能只选单个会话。停止共享只停止后续同步，已复制到客户端的会话会保留。

### 用命令行配置

```powershell
agent-link watch 'D:\projects\example'    # 启用共享并启动后台
agent-link status 'D:\projects\example'   # 查看会话和同步状态
agent-link unwatch 'D:\projects\example'  # 停止该目录的共享
```

把示例路径替换为你在客户端中打开的项目目录。

### 用 Windows 设置窗口配置

安装后会在 Windows 桌面创建 **Agent Link** 图标，也会添加开始菜单入口。直接双击桌面图标即可打开设置窗口，不用开终端。旧版用户更新后重新运行一次 `agent-link install` 即可补上图标。在窗口中点击 **选择并共享文件夹…**。窗口会显示共享会话在两端的登记状态。需要停止时，选中目录并点击 **停止共享**。关闭窗口后，后台仍会继续同步；以上命令行操作也可用。

### 在另一端续聊

在 Pi 或 Codex 完成一轮问答，等待镜像生成，再在另一端打开同一个项目，从原生会话列表打开带 `[Sync]` 的镜像。要在 Antigravity 接续，从侧栏或 `agent-link status <项目目录>` 找到会话 ID，在同一个项目里发送 `#link <thread_id>`。

后台默认不随 Windows 登录启动。如需登录时自动启动，安装时使用 `agent-link install --autostart`。

## 会话已登记，为什么还看不到？

- **在会话列表找不到镜像：** 先确认两端打开的是同一个项目目录，再重新打开项目或客户端。设置窗口里的「已登记」表示镜像已写入目标端会话目录，Codex 的镜像索引也已登记；客户端界面可能还未刷新。若 Codex 显示「待索引」，先打开一次 Codex，让它初始化本地索引。若 `agent-link status` 返回 `codex resume <id>`，可以从 Codex CLI 执行该命令打开对应会话。
- **打开了镜像，但看不到最新问答：** 支持此集成的 Windows Pi Desktop 会在当前会话空闲时自动补写并刷新；生成时等待，分叉时暂停。Pi CLI 可用 `/sync`。Codex 占用会话时，[已信任的 Hook](integrations/codex-hooks/README.md) 会在下次提问时带入待同步上下文。释放文件后后台会自动补写；等 Agent Link 显示「已补齐」，再打开 Codex 的原会话查看问答。
- **两个客户端从同一个旧进度各聊了一轮：** Agent Link 可能将该会话标记为「已分叉」，并暂停该会话的同步。在设置窗口中，选中「已分叉」的会话，点击「选择保留分支…」，选择要沿用的客户端并确认。原有分支记录会保留。需要从命令行选择分支或填写合并结论时，参见[命令行分叉处理说明](docs/windows-mvp-acceptance.md#分叉后怎么操作)。
- **用了自定义会话目录：** Agent Link 和客户端需指向同一套会话目录。默认读取 `~/.pi/agent/sessions` 和 `~/.codex/sessions`；可用 `PI_CODING_AGENT_SESSION_DIR`、`PI_CODING_AGENT_DIR` 或 `CODEX_HOME` 覆盖。Pi 项目设置中的 `sessionDir` 不会被 Agent Link 自动读取。更改后台的环境变量后需重启后台服务。

## 数据与兼容性

- 会话同步在本机进行。Agent Link 默认将同步状态和问答记录保存在 `~/.agent-link`（可用 `AGENT_LINK_HOME` 修改），并把镜像写入目标客户端的历史目录。同步内容包括可见问答和部分工具摘要，不复制完整工具日志。Agent Link 不同步项目文件或 Git 提交。接续聊天时，客户端仍会按自己的设置向模型发送上下文。不要启用包含不愿共享内容的目录。
- 当前设置窗口仅支持 Windows。已验证窗口能读取共享配置，也用 Windows 上的真实 Pi CLI 和 Codex app-server 验证了镜像与接续。Windows Pi Desktop 的后台进程已验证能自动刷新当前会话；桌面 GUI 仍待人工点击验收。Codex Desktop 不支持实时刷新。macOS 和 Linux 尚未做完整验收。
- Antigravity CLI 可通过 `#link <thread_id>` 接续 Pi 或 Codex；它完成的问答能同步到 Pi 和 Codex 的原生历史。反向历史会在下一次提问时进入 Antigravity 模型上下文，不会补成原生问答气泡。配置和实测版本见 [Antigravity 集成说明](integrations/agy-hooks/README.md)。
- Windows Antigravity Desktop 2.37 支持可选的离线原生问答补写。按 [桌面版离线补写说明](integrations/agy-hooks/README.md#windows-桌面版离线补写) 启用后，退出客户端时后台会补齐已绑定会话。

## 命令行与开发

```powershell
agent-link status                       # 查看共享目录、会话 ID 和同步状态
agent-link daemon status                # 检查后台服务是否运行
agent-link --help                       # 查看 watch、unwatch 等全部命令
npm test                                # 构建并运行测试（在项目目录执行）
```

需要复验真实客户端行为时，参见 [Windows 验收记录](docs/windows-mvp-acceptance.md#复验)。
