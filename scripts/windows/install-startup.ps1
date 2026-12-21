# Creates or updates the task that runs trader.ps1 whenever the current user signs in to Windows,
# and every 5 minutes after that if it is not running (a running copy is left alone). Idle or not.
# Needs no administrator rights. Build first: npm run build
# conhost --headless gives the script a console without a window: a console window (in Windows 11 often a
# Windows Terminal tab) would end the trader when someone closes it.
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot)
if (-not (Test-Path "$repo\dist\main.js")) { throw 'dist/main.js is missing: run npm run build first' }
$me = "$env:USERDOMAIN\$env:USERNAME"
$task = @{
  TaskName  = 'UpstoxAlgoTraderPaper'
  Action    = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless `"$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -ExecutionPolicy RemoteSigned -File `"$PSScriptRoot\trader.ps1`"" -WorkingDirectory $repo
  Trigger   = @((New-ScheduledTaskTrigger -AtLogOn -User $me), (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5)))
  Settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable -DontStopOnIdleEnd
  Principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
}
Register-ScheduledTask @task -Force | Out-Null
"Task $($task.TaskName) runs $PSScriptRoot\trader.ps1 at sign-in"
