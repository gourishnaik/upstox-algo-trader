# Creates or updates the task that runs trader.ps1 whenever the current user signs in to Windows.
# Needs no administrator rights. Build first: npm run build
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot)
if (-not (Test-Path "$repo\dist\main.js")) { throw 'dist/main.js is missing: run npm run build first' }
$me = "$env:USERDOMAIN\$env:USERNAME"
$task = @{
  TaskName  = 'UpstoxAlgoTraderPaper'
  Action    = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File `"$PSScriptRoot\trader.ps1`"" -WorkingDirectory $repo
  Trigger   = New-ScheduledTaskTrigger -AtLogOn -User $me
  Settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable
  Principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
}
Register-ScheduledTask @task -Force | Out-Null
"Task $($task.TaskName) runs $PSScriptRoot\trader.ps1 at sign-in"
