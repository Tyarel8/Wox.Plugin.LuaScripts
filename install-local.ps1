# install-local.ps1 -- swap the freshly packaged plugin into ~/.wox and
# restart Wox. Run via `make install-local` (after `make package`), or
# directly: powershell -NoProfile -ExecutionPolicy Bypass -File install-local.ps1
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$meta = Get-Content (Join-Path $root 'plugin.json') -Raw | ConvertFrom-Json
$package = Join-Path $root 'wox.plugin.luascripts.wox'
$plugins = Join-Path $env:USERPROFILE '.wox/wox-user/plugins'
$stage = Join-Path $root 'install-staging'

if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force $stage | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($package, $stage)

# Stop Wox (supervisor first so it cannot respawn the main process),
# then the node plugin hosts it spawned.
$procs = Get-CimInstance Win32_Process -Filter "Name='wox-windows-amd64.exe' OR Name='node.exe'"
$sup = $procs | Where-Object { $_.CommandLine -match '--supervisor --supervisor-wait-parent' }
$main = $procs | Where-Object { $_.Name -eq 'wox-windows-amd64.exe' -and $_.ProcessId -ne $sup.ProcessId }
$hosts = @($procs | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'node-host\.cjs' })
foreach ($p in @($sup, $main) + $hosts) {
    if ($p) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
}
Start-Sleep -Seconds 2

# Back up any previously installed copy/spec of this plugin id.
$stamp = Get-Date -Format yyyyMMddHHmmss
$backup = Join-Path $env:USERPROFILE ('.wox/backup/luascripts-' + $stamp)
New-Item -ItemType Directory -Force $backup | Out-Null
Get-ChildItem $plugins -Directory -Filter ($meta.Id + '@*') | ForEach-Object {
    Move-Item $_.FullName -Destination $backup
    Write-Host ('backed up ' + $_.Name + ' to ' + $backup)
}

$dest = Join-Path $plugins ($meta.Id + '@' + $meta.Version)
Move-Item $stage -Destination $dest

$exe = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft/WinGet/Packages') -Directory -Filter 'Wox.Wox*' |
    ForEach-Object { Join-Path $_.FullName 'wox-windows-amd64.exe' } |
    Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $exe) { $exe = Join-Path $env:LOCALAPPDATA 'Programs/Wox/wox.exe' }
if (Test-Path $exe) {
    Start-Process $exe
    Write-Host ('installed to ' + $dest + ' and relaunched Wox')
} else {
    Write-Host ('installed to ' + $dest + '; start Wox manually (exe not found)')
}
