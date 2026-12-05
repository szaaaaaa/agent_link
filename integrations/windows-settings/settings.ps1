param([string]$Node, [string]$Launcher, [string]$Shortcut, [switch]$DesktopShortcut, [switch]$Launch)
$ErrorActionPreference = 'Stop'
if (!$Node) { $Node = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\node.exe')) }
if (!$Launcher) { $Launcher = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\dist\cli.js')) }
$icon = Join-Path $PSScriptRoot 'agent-link.ico'
$arguments = '-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "{0}" -Node "{1}" -Launcher "{2}"' -f $PSCommandPath, $Node, $Launcher
if ($Launch) {
    Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WindowStyle Hidden
    return
}
if ($Shortcut) {
    $shell = New-Object -ComObject WScript.Shell
    $paths = @($Shortcut)
    if ($DesktopShortcut) {
        $desktop = $env:AGENT_LINK_DESKTOP_DIR
        if (!$desktop) { $desktop = [Environment]::GetFolderPath('DesktopDirectory') }
        if (!$desktop -or ![IO.Path]::IsPathRooted($desktop)) { throw 'Cannot locate the Windows desktop directory' }
        $paths += Join-Path $desktop 'Agent Link.lnk'
    }
    $target = Join-Path $PSHOME 'powershell.exe'
    $links = foreach ($path in $paths) {
        $link = $shell.CreateShortcut($path)
        if ((Test-Path -LiteralPath $path) -and ($link.TargetPath -ne $target -or
                !$link.Arguments.EndsWith(('-Launcher "{0}"' -f $Launcher), [StringComparison]::OrdinalIgnoreCase))) {
            throw "Refusing to overwrite a different shortcut: $path"
        }
        @{ Path = $path; Link = $link }
    }
    foreach ($entry in $links) {
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($entry.Path))
        $link = $entry.Link
        if ((Test-Path -LiteralPath $entry.Path) -and $link.Arguments -ceq $arguments -and $link.IconLocation -eq "$icon,0") { continue }
        $link.TargetPath = $target
        $link.Arguments = $arguments
        $link.Description = 'Agent Link workspace sharing settings'
        $link.IconLocation = "$icon,0"
        $link.Save()
    }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    if ($DesktopShortcut) { [Console]::WriteLine($paths[-1]) }
    return
}

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'Agent Link · 共享设置'
$form.Icon = [Drawing.Icon]::new($icon)
$form.StartPosition = 'CenterScreen'
$form.ClientSize = [Drawing.Size]::new(740, 555)
$form.MinimumSize = [Drawing.Size]::new(620, 470)
$form.AutoScaleMode = 'Dpi'
$form.Font = [Drawing.Font]::new('Microsoft YaHei UI', 9)
$layout = New-Object Windows.Forms.TableLayoutPanel
$layout.Dock = 'Fill'
$layout.Padding = [Windows.Forms.Padding]::new(16)
$layout.ColumnCount = 1
$layout.RowCount = 7
foreach ($row in @(@('Absolute', 37), @('Absolute', 42), @('Percent', 38), @('Absolute', 42), @('Percent', 62), @('Absolute', 44), @('Absolute', 24))) {
    $null = $layout.RowStyles.Add([Windows.Forms.RowStyle]::new([Windows.Forms.SizeType]$row[0], $row[1]))
}
$form.Controls.Add($layout)

function Add-Label($text, $row) {
    $label = New-Object Windows.Forms.Label
    $label.Text = $text
    $label.Dock = 'Fill'
    $label.TextAlign = 'MiddleLeft'
    $layout.Controls.Add($label, 0, $row)
    return $label
}
function Add-List($row, $columns) {
    $list = New-Object Windows.Forms.ListView
    $list.View = 'Details'
    $list.Dock = 'Fill'
    $list.FullRowSelect = $true
    $list.HideSelection = $false
    $list.MultiSelect = $false
    foreach ($column in $columns) { $null = $list.Columns.Add($column[0], $column[1]) }
    $layout.Controls.Add($list, 0, $row)
    return $list
}
$heading = Add-Label '工作区共享' 0
$heading.Font = [Drawing.Font]::new($form.Font.FontFamily, 16, [Drawing.FontStyle]::Bold)
$toolbar = New-Object Windows.Forms.FlowLayoutPanel
$toolbar.Dock = 'Fill'
$layout.Controls.Add($toolbar, 0, 1)
function Add-Button($caption, $parent = $toolbar) {
    $button = New-Object Windows.Forms.Button
    $button.Text = $caption
    $button.AutoSize = $true
    $button.Height = 32
    $parent.Controls.Add($button)
    return $button
}
$add = Add-Button '选择并共享文件夹…'
$remove = Add-Button '停止共享'
$refresh = Add-Button '刷新'
$plugins = Add-Button '安装插件…'
$workspaces = Add-List 2 @(,@('共享中的工作区', 660))
$workspaces.AccessibleName = '共享中的工作区'
$threadToolbar = New-Object Windows.Forms.FlowLayoutPanel
$threadToolbar.Dock = 'Fill'
$layout.Controls.Add($threadToolbar, 0, 3)
$threadHeading = New-Object Windows.Forms.Label
$threadHeading.Text = '共享会话'
$threadHeading.Size = [Drawing.Size]::new(72, 32)
$threadHeading.TextAlign = 'MiddleLeft'
$threadToolbar.Controls.Add($threadHeading)
$resolveFork = Add-Button '选择保留分支…' $threadToolbar
$threads = Add-List 4 @(@('会话', 195), @('工作区', 120), @('Pi', 68), @('Codex', 84), @('Antigravity', 104), @('分支状态', 89))
$threads.AccessibleName = '共享会话'
$threads.ShowItemToolTips = $true
$pluginStatus = Add-Label '在各 Agent 的插件设置中开启 Agent Link。' 5
$status = Add-Label '正在连接 Agent Link…' 6
$status.AutoEllipsis = $true

$script:job = $null
$script:pendingChange = $null
$script:modal = $false
$script:nextRefresh = [DateTime]::MaxValue
$script:lastStatus = $null
$script:pluginMode = $false
$agentNames = @{ pi = 'Pi'; codex = 'Codex'; antigravity = 'Antigravity' }
function Get-ForkAgents($thread) {
    if ($thread.status -ne 'DIVERGED') { return }
    foreach ($binding in $thread.bindings) {
        if ($binding.branch_head_turn_id -and $agentNames.ContainsKey([string]$binding.agent)) { $binding.agent }
    }
}
function Update-Buttons {
    $idle = !$script:pendingChange -and (!$script:job -or $script:job.Command -eq 'status')
    $add.Enabled = $idle
    $remove.Enabled = $idle -and $workspaces.SelectedItems.Count -eq 1
    $refresh.Enabled = $idle
    $plugins.Enabled = $idle
    $resolveFork.Enabled = $idle -and $threads.SelectedItems.Count -eq 1 -and
        @(Get-ForkAgents $threads.SelectedItems[0].Tag).Count -gt 0
}
function Start-Request($command, $path, $agent) {
    if ($script:job) {
        if ($script:job.Command -eq 'status' -and $command -ne 'status') {
            $script:pendingChange = @{ Command = $command; Path = $path; Agent = $agent }
            Update-Buttons
        }
        return
    }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $Node
    $info.Arguments = '"{0}" {1}' -f $Launcher, $command
    if ($command -eq 'plugin-setup') { $info.Arguments += ' ' + $agent }
    if ($path) { $info.Arguments += ' "' + ($path -replace '(\\+)$', '$1$1') + '"' }
    if ($agent -and $command -ne 'plugin-setup') { $info.Arguments += ' ' + $agent }
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    try {
        $child = [Diagnostics.Process]::Start($info)
        $script:job = @{ Child = $child; Out = $child.StandardOutput.ReadToEndAsync(); Err = $child.StandardError.ReadToEndAsync(); Command = $command; Agent = $agent }
        if ($command -eq 'plugin-setup') { $status.Text = '正在配置 ' + $agentNames[$agent] + ' 插件，请稍候…' }
        Update-Buttons
    } catch {
        $script:lastStatus = $null
        $status.Text = $_.Exception.Message
        $script:nextRefresh = [DateTime]::MaxValue
    }
}
function Update-Lists($data) {
    $selected = if ($workspaces.SelectedItems.Count) { $workspaces.SelectedItems[0].Tag }
    $selectedThread = if ($threads.SelectedItems.Count) { $threads.SelectedItems[0].Tag.thread_id }
    $workspaces.BeginUpdate()
    $threads.BeginUpdate()
    try {
        $workspaces.Items.Clear()
        $threads.Items.Clear()
        $paths = @{}
        foreach ($workspace in $data.workspaces) {
            $paths[$workspace.workspace_key] = $workspace.raw_path
            $item = $workspaces.Items.Add($workspace.raw_path)
            $item.Tag = $workspace.workspace_key
            if ($item.Tag -eq $selected) { $item.Selected = $true }
        }
        foreach ($thread in $data.threads) {
            $item = $threads.Items.Add($thread.title)
            $item.Tag = $thread
            $null = $item.SubItems.Add([string]$paths[$thread.workspace_key])
            foreach ($agent in @('pi', 'codex')) {
                $binding = $thread.bindings | Where-Object agent -eq $agent | Select-Object -First 1
                $text = if ($data.agents -and !$data.agents.$agent) { '未开启' }
                    elseif (!$binding -or $binding.mirror_pending) { '待同步' }
                    elseif ($binding.backfill_state -eq 'error') { $item.ToolTipText = $binding.backfill_error; '回写失败' }
                    elseif ($binding.projection_pending) { '待投影' }
                    elseif ($binding.backfill_state -eq 'waiting_for_unlock') { '等待解锁' }
                    elseif ($binding.backfill_state -eq 'disabled') { '未自动回写' }
                    elseif ($thread.status -eq 'SYNCED' -and $binding.last_timeline_turn_id -ne $thread.head_turn_id) { '待补写' }
                    elseif ($binding.native_notice) { '待索引' }
                    elseif ($thread.status -eq 'SYNCED') { '已补齐' } else { '已登记' }
                $null = $item.SubItems.Add($text)
            }
            $agy = $thread.bindings | Where-Object agent -eq 'antigravity' | Select-Object -First 1
            $agyText = if ($data.agents -and !$data.agents.antigravity) { '未开启' }
                elseif ($thread.antigravity_delivery_pending) { '投递待确认' }
                elseif (!$agy) { '尚未绑定' }
                elseif ($agy.native_timeline -eq 'desktop' -and $thread.status -eq 'SYNCED') {
                    if ($agy.last_timeline_turn_id -eq $thread.head_turn_id) { '已补齐' }
                    elseif ($agy.backfill_state -eq 'error') { $item.ToolTipText = $agy.backfill_error; '回写失败' }
                    elseif ($agy.backfill_state -eq 'waiting_for_unlock') { '等待关闭' }
                    elseif ($agy.backfill_state -eq 'disabled') { '未自动回写' }
                    else { '待补写' }
                }
                elseif ($agy.context_delivery -eq 'behind' -and $thread.status -eq 'SYNCED') { '下轮带入' }
                else { '仅支持续聊' }
            $null = $item.SubItems.Add($agyText)
            $label = switch ($thread.status) {
                'SYNCED' { '已统一' }
                'DIVERGED' { '已分叉' }
                'CIRCUIT_OPEN' { '已暂停' }
                default { '未知' }
            }
            $null = $item.SubItems.Add($label)
            if ($thread.thread_id -eq $selectedThread) { $item.Selected = $true }
        }
    } finally {
        $workspaces.EndUpdate()
        $threads.EndUpdate()
    }
    $script:pluginMode = $data.plugin_mode -eq $true
    if (!$script:pluginMode) {
        $pluginStatus.Text = '在「安装插件…」初始化插件模式。共享目录和已同步历史会保留。'
    } elseif ($data.agents) {
        $pluginStates = (@('pi', 'codex', 'antigravity') | ForEach-Object {
            $state = if ($data.agents.$_) { '已开启' } else { '未开启' }
            '{0}：{1}' -f $agentNames[$_], $state
        }) -join '  ·  '
        $pluginStatus.Text = '全局插件开关  ' + $pluginStates
    }
    $status.Text = if (!$workspaces.Items.Count) { '选择一个工作区开始共享。' }
        else { '{0} 个共享工作区 · {1} 个会话' -f $workspaces.Items.Count, $threads.Items.Count }
}

$timer = New-Object Windows.Forms.Timer
$timer.Interval = 200
$timer.Add_Tick({
    if ($script:modal) { return }
    if ($script:job -and $script:job.Child.HasExited -and $script:job.Out.IsCompleted -and $script:job.Err.IsCompleted) {
        $finished = $script:job
        $script:job = $null
        try {
            if ($script:pendingChange) {
                $change = $script:pendingChange
                $script:pendingChange = $null
                Start-Request $change.Command $change.Path $change.Agent
                return
            }
            if ($finished.Child.ExitCode -ne 0) { throw $finished.Err.Result.Trim() }
            if ($finished.Command -eq 'status') {
                if ($finished.Out.Result -cne $script:lastStatus) {
                    Update-Lists ($finished.Out.Result | ConvertFrom-Json)
                    $script:lastStatus = $finished.Out.Result
                }
                $script:nextRefresh = [DateTime]::Now.AddSeconds(3)
            } else {
                $message = switch ($finished.Command) {
                    'prepare-app' { '插件模式已就绪。点击「安装插件…」继续。' }
                    'plugin-setup' {
                        if ($finished.Agent -eq 'codex') { 'Agent Link 已安装。请重启 Codex，按客户端提示审查 Hook。' }
                        else { '请重启 Antigravity。在会话的「⋯ → Plugins → Agent Link」打开侧栏；在「Customizations → Installed」管理开关。' }
                    }
                }
                if ($message) { $null = [Windows.Forms.MessageBox]::Show($form, $message, 'Agent Link', 'OK', 'Information') }
                Start-Request 'status'
            }
        } catch {
            $script:lastStatus = $null
            $status.Text = '操作失败：' + $_.Exception.Message
            $script:nextRefresh = [DateTime]::MaxValue
        } finally {
            $finished.Child.Dispose()
            Update-Buttons
        }
    } elseif (!$script:job -and [DateTime]::Now -ge $script:nextRefresh) {
        Start-Request 'status'
    }
})
$workspaces.Add_SelectedIndexChanged({ Update-Buttons })
$threads.Add_SelectedIndexChanged({ Update-Buttons })
$refresh.Add_Click({ Start-Request 'status' })
$plugins.Add_Click({
    $script:modal = $true
    $dialog = New-Object Windows.Forms.Form
    try {
        if (!$script:pluginMode) {
            if ([Windows.Forms.MessageBox]::Show($form,
                    '初始化后，在各 Agent 中控制是否参加共享。旧版 Agent Link 安装项会迁移并备份；共享目录与会话历史保留。',
                    '初始化插件模式', 'OKCancel', 'Information') -eq 'OK') { Start-Request 'prepare-app' }
            return
        }
        $dialog.Text = '安装 Agent Link 插件'
        $dialog.StartPosition = 'CenterParent'
        $dialog.FormBorderStyle = 'FixedDialog'
        $dialog.MaximizeBox = $false
        $dialog.MinimizeBox = $false
        $dialog.ShowInTaskbar = $false
        $dialog.ClientSize = [Drawing.Size]::new(550, 215)
        $dialog.AutoScaleMode = 'Dpi'
        $dialog.Font = $form.Font
        $choices = New-Object Windows.Forms.TableLayoutPanel
        $choices.Dock = 'Fill'
        $choices.Padding = [Windows.Forms.Padding]::new(14)
        $choices.ColumnCount = 1
        $dialog.Controls.Add($choices)
        $registerCodex = Add-Button '安装到 Codex' $choices
        $registerCodex.Add_Click({ $dialog.Close(); Start-Request 'plugin-setup' $null 'codex' })
        $chooseCodex = Add-Button '选择 Codex 程序…' $choices
        $installAgy = Add-Button '注册 Antigravity 桌面插件' $choices
        $installAgy.Add_Click({ $dialog.Close(); Start-Request 'plugin-setup' $null 'antigravity' })
        $pick = {
            param($client, $filter)
            $file = New-Object Windows.Forms.OpenFileDialog
            try {
                $file.Filter = $filter
                $file.CheckFileExists = $true
                if ($file.ShowDialog($dialog) -eq 'OK') {
                    $dialog.Close()
                    Start-Request 'plugin-setup' $file.FileName $client
                }
            } finally { $file.Dispose() }
        }
        $chooseCodex.Add_Click({ & $pick 'codex' 'Codex 程序 (codex.exe 或 codex.js)|codex.exe;codex.js' })
        $info = New-Object Windows.Forms.Label
        $info.AutoSize = $true
        $info.MaximumSize = [Drawing.Size]::new(510, 0)
        $info.Text = 'Pi Desktop：打开「设置 → 集成 → Agent Link」。Codex 和 Antigravity 安装后请在各自的插件设置中启停。'
        $choices.Controls.Add($info)
        $null = $dialog.ShowDialog($form)
    } finally { $dialog.Dispose(); $script:modal = $false }
})
$add.Add_Click({
    $script:modal = $true
    $picker = New-Object Windows.Forms.FolderBrowserDialog
    $picker.Description = '选择要共享会话的工作区文件夹'
    $picker.ShowNewFolderButton = $false
    try {
        if ($picker.ShowDialog($form) -eq 'OK' -and [Windows.Forms.MessageBox]::Show($form,
            "启用后，此目录中已有和新建的会话问答将复制到本机其他受支持客户端的历史记录。请选择你愿意共享的工作区。`n`n$($picker.SelectedPath)",
            '确认共享', 'OKCancel', 'Warning') -eq 'OK') { Start-Request 'watch' $picker.SelectedPath }
    } finally { $picker.Dispose(); $script:modal = $false }
})
$remove.Add_Click({
    $script:modal = $true
    try {
        $path = $workspaces.SelectedItems[0].Text
        if ([Windows.Forms.MessageBox]::Show($form, "停止后不会继续同步。已经复制到客户端的会话不会被删除。`n`n$path",
                '停止共享', 'OKCancel', 'Warning') -eq 'OK') { Start-Request 'unwatch' $path }
    } finally { $script:modal = $false }
})
$resolveFork.Add_Click({
    $item = $threads.SelectedItems[0]
    $agents = @(Get-ForkAgents $item.Tag)
    if (!$agents.Count) { return }
    $script:modal = $true
    $dialog = New-Object Windows.Forms.Form
    try {
        $dialog.Text = '选择保留分支'
        $dialog.StartPosition = 'CenterParent'
        $dialog.FormBorderStyle = 'FixedDialog'
        $dialog.MaximizeBox = $false
        $dialog.MinimizeBox = $false
        $dialog.ShowInTaskbar = $false
        $dialog.ClientSize = [Drawing.Size]::new(440, 195)
        $dialog.AutoScaleMode = 'Dpi'
        $dialog.Font = $form.Font
        $sessionLabel = New-Object Windows.Forms.Label
        $sessionLabel.SetBounds(16, 14, 408, 22)
        $sessionLabel.AutoEllipsis = $true
        $sessionLabel.Text = $item.Text
        $dialog.Controls.Add($sessionLabel)
        $workspaceLabel = New-Object Windows.Forms.Label
        $workspaceLabel.SetBounds(16, 38, 408, 22)
        $workspaceLabel.AutoEllipsis = $true
        $workspaceLabel.Text = $item.SubItems[1].Text
        $dialog.Controls.Add($workspaceLabel)
        $description = New-Object Windows.Forms.Label
        $description.SetBounds(16, 69, 408, 44)
        $description.Text = '选择后保留旧记录。Codex 占用会话时，已信任的 Hook 在下次发言带入裁决；释放文件后自动补齐问答。'
        $dialog.Controls.Add($description)
        $choice = New-Object Windows.Forms.ComboBox
        $choice.AccessibleName = '要保留的客户端分支'
        $choice.DropDownStyle = 'DropDownList'
        $choice.SetBounds(16, 116, 408, 28)
        foreach ($agent in $agents) { $null = $choice.Items.Add($agentNames[$agent]) }
        $dialog.Controls.Add($choice)
        $confirm = New-Object Windows.Forms.Button
        $confirm.Text = '确认保留'
        $confirm.SetBounds(232, 152, 92, 32)
        $confirm.Enabled = $false
        $confirm.DialogResult = 'OK'
        $dialog.Controls.Add($confirm)
        $cancel = New-Object Windows.Forms.Button
        $cancel.Text = '取消'
        $cancel.SetBounds(332, 152, 92, 32)
        $cancel.DialogResult = 'Cancel'
        $dialog.Controls.Add($cancel)
        $dialog.AcceptButton = $confirm
        $dialog.CancelButton = $cancel
        $choice.Add_SelectedIndexChanged({ $confirm.Enabled = $choice.SelectedIndex -ge 0 })
        if ($dialog.ShowDialog($form) -eq 'OK' -and $choice.SelectedIndex -ge 0) {
            Start-Request 'select' $item.Tag.thread_id $agents[$choice.SelectedIndex]
        }
    } finally { $dialog.Dispose(); $script:modal = $false }
})
Update-Buttons
$form.Add_Shown({ Start-Request 'status'; $timer.Start() })
try { $null = $form.ShowDialog() }
finally {
    $timer.Dispose()
    if ($script:job) { $script:job.Child.Dispose() }
    $form.Dispose()
}
