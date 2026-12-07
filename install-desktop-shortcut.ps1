<#
.SYNOPSIS
    在当前用户桌面创建 Req Pipeline Studio 一键启停快捷方式。

.DESCRIPTION
    解析可用的 PowerShell 解释器（优先 pwsh.exe，回退 powershell.exe），通过 WScript.Shell COM
    在指定目录创建 <ShortcutName>.lnk，指向仓库根目录的 toggle.ps1，并以隐藏窗口方式启动，
    避免黑色终端常驻。

.PARAMETER Port
    面板监听端口，默认 3842；非默认端口会附加到快捷方式参数中。

.PARAMETER ShortcutName
    快捷方式名称（不含 .lnk 扩展名），默认 "Req Pipeline Studio"。

.PARAMETER DesktopDir
    快捷方式输出目录，默认当前用户桌面；测试时可传入临时目录避免污染真实桌面。

.PARAMETER Action
    快捷方式触发的 toggle.ps1 动作，支持 start（默认，幂等启动）与 toggle（一键启停）。
#>
[CmdletBinding()]
param(
    [int]$Port = 3842,
    [string]$ShortcutName = 'Req Pipeline Studio',
    [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
    [ValidateSet('start', 'toggle')]
    [string]$Action = 'start'
)

$ErrorActionPreference = 'Stop'

function Resolve-Interpreter {
    $pwshCommand = Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $pwshCommand) {
        $pwshPath = $pwshCommand.Path
        if ([string]::IsNullOrWhiteSpace($pwshPath)) {
            $pwshPath = $pwshCommand.Source
        }
        if (-not [string]::IsNullOrWhiteSpace($pwshPath)) {
            return $pwshPath
        }
    }

    $powershellCommand = Get-Command powershell.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $powershellCommand) {
        $powershellPath = $powershellCommand.Path
        if ([string]::IsNullOrWhiteSpace($powershellPath)) {
            $powershellPath = $powershellCommand.Source
        }
        if (-not [string]::IsNullOrWhiteSpace($powershellPath)) {
            return $powershellPath
        }
    }

    return $null
}

$interpreter = Resolve-Interpreter
if ([string]::IsNullOrWhiteSpace($interpreter)) {
    throw '无法找到可用的 PowerShell 解释器（pwsh.exe / powershell.exe）。'
}

$repoDir = $PSScriptRoot
$togglePath = Join-Path -Path $repoDir -ChildPath 'toggle.ps1'
if (-not (Test-Path -LiteralPath $togglePath -PathType Leaf)) {
    throw "未找到 toggle.ps1：$togglePath"
}

if ([string]::IsNullOrWhiteSpace($DesktopDir)) {
    $DesktopDir = [Environment]::GetFolderPath('Desktop')
}
if ([string]::IsNullOrWhiteSpace($DesktopDir)) {
    throw '无法解析桌面目录，请通过 -DesktopDir 显式指定。'
}
if (-not (Test-Path -LiteralPath $DesktopDir -PathType Container)) {
    New-Item -ItemType Directory -Path $DesktopDir -Force | Out-Null
}

$arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $togglePath + '" -Action ' + $Action
if ($Port -ne 3842) {
    $arguments += " -Port $Port"
}

$shortcutPath = Join-Path -Path $DesktopDir -ChildPath ($ShortcutName + '.lnk')

$shell = New-Object -ComObject WScript.Shell
try {
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $interpreter
    $shortcut.Arguments = $arguments
    $shortcut.WorkingDirectory = $repoDir
    $shortcut.WindowStyle = 7
    $shortcut.Description = 'Req Pipeline Studio 一键启停'
    $shortcut.Save()
} finally {
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
}

$shortcutJson = [ordered]@{
    shortcutPath     = $shortcutPath
    targetPath       = $interpreter
    arguments        = $arguments
    workingDirectory = $repoDir
    action           = $Action
    port             = $Port
    shortcutName     = $ShortcutName
} | ConvertTo-Json -Compress

Write-Host "SHORTCUT_CREATED: $shortcutPath" -ForegroundColor Green
Write-Host "SHORTCUT_JSON: $shortcutJson" -ForegroundColor Green
Write-Host "  TargetPath       : $interpreter"
Write-Host "  Arguments        : $arguments"
Write-Host "  WorkingDirectory : $repoDir"
Write-Host "  Action           : $Action"
Write-Host "  WindowStyle      : 7"
Write-Host "  Description      : Req Pipeline Studio 一键启停"
