$ErrorActionPreference = "Stop"

$TaskName = "AntigravityGateway"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$StartScript = Join-Path $PSScriptRoot "start-gateway.ps1"
$LaunchScript = Join-Path $PSScriptRoot "launch-hidden.vbs"

if (-not (Test-Path $StartScript)) {
    throw "Start script not found: $StartScript"
}

if (-not (Test-Path $LaunchScript)) {
    throw "Hidden launcher not found: $LaunchScript"
}

$CurrentUser = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }

# wscript.exe + launch-hidden.vbs keeps the window invisible even when Windows
# Terminal is the default terminal host on Windows 11.
$Action = New-ScheduledTaskAction `
    -Execute "wscript.exe" `
    -Argument "//B //NoLogo `"$LaunchScript`"" `
    -WorkingDirectory $RepoRoot

$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
$Trigger.Delay = "PT10S"

$Principal = New-ScheduledTaskPrincipal `
    -UserId $CurrentUser `
    -LogonType Interactive `
    -RunLevel Limited

$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 0) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Principal $Principal `
    -Settings $Settings `
    -Description "Antigravity Multi-Channel Gateway" `
    -Force | Out-Null

Write-Host "Registered scheduled task '$TaskName' for $CurrentUser (AtLogOn +10s, hidden wscript launcher, restart on failure)."
Write-Host "To start now: Start-ScheduledTask -TaskName '$TaskName'"
