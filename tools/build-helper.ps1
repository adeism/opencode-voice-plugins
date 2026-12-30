# Build the native TinyASR helper from vendor/tinyasr and copy it into opencode-tinyasr-voice/bin.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location (Join-Path $root 'tinyasr-helper')
try {
  & cargo build --release
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }
} finally { Pop-Location }
$name = if ($env:OS -eq 'Windows_NT') { 'tinyasr-helper.exe' } else { 'tinyasr-helper' }
$built = Join-Path $root (Join-Path 'tinyasr-helper\target\release' $name)
$binDir = Join-Path $root 'opencode-tinyasr-voice\bin'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
Copy-Item -LiteralPath $built (Join-Path $binDir $name) -Force
Write-Host "Installed $name into opencode-tinyasr-voice/bin"
