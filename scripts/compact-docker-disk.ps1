# Shrinks Docker Desktop's data disk (docker_data.vhdx) so space freed by
# `docker builder prune` / `docker image prune` is returned to C:.
# Run from an elevated PowerShell (Run as administrator):
#   powershell -ExecutionPolicy Bypass -File ".\scripts\compact-docker-disk.ps1"

$ErrorActionPreference = 'Stop'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Run this script from PowerShell opened with "Run as administrator".' }

$vhdx = Join-Path $env:LOCALAPPDATA 'Docker\wsl\disk\docker_data.vhdx'
if (-not (Test-Path $vhdx)) { throw "Docker data disk not found: $vhdx" }

$before = (Get-Item $vhdx).Length
Write-Host ("Before: {0:N2} GB  (C: free {1:N2} GB)" -f ($before / 1GB), ((Get-PSDrive C).Free / 1GB))

Write-Host 'Stopping Docker Desktop and WSL...'
Get-Process | Where-Object { $_.Name -match '^(Docker Desktop|com\.docker\..*|docker)$' } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep 3
wsl --shutdown
Start-Sleep 5

Write-Host 'Compacting (can take several minutes)...'
$dp = Join-Path $env:TEMP 'compact-docker-disk.txt'
@"
select vdisk file="$vhdx"
attach vdisk readonly
compact vdisk
detach vdisk
exit
"@ | Set-Content -Path $dp -Encoding ascii
diskpart /s $dp
Remove-Item $dp -ErrorAction SilentlyContinue

$after = (Get-Item $vhdx).Length
Write-Host ("After:  {0:N2} GB  (freed {1:N2} GB, C: free {2:N2} GB)" -f ($after / 1GB), (($before - $after) / 1GB), ((Get-PSDrive C).Free / 1GB))

Write-Host 'Restarting Docker Desktop...'
Start-Process (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe')
