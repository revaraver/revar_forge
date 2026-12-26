using namespace System.Windows.Forms
using namespace System.Drawing
using namespace System.IO

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    if (-not [Environment]::UserInteractive -or [Environment]::GetCommandLineArgs() -match '^[-/]NonI') {
        throw '目录选择器需要交互式 Windows 桌面。请在本机桌面运行，勿使用 -NonInteractive。'
    }
}
Add-Type -AssemblyName System.Windows.Forms, System.Drawing -ErrorAction Stop
[Application]::EnableVisualStyles()

function Get-LocalDirectory([string] $Value) {
    if ($Value -match '^[a-z]:[\\/]') {
        try { return [Path]::GetFullPath($Value).TrimEnd('\') }
        catch [ArgumentException], [NotSupportedException], [PathTooLongException] { return $null }
    }
}

function Get-RuntimeCandidates {
    $profileDir = Get-LocalDirectory $env:USERPROFILE
    if ($profileDir) {
        $cache = "$profileDir\.cache\magpie\bun"
        try {
            $state = Get-Content -LiteralPath "$cache\state.json" -Raw -Encoding UTF8 -ErrorAction SilentlyContinue | ConvertFrom-Json -ErrorAction Stop
        } catch [ArgumentException], [InvalidOperationException] {
            $state = $null
        }
        # Only use state.json to order installed versions, never as an executable path.
        $versions = Get-ChildItem -LiteralPath $cache -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -as [version] } |
            Sort-Object { $_.Name -eq $state.current }, { [version]$_.Name } -Descending
        foreach ($version in $versions) { "$($version.FullName)\magpie-bun.exe" }
    }
    foreach ($name in 'bun.exe', 'node.exe') {
        foreach ($entry in ($env:PATH -split ';')) {
            $dir = Get-LocalDirectory $entry.Trim().Trim('"')
            if ($dir) { "$dir\$name" }
        }
    }
}

function Start-ForgeConfigure([string] $Mode, [string] $Selection) {
    $selectedDir = Get-LocalDirectory $Selection
    $plugin = $PSScriptRoot.TrimEnd('\') + '\'
    $runtime = Get-RuntimeCandidates | Where-Object {
        -not $_.StartsWith($plugin, [StringComparison]::OrdinalIgnoreCase) -and
        [Path]::GetDirectoryName($_) -ne $selectedDir -and [File]::Exists($_)
    } | Select-Object -First 1
    if (-not $runtime) { throw '未找到 Magpie 自带的运行时。请安装 Magpie，或将已安装的 Bun 或 Node.js 加入 PATH 后再试。' }
    if (-not [File]::Exists($plugin + 'configure.mjs')) { throw '缺少 configure.mjs。请重新解压完整的插件目录。' }

    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $runtime
    $start.WorkingDirectory = $PSScriptRoot
    $start.Arguments = '.\configure.mjs ' + $Mode
    if ($Mode -eq '--manual') {
        # .NET Framework lacks ArgumentList. Escape quotes and backslashes before a closing quote.
        $escaped = $Selection -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1'
        $start.Arguments += ' "' + $escaped + '"'
    }
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    $child = [Diagnostics.Process]::Start($start)
    return [pscustomobject]@{
        Process = $child
        Output = $child.StandardOutput.ReadToEndAsync()
        Errors = $child.StandardError.ReadToEndAsync()
        Clock = [Diagnostics.Stopwatch]::StartNew()
        Timeout = 5000
    }
}

function Close-ForgeConfigure($Request) {
    # Only the process handle returned by our own Start call is eligible for cancellation.
    $child = $Request.Process
    try {
        if (-not $child.HasExited) { $child.Kill() }
    } finally { $child.Dispose() }
}

function Invoke-ForgeConfigure([string] $Mode, [string] $Selection, $Request = $null) {
    if (-not $Request) { $Request = Start-ForgeConfigure $Mode $Selection }
    $child = $Request.Process
    try {
        # Both redirected pipes must drain concurrently. A descendant may keep a pipe open after exit.
        $remaining = [Math]::Max(0, $Request.Timeout - [int]$Request.Clock.ElapsedMilliseconds)
        if (-not $child.WaitForExit($remaining) -or
            -not [Threading.Tasks.Task]::WaitAll(@($Request.Output, $Request.Errors), [Math]::Max(0, $Request.Timeout - [int]$Request.Clock.ElapsedMilliseconds))) {
            throw '读取或更新 Forge 配置超时。请手动选择目录后重试。'
        }
        $json = $Request.Output.Result
        if (-not $json) { throw "配置工具没有返回结果。$($Request.Errors.Result)" }
        $result = ConvertFrom-Json -InputObject $json -ErrorAction Stop
        if ($result.ok -isnot [bool] -or ($child.ExitCode -ne 0 -and $result.ok)) {
            throw '配置工具返回异常。请检查插件和运行时是否完整。'
        }
        return $result
    } finally { Close-ForgeConfigure $Request }
}

function Show-ForgePickerError([Form] $Window, [string] $Reason) {
    $message = $Window.Controls['Message']
    $message.ForeColor = [Color]::Firebrick
    $message.Text = $Reason.Replace('再双击“选择 Forge 目录.cmd”指定位置。', '再在此窗口浏览或粘贴目录，点击「保存手动目录」。')
}

function Update-ForgePicker([Form] $Window, [string] $Mode, $Request = $null) {
    $controls = $Window.Controls
    $message = $controls['Message']
    $Window.UseWaitCursor = $true
    try {
        $selection = $controls['Manual'].Text.Trim() -replace '^"([^"]*)"$', '$1'
        $result = Invoke-ForgeConfigure $Mode $selection $Request
        $locked = $result.source -eq 'Magpie'
        if ($Mode -ne '--manual' -or $result.ok -or $locked) {
            $controls['Mode'].Text = if ($locked) {
                '当前模式：由 Magpie 插件选项 forgeRoot 指定'
            } elseif ($result.ok -and $result.source -eq 'gateway' -and -not $result.dataDir) {
                '独立网关模式，无需 Forge 即可使用'
            } elseif ($result.manual) {
                '当前模式：手动指定'
            } else {
                $source = switch ($result.source) {
                    'commands'           { '本机安装目录' }
                    'junction'           { '配置目录链接' }
                    'nearby'             { '插件附近的目录' }
                    'process'            { '正在运行的 Forge' }
                    'FORGE_PRIVATE_ROOT' { '环境变量 FORGE_PRIVATE_ROOT' }
                    'PATH'               { '系统搜索路径 PATH' }
                }
                if ($source) { "当前模式：自动查找     来源：$source" } else { '当前模式：自动查找' }
            }
            $controls['DataDir'].Text = $result.dataDir
            $controls['Manual'].Text = $result.manual
        }
        if ($locked) {
            foreach ($name in 'Manual', 'Browse', 'Save', 'Auto') { $controls[$name].Enabled = $false }
            $controls['Cancel'].Text = '关闭'
            $message.Text = '请先在 Magpie 中清空此插件的 forgeRoot 选项，等插件重新加载后再修改目录。'
            if (-not $result.ok) {
                Show-ForgePickerError $Window ($message.Text + "`n" + ($result.error -replace '请先启动目标 Forge 一次，.*$', ''))
            }
            return
        }
        if (-not $result.ok) { throw $result.error }
        $message.ForeColor = [Color]::DarkGreen
        if ($Mode -eq '--status') {
            $message.Text = '保存后请回到 Magpie 刷新，必要时重新载入此插件。'
        } else {
            $message.Text = '已保存。请回到 Magpie 刷新，必要时重新载入此插件。'
            $controls['Cancel'].Text = '关闭'
        }
    } catch {
        Show-ForgePickerError $Window $_.Exception.Message
    } finally { $Window.UseWaitCursor = $false }
}

function Start-ForgeStatus([Form] $Window) {
    $controls = $Window.Controls
    $controls['Mode'].Text = '正在读取 Forge 配置…'
    foreach ($name in 'Manual', 'Browse', 'Save', 'Auto') { $controls[$name].Enabled = $false }
    $Window.Refresh()
    try {
        $timer = [Timer]::new()
        $Window.Tag = $timer
        $timer.Tag = [pscustomobject]@{ Window = $Window; Request = Start-ForgeConfigure '--status' '' }
        $timer.Add_Tick({
            $request = $this.Tag.Request
            if ($request.Clock.ElapsedMilliseconds -lt $request.Timeout -and
                (-not $request.Process.HasExited -or -not $request.Output.IsCompleted -or -not $request.Errors.IsCompleted)) { return }
            $this.Stop()
            $form = $this.Tag.Window
            $this.Tag = $null
            $form.Controls['Mode'].Text = '未能读取当前配置，可手动指定目录'
            foreach ($name in 'Manual', 'Browse', 'Save', 'Auto') { $form.Controls[$name].Enabled = $true }
            Update-ForgePicker $form '--status' $request
        })
        $timer.Start()
    } catch {
        $controls['Mode'].Text = '未能读取当前配置，可手动指定目录'
        foreach ($name in 'Manual', 'Browse', 'Save', 'Auto') { $controls[$name].Enabled = $true }
        Show-ForgePickerError $Window $_.Exception.Message
    }
}

function New-ForgePicker([switch] $DeferStatus) {
    $window = [Form]::new()
    $window.SuspendLayout()
    $window.Text = '选择 Forge 目录'
    $window.Font = [Font]::new('Microsoft YaHei UI', 9)
    $window.FormBorderStyle = [FormBorderStyle]::FixedDialog
    $window.StartPosition = [FormStartPosition]::CenterScreen
    $window.MaximizeBox = $false
    $window.ClientSize = [Size]::new(596, 278)
    $window.AutoScaleDimensions = [SizeF]::new(96, 96)
    $window.AutoScaleMode = [AutoScaleMode]::Dpi

    function Add-Control($control, $name, $text, $x, $y, $width, $height) {
        $control.Name = $name
        $control.Text = $text
        $control.SetBounds($x, $y, $width, $height)
        if ($control -is [Label]) { $control.UseMnemonic = $false; $control.AutoEllipsis = $true }
        $window.Controls.Add($control)
    }
    Add-Control ([Label]::new()) Mode '尚未读取当前配置' 18 16 560 23
    Add-Control ([Label]::new()) DataLabel '数据目录' 18 47 70 22
    Add-Control ([TextBox]::new()) DataDir '' 92 44 486 26
    Add-Control ([Label]::new()) ManualLabel '手动指定 Forge 程序目录或 revar_forge-data 数据目录，可直接粘贴完整路径' 18 87 560 22
    Add-Control ([TextBox]::new()) Manual '' 18 113 464 26
    Add-Control ([Button]::new()) Browse '浏览…' 492 110 86 30
    Add-Control ([Label]::new()) Message '' 18 155 560 62
    Add-Control ([Button]::new()) Auto '恢复自动' 18 227 104 33
    Add-Control ([Button]::new()) Save '保存手动目录' 352 227 120 33
    Add-Control ([Button]::new()) Cancel '取消' 482 227 96 33

    $controls = $window.Controls
    $controls['DataDir'].ReadOnly = $true
    $controls['DataDir'].TabStop = $false
    $controls['Browse'].Add_Click({
        $form = $this.FindForm()
        $browser = [FolderBrowserDialog]::new()
        try {
            $browser.Description = '选择 Forge 程序目录或 revar_forge-data 数据目录'
            $browser.ShowNewFolderButton = $false
            $browser.SelectedPath = $form.Controls['DataDir'].Text
            if ($browser.ShowDialog($form) -eq [DialogResult]::OK) {
                $form.Controls['Manual'].Text = $browser.SelectedPath
            }
        } finally { $browser.Dispose() }
    })
    $controls['Save'].Add_Click({ Update-ForgePicker $this.FindForm() '--manual' })
    $controls['Auto'].Add_Click({ Update-ForgePicker $this.FindForm() '--auto' })
    $controls['Cancel'].DialogResult = [DialogResult]::Cancel
    $window.CancelButton = $controls['Cancel']
    $window.AcceptButton = $controls['Save']
    $window.ResumeLayout($true)
    if ($DeferStatus) {
        $window.Add_Shown({ Start-ForgeStatus $this })
        $window.Add_FormClosed({
            $timer = $this.Tag
            if ($timer) {
                $timer.Dispose()
                if ($timer.Tag) { Close-ForgeConfigure $timer.Tag.Request }
            }
        })
    } else {
        Update-ForgePicker $window '--status'
    }
    return $window
}

if ($MyInvocation.InvocationName -ne '.') {
    $picker = New-ForgePicker -DeferStatus
    try { [void]$picker.ShowDialog() } finally { $picker.Dispose() }
    exit 0
}
