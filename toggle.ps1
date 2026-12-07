<#
.SYNOPSIS
    Req Pipeline Studio 一键启停脚本（兼容 Windows PowerShell 5.1 与 PowerShell 7）。

.DESCRIPTION
    统一通过绕过代理的 GET http://127.0.0.1:<Port>/api/ping 探测本机面板：
      * 未运行：以隐藏窗口后台启动 node server.mjs，标准输出/错误落盘到仓库根目录
        .panel-launcher-<Port>.log，等待探活就绪后按需打开浏览器；
      * 已运行：调用 POST /api/system/shutdown 优雅关闭，超时或失败时按 PID 树兜底清理。
    运行期 PID 元数据保存于仓库根目录 .panel-runtime-<Port>.json。

.PARAMETER Action
    操作模式：
      * toggle（默认，向后兼容）：未运行则启动并打开浏览器；已运行则按 activeCount 确认后优雅关闭。
      * start（幂等启动）：已运行则直接打开浏览器并退出码 0，不重复拉起 node；未运行则启动并等待探活就绪。
      * stop：未运行则提示后退出码 0；已运行则优雅关闭，超时按 PID 树兜底清理。
      * restart：已运行则先关闭并等待端口释放，再启动新实例并等待探活就绪。

.PARAMETER Port
    面板监听端口，默认 3842。

.PARAMETER NoBrowser
    启动成功后不自动打开浏览器。

.PARAMETER Force
    存在活跃流水线/任务时跳过二次确认，直接优雅关闭。

.PARAMETER Quiet
    静默模式：抑制桌面弹窗通知，便于自动化脚本与测试调用。
#>
[CmdletBinding()]
param(
    [ValidateSet('toggle', 'start', 'stop', 'restart')]
    [string]$Action = 'toggle',
    [int]$Port = 3842,
    [switch]$NoBrowser,
    [switch]$Force,
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

function Get-RuntimeMetaPath {
    param([int]$Port)

    return (Join-Path -Path $PSScriptRoot -ChildPath ('.panel-runtime-{0}.json' -f $Port))
}

function Get-LauncherLogPath {
    param([int]$Port)

    return (Join-Path -Path $PSScriptRoot -ChildPath ('.panel-launcher-{0}.log' -f $Port))
}

function Read-RuntimeMeta {
    param([int]$Port)

    $path = Get-RuntimeMetaPath -Port $Port
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        return $null
    }
    try {
        $raw = Get-Content -LiteralPath $path -Raw -ErrorAction Stop
        if ([string]::IsNullOrWhiteSpace($raw)) {
            return $null
        }
        return ($raw | ConvertFrom-Json -ErrorAction Stop)
    } catch {
        return $null
    }
}

function Write-RuntimeMeta {
    param(
        [int]$Port,
        [int]$ProcessId,
        [object]$StartedAt = $null
    )

    if ($ProcessId -le 0) {
        return
    }
    # PowerShell 7 的 ConvertFrom-Json 会把 ISO 时间字符串转成 DateTime；
    # 若直接按字符串拼接会写成当前区域格式（如 12/03/2026 09:03:42），
    # 这里统一还原成 server.mjs 使用的 ISO UTC 格式。
    if ($StartedAt -is [datetime]) {
        $StartedAt = ([datetime]$StartedAt).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    } elseif ([string]::IsNullOrWhiteSpace([string]$StartedAt)) {
        $StartedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    } else {
        $StartedAt = [string]$StartedAt
    }
    $payload = [ordered]@{
        pid       = $ProcessId
        port      = $Port
        startedAt = $StartedAt
    }
    $path = Get-RuntimeMetaPath -Port $Port
    try {
        # 必须写无 BOM 的 UTF-8：server.mjs 用 JSON.parse 读取该文件，BOM 会导致解析失败。
        $json = ($payload | ConvertTo-Json -Compress) + [Environment]::NewLine
        [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        Write-Host "警告：无法写入运行期 PID 文件 $path：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

function Remove-RuntimeMeta {
    param([int]$Port)

    $path = Get-RuntimeMetaPath -Port $Port
    try {
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            Remove-Item -LiteralPath $path -Force -ErrorAction Stop
        }
    } catch {
        Write-Host "警告：无法删除运行期 PID 文件 $path：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

function Invoke-LocalJsonRequest {
    <#
        访问本机面板接口，并绕过 HTTP_PROXY / HTTPS_PROXY / 系统代理。
        PowerShell 7+ 直接使用 -NoProxy；Windows PowerShell 5.1 没有该参数，
        改为挂载一个空地址的 System.Net.WebProxy，使 WebRequest 不走任何代理。
    #>
    param(
        [int]$Port,
        [string]$Path = '/api/ping',
        [ValidateSet('GET', 'POST')]
        [string]$Method = 'GET',
        [string]$Body = $null,
        [int]$TimeoutSec = 5
    )

    $uri = 'http://127.0.0.1:{0}{1}' -f $Port, $Path
    $requestParams = @{
        Uri         = $uri
        Method      = $Method
        TimeoutSec  = $TimeoutSec
        ErrorAction = 'Stop'
    }
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        $requestParams['NoProxy'] = $true
    } else {
        $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
        $session.Proxy = New-Object System.Net.WebProxy
        $requestParams['WebSession'] = $session
    }
    # [string] 类型的未绑定参数在 PowerShell 中默认为空字符串而非 $null；
    # Windows PowerShell 5.1 对带空 Body 的 GET 会抛 "Cannot send a content-body with this verb-type"，
    # 因此这里必须用 IsNullOrEmpty 判断，只有真实传入 Body 时才附带 ContentType/Body。
    if (-not [string]::IsNullOrEmpty($Body)) {
        $requestParams['ContentType'] = 'application/json'
        $requestParams['Body'] = $Body
    }
    return (Invoke-RestMethod @requestParams)
}

function Invoke-PingProbe {
    param(
        [int]$Port,
        [int]$TimeoutSec = 2
    )

    try {
        $ping = Invoke-LocalJsonRequest -Port $Port -Path '/api/ping' -Method Get -TimeoutSec $TimeoutSec
        if ($null -eq $ping -or $ping.ok -ne $true) {
            return $null
        }
        return $ping
    } catch {
        return $null
    }
}

function Get-PanelProbe {
    param(
        [int]$Port
    )

    $ping = Invoke-PingProbe -Port $Port -TimeoutSec 2
    if ($null -ne $ping) {
        return [pscustomobject]@{ Ping = $ping; PortOpen = $true }
    }

    $portOpen = Test-TcpPortOpen -Port $Port
    if ($portOpen) {
        # 端口已监听但首次探活失败：面板可能正忙，给一次更长的等待窗口。
        $ping = Invoke-PingProbe -Port $Port -TimeoutSec 5
        if ($null -ne $ping) {
            return [pscustomobject]@{ Ping = $ping; PortOpen = $true }
        }
    }
    return [pscustomobject]@{ Ping = $null; PortOpen = $portOpen }
}

function Test-TcpPortOpen {
    param(
        [int]$Port,
        [int]$TimeoutMilliseconds = 250
    )

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne($TimeoutMilliseconds)) {
            return $false
        }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        try { $client.Close() } catch { }
    }
}

function Test-ProcessAlive {
    param([int]$ProcessId)

    if ($ProcessId -le 0) {
        return $false
    }
    return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

function Get-LauncherLogTail {
    param(
        [string]$Path,
        [int]$LineCount = 20
    )

    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return ''
    }
    try {
        $lines = @(Get-Content -LiteralPath $Path -Tail $LineCount -ErrorAction Stop)
        $meaningful = @($lines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        return ($meaningful -join [Environment]::NewLine)
    } catch {
        return ''
    }
}

function Show-StatusNotice {
    param(
        [string]$Message,
        [ValidateSet('Info', 'Error')]
        [string]$Kind = 'Info',
        [switch]$Quiet
    )

    if ($Quiet) {
        return
    }
    $icon = 64
    $seconds = 4
    if ($Kind -eq 'Error') {
        $icon = 16
        $seconds = 8
    }
    try {
        # WScript.Shell.Popup 会自动消失，避免无交互桌面下 MessageBox 永久阻塞。
        $shell = New-Object -ComObject WScript.Shell
        try {
            $shell.Popup($Message, $seconds, 'Req Pipeline Studio', $icon) | Out-Null
        } finally {
            try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
        }
        return
    } catch {
        Write-Host $Message
    }
}

function Write-LaunchFailure {
    param(
        [string]$Message,
        [string]$LogPath,
        [string]$LogTail,
        [switch]$Quiet
    )

    $lines = @($Message)
    if (-not [string]::IsNullOrWhiteSpace($LogPath)) {
        $lines += "启动日志：$LogPath"
    }
    if (-not [string]::IsNullOrWhiteSpace($LogTail)) {
        $lines += '日志末尾（最近输出）：'
        $lines += $LogTail
    }
    $full = $lines -join [Environment]::NewLine
    Write-Host $full -ForegroundColor Red
    Show-StatusNotice -Message $full -Kind Error -Quiet:$Quiet
}

function Confirm-ActiveShutdown {
    param(
        [int]$ActiveCount,
        [switch]$Quiet
    )

    $text = "当前有 $ActiveCount 个活跃流水线/任务正在运行，确认优雅关闭 Req Pipeline Studio 吗？"
    if ($Quiet) {
        # 自动化场景不弹窗、不读取交互输入；无 -Force 时默认取消关闭。
        Write-Host $text -ForegroundColor Yellow
        Write-Host '已取消关闭（Quiet 模式需配合 -Force 才能在有活跃任务时关闭）。' -ForegroundColor Yellow
        return $false
    }

    $isInteractive = $true
    try { $isInteractive = [Environment]::UserInteractive } catch { $isInteractive = $true }
    if ($isInteractive) {
        try {
            Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
            $result = [System.Windows.Forms.MessageBox]::Show(
                $text,
                'Req Pipeline Studio',
                [System.Windows.Forms.MessageBoxButtons]::YesNo,
                [System.Windows.Forms.MessageBoxIcon]::Warning,
                [System.Windows.Forms.MessageBoxDefaultButton]::Button2
            )
            return ($result -eq [System.Windows.Forms.DialogResult]::Yes)
        } catch {
            # 无 GUI 环境回退到控制台询问。
        }
    }

    try {
        $answer = Read-Host "$text [y/N]"
        return ($answer -match '^(y|yes|是)$')
    } catch {
        return $false
    }
}

function Stop-ProcessTreeFallback {
    param([int]$ProcessId)

    if ($ProcessId -le 0 -or -not (Test-ProcessAlive -ProcessId $ProcessId)) {
        return
    }
    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    if (Test-Path -LiteralPath $taskkill -PathType Leaf) {
        try {
            & $taskkill /PID $ProcessId /T /F 2>$null | Out-Null
        } catch {
        }
    }
    for ($i = 0; $i -lt 30; $i++) {
        if (-not (Test-ProcessAlive -ProcessId $ProcessId)) {
            break
        }
        Start-Sleep -Milliseconds 100
    }
    if (Test-ProcessAlive -ProcessId $ProcessId) {
        try { Stop-Process -Id $ProcessId -Force -ErrorAction Stop } catch { }
    }
}

function Start-PanelService {
    param(
        [int]$Port,
        [switch]$NoBrowser,
        [switch]$Quiet
    )

    $logPath = Get-LauncherLogPath -Port $Port

    $staleMeta = Read-RuntimeMeta -Port $Port
    if ($null -ne $staleMeta) {
        $stalePid = 0
        try { $stalePid = [int]$staleMeta.pid } catch { $stalePid = 0 }
        if ($stalePid -gt 0 -and -not (Test-ProcessAlive -ProcessId $stalePid)) {
            Remove-RuntimeMeta -Port $Port
        }
    }

    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $nodeCommand) {
        return [pscustomobject]@{
            Ok      = $false
            Message = 'Req Pipeline Studio 启动失败：未找到 node 可执行文件，请确认已安装 Node.js 并加入 PATH。'
            LogPath = $logPath
            LogTail = ''
        }
    }
    $nodePath = $nodeCommand.Path
    if ([string]::IsNullOrWhiteSpace($nodePath)) {
        $nodePath = $nodeCommand.Source
    }

    try {
        if (Test-Path -LiteralPath $logPath -PathType Leaf) {
            Remove-Item -LiteralPath $logPath -Force -ErrorAction Stop
        }
    } catch {
        # 删除失败不阻塞启动：cmd 的 > 重定向会在启动时截断日志。
    }

    # Windows PowerShell 的 Start-Process 不允许 stdout 与 stderr 重定向到同一个文件，
    # 这里通过 cmd.exe /c 的 "> log 2>&1" 把两路输出合并到同一个启动日志。
    $quotedNode = '"' + $nodePath + '"'
    $quotedLog = '"' + $logPath + '"'
    $commandLine = '/d /s /c "' + $quotedNode + ' "server.mjs" > ' + $quotedLog + ' 2>&1"'

    $launcher = $null
    $startError = ''
    $previousPortEnv = $env:PIPELINE_PANEL_PORT
    try {
        $env:PIPELINE_PANEL_PORT = [string]$Port
        $launcher = Start-Process -FilePath $env:ComSpec -ArgumentList $commandLine -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -ErrorAction Stop
    } catch {
        $startError = $_.Exception.Message
    } finally {
        if ($null -eq $previousPortEnv) {
            Remove-Item Env:\PIPELINE_PANEL_PORT -ErrorAction SilentlyContinue
        } else {
            $env:PIPELINE_PANEL_PORT = $previousPortEnv
        }
    }

    if ($null -eq $launcher) {
        return [pscustomobject]@{
            Ok      = $false
            Message = "Req Pipeline Studio 启动失败：无法启动 node server.mjs（$startError）。"
            LogPath = $logPath
            LogTail = (Get-LauncherLogTail -Path $logPath -LineCount 20)
        }
    }

    # /api/ping 为纯内存态接口，正常应在毫秒级返回；15 秒用于覆盖冷启动与磁盘抖动。
    $deadline = (Get-Date).AddSeconds(15)
    $ping = $null
    $childExited = $false
    while ((Get-Date) -lt $deadline) {
        $ping = Invoke-PingProbe -Port $Port -TimeoutSec 2
        if ($null -ne $ping) {
            break
        }
        try { $childExited = $launcher.HasExited } catch { $childExited = $false }
        if ($childExited) {
            break
        }
        Start-Sleep -Milliseconds 250
    }

    if ($null -eq $ping) {
        $detail = '15 秒内未完成 /api/ping 探活'
        if ($childExited) {
            $childExitCode = 'unknown'
            try { $childExitCode = $launcher.ExitCode } catch { }
            $detail = "node 启动进程提前退出（退出码 $childExitCode，端口 $Port 可能已被占用）"
        }
        $logTail = Get-LauncherLogTail -Path $logPath -LineCount 20
        Stop-ProcessTreeFallback -ProcessId $launcher.Id
        Remove-RuntimeMeta -Port $Port
        return [pscustomobject]@{
            Ok      = $false
            Message = "Req Pipeline Studio 启动失败：$detail。"
            LogPath = $logPath
            LogTail = $logTail
        }
    }

    $serverPid = 0
    try { $serverPid = [int]$ping.pid } catch { $serverPid = 0 }
    if ($serverPid -le 0) {
        $serverPid = $launcher.Id
    }
    $startedAt = $null
    if ($null -ne $ping.startedAt) {
        $startedAt = $ping.startedAt
    }
    Write-RuntimeMeta -Port $Port -ProcessId $serverPid -StartedAt $startedAt

    $url = "http://127.0.0.1:$Port"
    if (-not $NoBrowser) {
        try {
            Start-Process -FilePath $url | Out-Null
        } catch {
            Write-Host "警告：无法自动打开浏览器：$($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    $message = "Req Pipeline Studio 已启动：$url（PID $serverPid）；启动日志：$logPath"
    Write-Host $message -ForegroundColor Green
    Show-StatusNotice -Message $message -Kind Info -Quiet:$Quiet
    return [pscustomobject]@{
        Ok      = $true
        Message = $message
        LogPath = $logPath
        LogTail = ''
        Ping    = $ping
    }
}

function Stop-PanelService {
    param(
        [int]$Port,
        [object]$Ping = $null,
        [switch]$Quiet
    )

    $serverPid = 0
    if ($null -ne $Ping) {
        try { $serverPid = [int]$Ping.pid } catch { $serverPid = 0 }
    }

    $shutdownError = ''
    try {
        $response = Invoke-LocalJsonRequest -Port $Port -Path '/api/system/shutdown' -Method Post -Body '{}' -TimeoutSec 5
        if ($null -ne $response -and $null -ne $response.pid) {
            try { $serverPid = [int]$response.pid } catch { }
        }
    } catch {
        $shutdownError = $_.Exception.Message
        Write-Host "警告：HTTP 关停请求失败（$shutdownError），将按 PID 兜底清理。" -ForegroundColor Yellow
    }

    # 最多等待 10 秒，用 /api/ping 判断服务是否仍存活；连接被拒绝会立即返回。
    $deadline = (Get-Date).AddSeconds(10)
    $stopped = $false
    while ((Get-Date) -lt $deadline) {
        $probe = Invoke-PingProbe -Port $Port -TimeoutSec 1
        if ($null -eq $probe) {
            $stopped = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }

    if ($stopped) {
        # 服务已停止后确认监听端口确实释放，避免 restart 立刻撞上 TIME_WAIT/未退出句柄。
        $portDeadline = (Get-Date).AddSeconds(2)
        while ((Get-Date) -lt $portDeadline) {
            if (-not (Test-TcpPortOpen -Port $Port)) {
                break
            }
            Start-Sleep -Milliseconds 100
        }
    }

    if (-not $stopped) {
        $fallbackPid = $serverPid
        if ($fallbackPid -le 0) {
            $fallbackMeta = Read-RuntimeMeta -Port $Port
            if ($null -ne $fallbackMeta) {
                try { $fallbackPid = [int]$fallbackMeta.pid } catch { $fallbackPid = 0 }
            }
        }
        if ($fallbackPid -gt 0) {
            Write-Host "服务未在 10 秒内退出，按 PID $fallbackPid 强制清理进程树。" -ForegroundColor Yellow
            Stop-ProcessTreeFallback -ProcessId $fallbackPid
            $killDeadline = (Get-Date).AddSeconds(3)
            while ((Get-Date) -lt $killDeadline) {
                if (-not (Test-TcpPortOpen -Port $Port)) {
                    break
                }
                Start-Sleep -Milliseconds 100
            }
        }
    }

    Remove-RuntimeMeta -Port $Port

    $released = -not (Test-TcpPortOpen -Port $Port)
    if (-not $released) {
        Write-Host "警告：端口 $Port 仍被其他进程占用，请手动确认。" -ForegroundColor Yellow
    }
    return $released
}

function Open-PanelBrowser {
    param([string]$Url)

    try {
        Start-Process -FilePath $Url | Out-Null
    } catch {
        Write-Host "警告：无法自动打开浏览器：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

$probe = Get-PanelProbe -Port $Port
$running = ($null -ne $probe.Ping)

if ($Action -eq 'stop') {
    if (-not $running) {
        Write-Host "Req Pipeline Studio 未在端口 $Port 运行，无需关闭。" -ForegroundColor Yellow
        exit 0
    }
    $released = Stop-PanelService -Port $Port -Ping $probe.Ping -Quiet:$Quiet
    if (-not $released) {
        Write-LaunchFailure -Message "Req Pipeline Studio 关闭失败：端口 $Port 在超时后仍被占用。" -LogPath (Get-LauncherLogPath -Port $Port) -LogTail '' -Quiet:$Quiet
        exit 1
    }
    $message = "Req Pipeline Studio 已关闭（端口 $Port）。"
    Write-Host $message -ForegroundColor Green
    Show-StatusNotice -Message $message -Kind Info -Quiet:$Quiet
    exit 0
}

if ($running) {
    if ($Action -eq 'start') {
        $url = "http://127.0.0.1:$Port"
        $serverPid = 0
        try { $serverPid = [int]$probe.Ping.pid } catch { $serverPid = 0 }
        if (-not $NoBrowser) {
            Open-PanelBrowser -Url $url
        }
        Write-Host "Req Pipeline Studio 已在运行：$url（PID $serverPid），无需重复启动。" -ForegroundColor Green
        exit 0
    }

    if ($Action -eq 'toggle') {
        $activeCount = 0
        try {
            if ($null -ne $probe.Ping.activeCount) {
                $activeCount = [int]$probe.Ping.activeCount
            }
        } catch {
            $activeCount = 0
        }
        if ($activeCount -gt 0 -and -not $Force) {
            if (-not (Confirm-ActiveShutdown -ActiveCount $activeCount -Quiet:$Quiet)) {
                Write-Host '已取消关闭，Req Pipeline Studio 继续运行。' -ForegroundColor Yellow
                exit 0
            }
        }
        $released = Stop-PanelService -Port $Port -Ping $probe.Ping -Quiet:$Quiet
        if (-not $released) {
            Write-LaunchFailure -Message "Req Pipeline Studio 关闭失败：端口 $Port 在超时后仍被占用。" -LogPath (Get-LauncherLogPath -Port $Port) -LogTail '' -Quiet:$Quiet
            exit 1
        }
        $message = "Req Pipeline Studio 已关闭（端口 $Port）。"
        Write-Host $message -ForegroundColor Green
        Show-StatusNotice -Message $message -Kind Info -Quiet:$Quiet
        exit 0
    }

    # restart：先关闭旧实例并等待端口释放，再落到下面的启动流程。
    $null = Stop-PanelService -Port $Port -Ping $probe.Ping -Quiet:$Quiet
}

if (-not $running -and $probe.PortOpen) {
    $logPath = Get-LauncherLogPath -Port $Port
    $message = "Req Pipeline Studio 启动失败：端口 $Port 已被其他进程占用，且 /api/ping 无有效响应；未重复启动 node。请执行 netstat -ano | findstr :$Port 检查占用进程。"
    Write-LaunchFailure -Message $message -LogPath $logPath -LogTail '' -Quiet:$Quiet
    exit 1
}

$result = Start-PanelService -Port $Port -NoBrowser:$NoBrowser -Quiet:$Quiet
if (-not $result.Ok) {
    Write-LaunchFailure -Message $result.Message -LogPath $result.LogPath -LogTail $result.LogTail -Quiet:$Quiet
    exit 1
}
exit 0
