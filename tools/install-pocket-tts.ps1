# Installs the local Pocket TTS Indonesian engine used by opencode-talkback.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-pocket-tts.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-pocket-tts.ps1 -Root D:\opencode-tts
#
# Creates a Python venv with CPU PyTorch + pocket-tts + soundfile and writes
# ~/.local/share/opencode/voice/tts.json. The model weights (~438 MB) download from
# Hugging Face (anak10thn/pocket-tts-indonesian) on first use. Use -Root to place the
# venv/cache on another drive, or -Gpu for a CUDA PyTorch build (not required).
param(
    [string]$Root = (Join-Path $HOME '.local\share\opencode\voice\pocket-tts'),
    [string]$HfHome = '',
    [switch]$Gpu
)

$ErrorActionPreference = 'Stop'
if (-not $HfHome) { $HfHome = Join-Path $Root 'hf-cache' }
$venv = Join-Path $Root 'pocket-venv'
$py = Join-Path $venv 'Scripts\python.exe'
$configDir = Join-Path $HOME '.local\share\opencode\voice'
$configFile = Join-Path $configDir 'tts.json'
New-Item -ItemType Directory -Force -Path $Root, $HfHome, $configDir | Out-Null

$uv = Get-Command uv -ErrorAction SilentlyContinue
if (-not (Test-Path $py)) {
    Write-Host "Creating venv at $venv"
    if ($uv) { & uv venv $venv --python 3.11 } else { & python -m venv $venv }
    if ($LASTEXITCODE -ne 0) { throw 'Could not create Python venv (Python 3.11 required).' }
}
if ($uv) {
    $index = if ($Gpu) { 'https://download.pytorch.org/whl/cu128' } else { 'https://download.pytorch.org/whl/cpu' }
    & uv pip install --python $py torch torchaudio --index-url $index
    & uv pip install --python $py pocket-tts soundfile
} else {
    & $py -m pip install --upgrade pip
    $index = if ($Gpu) { 'https://download.pytorch.org/whl/cu128' } else { 'https://download.pytorch.org/whl/cpu' }
    & $py -m pip install torch torchaudio --index-url $index
    & $py -m pip install pocket-tts soundfile
}
if ($LASTEXITCODE -ne 0) { throw 'Failed to install Pocket TTS dependencies.' }

$config = [ordered]@{
    engine       = 'pocket'
    python       = $py
    hfHome       = $HfHome
    voice        = 'v0'
    eosThreshold = -6.0
}
$config | ConvertTo-Json | Set-Content -Path $configFile -Encoding UTF8
Write-Host "Wrote $configFile"
Write-Host "Next: reload the Talkback plugin in OpenCode Desktop. The first spoken reply loads the model (~10-20 s); later replies are fast."
