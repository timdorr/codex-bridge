$ErrorActionPreference = 'Stop'
$name = 'Codex Bridge'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
  throw "Task already exists: $name"
}

# Keep wsl.exe in the foreground of a hidden window and pass failures back to Task Scheduler.
$launch = 'wsl.exe -d Ubuntu -u timdorr --cd /home/timdorr/src/timdorr/codex-bridge --exec /usr/bin/env ' +
  'PATH=/home/timdorr/.local/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin ' +
  '/home/linuxbrew/.linuxbrew/bin/mise run up --wait'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "& ' + $launch + '; exit $LASTEXITCODE"'
$action = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument $arguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -RunLevel Limited -LogonType Interactive
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description 'Run the local Codex MCP bridge and tunnel in WSL after foreground sessions exit.'
Start-ScheduledTask -TaskName $name
