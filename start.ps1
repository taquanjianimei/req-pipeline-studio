<#
.SYNOPSIS
    Req Pipeline Studio 启动入口（兼容 Windows PowerShell 5.1 与 PowerShell 7）。

.DESCRIPTION
    默认以幂等方式启动面板：
      1. 先通过绕过代理的 GET /api/ping 探测端口上是否已有面板实例；
      2. 已运行则直接打开浏览器并返回退出码 0，不重复拉起 node；
      3. 未运行则委托 toggle.ps1 -Action start，由后台隐藏窗口启动 node server.mjs，
         启动日志写入仓库根目录 .panel-launcher-<Port>.log。

    传入 -Foreground 时保留原前台行为：在当前终端运行 node server.mjs，并异步等待
    /api/ping 就绪后打开浏览器。

.PARAMETER Port
    面板监听端口，默认 3842。

.PARAMETER NoBrowser
    启动后不自动打开浏览器。

.PARAMETER Foreground
    前台运行 node server.mjs（默认后台幂等启动）。
#>
[CmdletBinding()]
param(
    [int]$Port = 3842,
    [switch]$NoBrowser,
    [switch]$Foreground
)

$ErrorActionPreference = 'Stop'

$repoDir = $PSScriptRoot
$url = "http://127.0.0.1:$Port"
$launcherLogPath = Join-Path -Path $repoDir -ChildPath ('.panel-launcher-{0}.log' -f $Port)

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

function Invoke-LocalPanelRequest {
    param([string]$Path, [int]$TimeoutSec)

    $uri = 'http://127.0.0.1:{0}{1}' -f $Port, $Path
    $requestParams = @{
        Uri         = $uri
        Method      = 'Get'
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
    return (Invoke-RestMethod @requestParams)
}

function Invoke-PingProbe {
    param([int]$TimeoutSec = 2)

    try {
        $ping = Invoke-LocalPanelRequest -Path '/api/ping' -TimeoutSec $TimeoutSec
        if ($null -eq $ping -or $ping.ok -ne $true) {
            return $null
        }
        return $ping
    } catch {
        return $null
    }
}

function Get-CurrentPowerShellPath {
    $candidates = @()
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        $candidates += (Join-Path $PSHOME 'pwsh.exe')
    } else {
        $candidates += (Join-Path $PSHOME 'powershell.exe')
    }
    $candidates += (Join-Path $PSHOME 'pwsh.exe')
    $candidates += (Join-Path $PSHOME 'powershell.exe')
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }
    try {
        $current = Get-Process -Id $PID -ErrorAction Stop
        if (-not [string]::IsNullOrWhiteSpace($current.Path)) {
            return $current.Path
        }
    } catch {
    }
    return $null
}

function Open-PanelBrowser {
    try {
        Start-Process -FilePath $url | Out-Null
    } catch {
        Write-Host "警告：无法自动打开浏览器：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

function Start-BrowserWhenReady {
    # 后台作业中不能用 -NoProxy（5.1 不支持），直接使用 Proxy=$null 的 HttpWebRequest。
    Start-Job -ScriptBlock {
        param($TargetPort, $TargetUrl)

        $deadline = (Get-Date).AddSeconds(30)
        while ((Get-Date) -lt $deadline) {
            try {
                $request = [System.Net.HttpWebRequest]::Create(('http://127.0.0.1:{0}/api/ping' -f $TargetPort))
                $request.Proxy = $null
                $request.Timeout = 1500
                $response = $request.GetResponse()
                try {
                    $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
                    try {
                        $body = $reader.ReadToEnd()
                    } finally {
                        $reader.Dispose()
                    }
                } finally {
                    $response.Close()
                }
                if ($body -match '"ok"\s*:\s*true') {
                    Start-Process $TargetUrl
                    break
                }
            } catch {
            }
            Start-Sleep -Milliseconds 400
        }
    } -ArgumentList $Port, $url | Out-Null
}

$ping = Invoke-PingProbe -TimeoutSec 2
if ($null -eq $ping -and (Test-TcpPortOpen -Port $Port)) {
    # 端口已监听但首次探活失败：面板可能正忙，给一次更长的等待窗口。
    $ping = Invoke-PingProbe -TimeoutSec 5
}

if ($null -ne $ping) {
    $serverPid = 0
    try { $serverPid = [int]$ping.pid } catch { $serverPid = 0 }
    if (-not $NoBrowser) {
        Open-PanelBrowser
    }
    Write-Host "Req Pipeline Studio 已在运行：$url（PID $serverPid），无需重复启动。" -ForegroundColor Green
    exit 0
}

if (Test-TcpPortOpen -Port $Port) {
    Write-Host "Req Pipeline Studio 启动失败：端口 $Port 已被其他进程占用，且 /api/ping 无有效响应。" -ForegroundColor Red
    Write-Host "请执行 netstat -ano | findstr :$Port 检查占用进程；启动日志：$launcherLogPath" -ForegroundColor Yellow
    exit 1
}

if ($Foreground) {
    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $nodeCommand) {
        Write-Host 'Req Pipeline Studio 启动失败：未找到 node 可执行文件，请确认已安装 Node.js 并加入 PATH。' -ForegroundColor Red
        exit 1
    }
    $nodePath = $nodeCommand.Path
    if ([string]::IsNullOrWhiteSpace($nodePath)) {
        $nodePath = $nodeCommand.Source
    }

    $env:PIPELINE_PANEL_PORT = [string]$Port
    if (-not $NoBrowser) {
        Start-BrowserWhenReady
    }
    Write-Host "正在前台启动 Req Pipeline Studio：$url ..." -ForegroundColor Cyan
    & $nodePath (Join-Path $repoDir 'server.mjs')
    $exitCode = $LASTEXITCODE
    if ($null -eq $exitCode) {
        $exitCode = 0
    }
    Write-Host "Req Pipeline Studio 前台进程已退出（退出码 $exitCode）。" -ForegroundColor Yellow
    exit $exitCode
}

$togglePath = Join-Path -Path $repoDir -ChildPath 'toggle.ps1'
if (-not (Test-Path -LiteralPath $togglePath -PathType Leaf)) {
    Write-Host "Req Pipeline Studio 启动失败：未找到 $togglePath" -ForegroundColor Red
    exit 1
}

$interpreter = Get-CurrentPowerShellPath
if ([string]::IsNullOrWhiteSpace($interpreter)) {
    Write-Host 'Req Pipeline Studio 启动失败：无法确定当前 PowerShell 解释器路径。' -ForegroundColor Red
    exit 1
}

$toggleArguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $togglePath, '-Action', 'start', '-Port', [string]$Port, '-Quiet')
if ($NoBrowser) {
    $toggleArguments += '-NoBrowser'
}
& $interpreter @toggleArguments
exit $LASTEXITCODE
