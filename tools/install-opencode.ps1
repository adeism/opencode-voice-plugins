# Installs the OpenCode voice plugins into the current user's OpenCode Desktop.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-opencode.ps1
#
# By default each package is linked into <config>\plugins with a directory junction
# (the repository can stay where it is). Pass -Copy to copy the folders instead.
param(
    [string]$ConfigDir = $(if ($env:OPENCODE_CONFIG_DIR) { $env:OPENCODE_CONFIG_DIR } else { Join-Path $HOME '.config\opencode' }),
    [string]$DataRoot = $(if ($env:OPENCODE_TINYASR_DATA) { $env:OPENCODE_TINYASR_DATA } else { Join-Path $HOME '.local\share\opencode\voice\tinyasr' }),
    [switch]$Copy,
    [switch]$SkipModels
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$pluginsDir = Join-Path $ConfigDir 'plugins'
$packages = @('opencode-tinyasr-voice', 'opencode-talkback')

Write-Host "Repository : $repo"
Write-Host "Plugins dir: $pluginsDir"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null

foreach ($name in $packages) {
    $source = Join-Path $repo $name
    if (-not (Test-Path (Join-Path $source 'plugin.toml'))) {
        throw "Package folder is missing plugin.toml: $source"
    }
    $target = Join-Path $pluginsDir $name
    $existing = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
    if ($existing) {
        $same = $false
        if ($existing.LinkType -eq 'Junction' -or $existing.LinkType -eq 'SymbolicLink') {
            $same = ([IO.Path]::GetFullPath($existing.Target) -ieq [IO.Path]::GetFullPath($source))
        }
        if (-not ($Copy -and $existing.PSIsContainer -and $existing.LinkType -notin @('Junction', 'SymbolicLink'))) {
            if (-not $same) {
                Remove-Item -LiteralPath $target -Recurse -Force
            } elseif ($Copy) {
                Remove-Item -LiteralPath $target -Force
            }
        }
    }
    if (Test-Path -LiteralPath $target) {
        if ($Copy) {
            # Refresh an existing copied install.
            Remove-Item -LiteralPath $target -Recurse -Force
        }
    }
    if (Test-Path -LiteralPath $target) {
        Write-Host "Linked   $name -> $source"
        continue
    }
    if ($Copy) {
        New-Item -ItemType Directory -Force -Path $target | Out-Null
        foreach ($item in @('index.js', 'plugin.toml', 'gui.js', 'package.json', 'tts-andika.ps1', 'pocket_tts_worker.py', 'voices', 'icons', 'bin')) {
            $p = Join-Path $source $item
            if (Test-Path $p) {
                Copy-Item -LiteralPath $p -Destination $target -Recurse -Force
            }
        }
        Write-Host "Copied   $name -> $target"
    } else {
        New-Item -ItemType Junction -Path $target -Target $source | Out-Null
        Write-Host "Linked   $name -> $source"
    }
}

# Reuse already-downloaded TinyASR models (for example from DeepSeek Harness) so the
# first dictation does not need to fetch them again.
if (-not $SkipModels) {
    $modelDir = Join-Path $DataRoot 'models'
    $needed = @('id-ms.tzf', 'silero_vad.onnx', 'tinypar.tpar')
    $missing = @()
    foreach ($file in $needed) {
        if (-not (Test-Path (Join-Path $modelDir $file))) { $missing += $file }
    }
    if ($missing.Count -eq 0) {
        Write-Host "Models   ready in $modelDir"
    } else {
        $candidates = @(
            (Join-Path $HOME '.dsh\speech-to-text\tinyasr\models'),
            (Join-Path $HOME '.config\opencode\voice\tinyasr\models')
        )
        $donor = $candidates | Where-Object { Test-Path (Join-Path $_ $missing[0]) } | Select-Object -First 1
        if ($donor) {
            New-Item -ItemType Directory -Force -Path $modelDir | Out-Null
            foreach ($file in $missing) {
                if (Test-Path (Join-Path $donor $file)) {
                    Copy-Item -LiteralPath (Join-Path $donor $file) -Destination (Join-Path $modelDir $file) -Force
                    Write-Host "Model    copied $file from $donor"
                }
            }
        }
        $stillMissing = @($needed | Where-Object { -not (Test-Path (Join-Path $modelDir $_)) })
        if ($stillMissing.Count -gt 0) {
            Write-Host "Models   not present yet ($($stillMissing -join ', ')). The plugin downloads them (~34 MB) on first use, or run the 'Voice input: Prepare TinyASR model' command."
        } else {
            Write-Host "Models   ready in $modelDir"
        }
    }
}

Write-Host ""
Write-Host "Done. Next steps:"
Write-Host "  1. Restart OpenCode Desktop (or reload the plugins in Settings > Extensions > Plugins)."
Write-Host "  2. Enable 'TinyASR Voice Input' and 'Talkback' and approve the requested capabilities (microphone, server-rpc; Talkback also server-write)."
Write-Host "  3. Use the 'Voice' and 'Talkback' buttons in the composer toolbar."
