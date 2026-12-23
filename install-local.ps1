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

# Resolve Wox's exe before stopping anything. A running process is the
# authority: self-updates replace/move the binary (wox.exe vs
# wox-windows-amd64.exe, Programs vs WinGet vs scoop), so trust whoever
# is running now, then PATH, then the known layouts (each guarded -- a
# missing folder must not abort the install under $ErrorActionPreference).
$running = @(Get-CimInstance Win32_Process -Filter "Name='wox.exe' OR Name='wox-windows-amd64.exe'" -ErrorAction SilentlyContinue)
$exe = $running | Where-Object { $_.ExecutablePath -and (Test-Path $_.ExecutablePath) } | Select-Object -First 1 -ExpandProperty ExecutablePath
if (-not $exe) {
    $cmd = Get-Command wox.exe, wox -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { $exe = $cmd.Source }
}
if (-not $exe) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs/Wox/wox.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs/Wox/wox-windows-amd64.exe'),
        (Join-Path $env:USERPROFILE 'scoop/apps/wox/current/wox.exe'),
        (Join-Path $env:USERPROFILE 'scoop/apps/wox/current/wox-windows-amd64.exe')
    )
    $winget = Join-Path $env:LOCALAPPDATA 'Microsoft/WinGet/Packages'
    if (Test-Path $winget) {
        $candidates += Get-ChildItem $winget -Directory -Filter 'Wox.Wox*' -ErrorAction SilentlyContinue |
            ForEach-Object { Get-ChildItem $_.FullName -Filter 'wox*.exe' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName }
    }
    $exe = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}

# Stop Wox (supervisor first so it cannot respawn the main process),
# then the node plugin hosts it spawned. Match both exe names: current
# builds run as wox.exe (supervisor + supervisor-child), older WinGet
# builds as wox-windows-amd64.exe.
$procs = Get-CimInstance Win32_Process -Filter "Name='wox.exe' OR Name='wox-windows-amd64.exe' OR Name='node.exe'" -ErrorAction SilentlyContinue
$sup = $procs | Where-Object { $_.CommandLine -match '--supervisor --supervisor-wait-parent' } | Select-Object -First 1
$main = @($procs | Where-Object { $_.Name -ne 'node.exe' -and (-not $sup -or $_.ProcessId -ne $sup.ProcessId) })
$hosts = @($procs | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'node-host\.cjs' })
foreach ($p in @(@($sup) + $main + $hosts)) {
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

if ($exe -and (Test-Path $exe)) {
    Start-Process $exe
    Write-Host ('installed to ' + $dest + ' and relaunched Wox')
} else {
    Write-Host ('installed to ' + $dest + '; start Wox manually (exe not found)')
}
