# OpenCode voice plugins

Local, privacy-friendly voice add-ons for **OpenCode Desktop** (Windows), ported from the DeepSeek Harness (DSH) plugins [`dsh-voice-plugins`](https://github.com/adeism/dsh-voice-plugins):

| Package | What it does |
|---|---|
| [`opencode-tinyasr-voice`](opencode-tinyasr-voice/) | Adds a local **TinyASR** recognizer (`id-ms` Indonesian/Malay by default) and a **Voice** button in the composer toolbar. Click, speak, click **Stop**: the transcript is inserted into the prompt for review. Audio stays on the machine. |
| [`opencode-talkback`](opencode-talkback/) | Adds a hands-free **Talkback** toggle for sessions and new-session drafts: auto-stop on silence, auto-send, read the reply aloud with **Pocket TTS Indonesian** (local neural TTS, CPU, CC-BY-4.0; Windows Andika only as fallback), then listen again. |

Nothing is published to npm. Each folder is an ordinary local OpenCode 2.x plugin package with a server part and a Desktop GUI part; no OpenCode internals are patched.

## Requirements

- **OpenCode Desktop 2.7.x** (tested with `opencode-rune 2.7.0` on Windows 11). The GUI plugin API is experimental, so a future OpenCode release may need small adaptations.
- **Windows x64** for the bundled TinyASR helper binary (`opencode-tinyasr-voice/bin/tinyasr-helper.exe`) and for Talkback's Windows TTS. The helper can be rebuilt for other platforms (see Development), but Talkback's Andika voice is Windows-only.
- A working microphone. Talkback works best with headphones so the microphone does not hear the spoken reply.
- For Talkback: **Pocket TTS Indonesian** runs locally in a small Python 3.11 venv (CPU PyTorch; model ~438 MB downloaded once from Hugging Face). Run `powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-pocket-tts.ps1` once (or let the plugin fall back to the Windows voice **Microsoft Andika (id-ID)** if Python/Pocket TTS is unavailable).
- Node.js 20+ only for development/tests; Python 3.11 + `uv` (or pip) for Pocket TTS.

## Install on this PC (quick start)

From the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-opencode.ps1
```

The script:

1. Links (directory junction) `opencode-tinyasr-voice` and `opencode-talkback` into `%USERPROFILE%\.config\opencode\plugins\`. Pass `-Copy` to copy the folders instead of linking.
2. Reuses TinyASR models already downloaded by the DSH plugin (`%USERPROFILE%\.dsh\speech-to-text\tinyasr\models`) by copying them to `%USERPROFILE%\.local\share\opencode\voice\tinyasr\models`. If they are missing, the plugin downloads them (~34 MB, SHA-256 verified) on first use.

For Talkback's neural voice, also run once:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-pocket-tts.ps1
```

It creates a Python venv under `~/.local/share/opencode/voice/pocket-tts/pocket-venv` (pass `-Root D:\some\folder` to place it elsewhere), installs CPU PyTorch + `pocket-tts` + `soundfile`, and writes `~/.local/share/opencode/voice/tts.json`. Skip it if you prefer the old Microsoft Andika voice; Talkback automatically falls back to it on Windows.

Then:

1. **Restart OpenCode Desktop** (or use **Settings → Extensions → Plugins** and reload). OpenCode scans `~/.config/opencode/plugins` for both the server and GUI parts.
2. Open **Settings → Extensions → Plugins**. On first launch OpenCode asks you to enable **TinyASR Voice Input** and **Talkback**; approve them. They request these capabilities:
   - `microphone` — record audio from the microphone;
   - `server-rpc` — call the plugin's local server RPC;
   - `server-write` (Talkback only) — read session messages and submit the transcript via the OpenCode server API; it also includes `server-rpc`.
3. Open a session or a new-session draft. The composer toolbar now has two icon-only buttons — a microphone (**Voice**) and a speech bubble with sound bars (**Talkback**). Hover an icon to see its tooltip/status text.

Manual install: copy `opencode-tinyasr-voice/` and `opencode-talkback/` into `~/.config/opencode/plugins/` and copy the model files if you have them. Do not also list the same package in `opencode.json(c)` `plugins`, or it will be loaded twice.

## Use Voice input

1. Click the microphone icon (**Voice**) in the composer toolbar. It switches to a stop icon and recording starts (16 kHz mono WAV). Hovering shows the current state.
2. Speak, then click the stop icon. The transcript is transcribed locally by TinyASR and inserted at the prompt caret for you to review or edit.
3. Click **Send** as usual.

If the local model has not been prepared yet, the first click shows **Preparing …** while OpenCode downloads and verifies the model files. You can also run the palette command **Voice input: Prepare TinyASR model**.

## Use Talkback (Windows)

1. Open an existing session or start from a new-session draft, and pick a model (a fast model with low/off reasoning effort gives snappier spoken replies).
2. Click **Talkback** in the composer toolbar. The button cycles through **Starting… → Listening… → Writing… → Thinking… → Speaking… → Listening…**.
3. Speak and pause for about 1.2 seconds. The clip is sent automatically, the assistant's final reply is read aloud with the local Pocket TTS Indonesian neural voice (Andika fallback), then Talkback listens again.
4. **Barge-in**: while the agent is still writing or Talkback is speaking, simply start speaking. Talkback stops the current playback, interrupts the agent turn (`POST /api/session/{id}/interrupt`), transcribes what you just said, and submits it as the next turn — no need to wait for the reply to finish or press anything. Use **headphones** so the spoken reply is not picked up by the microphone and mistaken for a barge-in.
5. Click **Talkback** again at any time to stop the loop (this also cancels recording and playback).

When Talkback is started from a new-session draft, no session exists yet. The first recognized utterance creates a session using the draft's folder, selected model, and agent, opens that session in a tab, and sends the transcript there. Until you actually speak, no empty session is created.

While the agent is busy, the new transcript is sent with `delivery: "queue"` and Talkback stays on **Thinking…** until that turn finishes. Use headphones in a continuous loop.

## Commands (command palette)

| Command | What it does |
|---|---|
| `Voice input: Start or stop dictation` | Same as clicking **Voice**. |
| `Voice input: Prepare TinyASR model` | Download/verify the model files now. |
| `Voice input: Choose microphone` | Pick the input device used for dictation. |
| `Talkback: Toggle hands-free voice` | Same as clicking **Talkback** (for the currently routed session). |
| `Talkback: Choose microphone` | Pick the input device Talkback listens with. |
| `Talkback: Choose TTS voice` | Pick the TTS engine/voice: Automatic (follow `tts.json`), Pocket TTS Indonesian (`v0`/`v1`/`v3`), or Windows built-in Microsoft Andika. Saved in OpenCode's plugin store and overrides `tts.json` for Talkback's GUI. |
| `Talkback: Toggle diagnostic overlay` | Show `rms … thr … speech` readings in the Talkback button while listening. |

Both plugins default to the **system default** microphone. Use the Choose microphone commands to pick a specific device; choices are stored in OpenCode's plugin store.

## Configuration

Defaults are fine for most people. Advanced options can be passed by explicitly configuring a package in `opencode.json(c)` with the object form, for example:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-tinyasr-voice",
      "options": {
        "language": "id",
        "packs": ["id-ms", "en-es-it-pt"],
        "defaultLanguage": "id",
        "dataRoot": "C:\\Users\\me\\.local\\share\\opencode\\voice\\tinyasr"
      }
    }
  ]
}
```

Server options (`opencode-tinyasr-voice`): `dataRoot` (default `~/.local/share/opencode/voice/tinyasr`, or `OPENCODE_TINYASR_DATA`), `packs` (default `["id-ms"]`; any pack name from `PACK_ASSETS` in `opencode-tinyasr-voice/index.js`), `defaultLanguage` (default `id`), `languages`, `paragraphs` (default `true`), `beam`, `threads`, `inferenceTimeoutMs`, `downloadSources`.

GUI options (`opencode-tinyasr-voice` / `opencode-talkback`): `language` (TinyASR language hint, default `id`), `microphone` (device id or name override; empty = system default).

Models are cached under `~/.local/share/opencode/voice/tinyasr/models` and reused after restarts.

## How it works

### TinyASR voice input

- `opencode-tinyasr-voice/index.js` (server) is adapted from the DSH provider. It registers the RPC id **`tinyasr`** with methods `status`, `prepare`, `transcribe`. Preparation downloads, gunzips, and verifies the pinned assets from Hugging Face (`hf-mirror.com` fallback); transcription converts the WAV to 16 kHz mono f32 samples and pipes them into `bin/tinyasr-helper.exe` (the TinyASR Rust library), reading back a JSON transcript.
- `opencode-tinyasr-voice/gui.js` (Desktop window half) registers the **Voice** button in the `composer.toolbar` slot and commands. It records with the host `Audio.StartCaptureAsync` service (`wav`, 16 kHz mono), sends the bytes to the `tinyasr.transcribe` RPC over `Server.RpcAsync`, and inserts the returned text with `Composer.InsertText` (spacing-aware around the caret).

### Talkback

- `opencode-tinyasr-voice` also serves Talkback's transcription through `tinyasr.transcribe`.
- `opencode-talkback/index.js` (server) registers the RPC id **`talkback`** with `synthesize`. Default engine is **Pocket TTS Indonesian**: it keeps a persistent Python worker (`pocket_tts_worker.py`, configurable in `~/.local/share/opencode/voice/tts.json`) that loads `anak10thn/pocket-tts-indonesian` (`indonesian_6l.yaml`, 6-layer student trained on 502 h LEMAS, CC-BY-4.0) once on CPU and returns 24 kHz WAV. The four CC0 Common Voice Indonesian prompts are bundled in `opencode-talkback/voices/` (`v0`–`v3`). If the worker is unavailable on Windows, it falls back to `tts-andika.ps1` (Microsoft Andika via WinRT).
- `tts.json` example: `{ "engine": "pocket", "python": "D:\\opencode-voice\\pocket-venv\\Scripts\\python.exe", "hfHome": "D:\\opencode-voice\\hf-cache", "voice": "v0", "eosThreshold": -6.0 }`. Set `"engine": "andika"` to force the old Windows voice. Model cache lives under `hfHome` (or the default Hugging Face cache).
- `opencode-talkback/gui.js` (window half) registers the **Talkback** button in `composer.toolbar` for both sessions and drafts. The loop:
  1. starts capture with `Audio.StartCaptureAsync({ sampleRate: 16000, channels: 1, format: "wav", maxSeconds: 30 })` and reads the handle's `Level` signal;
  2. uses DSH's adaptive VAD: ~480 ms noise calibration, threshold `clamp(noise × 2.2 + 0.008, 0.015–0.09)`, stop after 1.2 s of silence, wait up to 15 s for speech to begin, maximum 30 s per utterance (a missing level reading for 450 ms is treated as silence, so change-only VU signals also work);
  3. transcribes via `tinyasr.transcribe`;
  4. if Talkback was started on a draft (`sessionId` absent), creates a session with `POST /api/session` using the draft's folder, selected model, and agent, then opens it through the `Tabs.Open` service;
  5. submits `POST /api/session/{id}/prompt` with `{ text, delivery: "queue" }`;
  6. while waiting for the reply (the agent writing), a concurrent barge-in listener keeps the microphone open with a slightly stricter VAD threshold (×1.2, 2 confirming frames); if you speak, Talkback calls the session interrupt endpoint, marks the wait cancelled, and feeds the recognized utterance straight back in as the next prompt;
  7. waits for the user message to appear, then polls messages and `GET /api/session/{id}` until the session is idle after that message, and takes the final assistant text;
  8. strips Markdown (code blocks, tables, links, emphasis, lists) and splits into ≤240-character chunks, synthesizes each via `talkback.synthesize` (prefetching the next chunk while the current one plays), and plays it with `Audio.PlayBytesAsync` — while another barge-in listener (×1.5 threshold, 3 confirming frames) listens for you to cut in during playback; speaking stops `Audio.Stop()`, cancels the pending TTS chunks, interrupts the turn, and submits the new utterance;
  9. listens again after a 0.5 s cooldown.

## Privacy

- Recordings never leave the machine. TinyASR runs locally; the only network access is downloading the pinned model assets from Hugging Face / HF-Mirror (or an origin you configure).
- Talkback speech synthesis uses the local Pocket TTS Indonesian model (CPU; CC-BY-4.0) — no cloud TTS, credential, or API key is needed. The Windows Microsoft Andika voice is only a fallback.
- No telemetry, analytics, API keys, or personal data are included. The only state stored is the chosen microphone device and Talkback's diagnostic-overlay flag in OpenCode's plugin store.
- On non-Windows machines the TinyASR helper must be built from source and Talkback TTS returns an error (it is Windows-only).

## Layout

```
opencode-tinyasr-voice/   OpenCode package: server RPC (index.js) + Desktop GUI (gui.js, plugin.toml) + TinyASR helper exe
opencode-talkback/        OpenCode package: server TTS RPC (index.js, tts-andika.ps1) + Desktop GUI (gui.js, plugin.toml)
tinyasr-helper/           Rust CLI helper source (stdin: f32le 16 kHz mono PCM; stdout: JSON transcript)
vendor/tinyasr/           Pinned upstream TinyASR Rust source (Apache-2.0) used to build the helper
tools/                    install-opencode.ps1, GUI mock smoke tests, helper build scripts
```

Each package's `plugin.toml` is its Desktop GUI manifest (TinyASR requests `microphone` + `server-rpc`; Talkback requests `microphone` + `server-rpc` + `server-write` to submit prompts and read session messages); `package.json` exports `.` (server part) and `./gui-experimental` (GUI part). Putting both at the package root also lets OpenCode's config plugin folder scan find the GUI part without extra configuration.

## Development

```powershell
# syntax checks
node --check opencode-tinyasr-voice/index.js
node --check opencode-tinyasr-voice/gui.js
node --check opencode-talkback/index.js
node --check opencode-talkback/gui.js

# offline GUI smoke tests with a mock Desktop host (voice input, talkback loop, markdown cleanup)
node tools\test-gui.mjs

# live check against the running OpenCode server: TTS (Andika) -> WAV -> TinyASR transcript
node tools\test-live.mjs

# rebuild the native TinyASR helper and place it in the plugin bin directory
powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-helper.ps1   # Windows x86_64-pc-windows-msvc
bash tools/build-helper.sh                                                   # Linux / macOS (Rust 1.85+)
```

The vendored TinyASR source is pinned to commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84` (API version 10, Apache-2.0). Model assets are not in this repository: the provider downloads `models/<pack>.tzf.gz` + Silero VAD + optional `tinypar` from Hugging Face at revision `0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239` and verifies SHA-256 before use. A prebuilt Windows x64 `tinyasr-helper.exe` is included.

Useful live checks against a running local server (password is in `~/.config/opencode/service.json`):

```powershell
# RPC ids: tinyasr (status/prepare/transcribe) and talkback (synthesize)
opencode api POST /api/rpc/tinyasr/status -d '{"input":{}}'
```

## Troubleshooting

- **Buttons don't appear**: make sure the plugin folders are in `~/.config/opencode/plugins/` (the installer creates junctions there), restart OpenCode Desktop, and enable both plugins in **Settings → Extensions → Plugins**, approving `microphone`, `server-rpc`, and (for Talkback) `server-write`. Also check `opencode plugin list` shows `opencode-tinyasr-voice` and `opencode-talkback` as server plugins.
- **"Microphone capture is unavailable"**: allow microphone access for OpenCode in Windows Settings → Privacy & security → Microphone, check the input device is not muted, and use **Choose microphone** to pick the right device.
- **TinyASR prepare fails**: check network access to `huggingface.co` (or set `downloadSources` to a reachable HF-compatible origin), disk space, and that `opencode-tinyasr-voice/bin/tinyasr-helper.exe` exists.
- **Talkback keeps saying Listening…**: it is hearing silence. Check the microphone; enable **Talkback: Toggle diagnostic overlay** and compare `rms` to `thr` in the button while listening.
- **No sound from Talkback**: check `talkback.synthesize` returns `engine: "pocket"` (see `node tools\test-live.mjs`). If it fell back to `andika`, run `tools\install-pocket-tts.ps1` and reload Talkback; check the `python` path in `~/.local/share/opencode/voice/tts.json`. The first Pocket TTS reply loads the model (~10–20 s on CPU); later chunks are fast (~0.7× realtime) and prefetched while the previous chunk plays. For the Andika fallback, install the Windows Indonesian voice. Headphones are recommended so the microphone does not pick up the reply.
- **Want a different voice / engine**: use the command palette → **Talkback: Choose TTS voice** (Pocket `v0`/`v1`/`v3` or Windows Andika; "Automatic" follows `tts.json`). You can also change `"voice"` in `tts.json` to `v1`/`v2`/`v3` or set `"engine": "andika"` / `"pocket"` as the default for new sessions and other clients. Other free Indonesian TTS options evaluated for this port: Pocket TTS Indonesian (chosen: lightweight CPU, accurate, permissive CC-BY-4.0), VoxCPM2 (Apache-2.0, 46k★ GitHub, native Indonesian, best quality but 2B/5 GB and ~1.2–2× realtime here), Qwen3-TTS 0.6B Indonesian fine-tune (Apache-2.0, ~4× realtime here), Chatterbox-TTS-Indonesian (Apache-2.0), Fish-Speech 1.5 Indonesian (Apache-2.0).
- **Stuck on Thinking…**: the agent is still working or your message is queued behind the current turn. Wait for it to finish; the final reply is read once the session is idle on that turn.
- **Talkback interrupts itself / cuts off its own reply**: the microphone is hearing the speakers. Use headphones (recommended) or lower the speaker volume; barge-in during playback uses a higher threshold and needs 3 confirming frames, but loud speaker audio can still trigger it.
- **Auto-send mistakes**: Talkback transcripts are sent without review by design; keep Talkback off when you do not want voice submissions. Use the **Voice** button when you want to review the transcript before sending.

## License

Plugin code, helper CLI, and documentation: MIT (see [LICENSE](LICENSE)). Upstream TinyASR and model files: Apache-2.0. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Bahasa Indonesia (ringkas)

- Repo ini adalah versi **OpenCode Desktop** dari plugin DSH Anda: `opencode-tinyasr-voice` (pengenal suara lokal TinyASR + tombol **Voice**) dan `opencode-talkback` (mode hands-free: otomatis berhenti saat hening, mengirim transkrip, membacakan balasan dengan suara Indonesia **Microsoft Andika**, lalu mendengarkan lagi).
- Pasang: jalankan `powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-opencode.ps1`, lalu **restart OpenCode Desktop**. Buka **Settings → Extensions → Plugins**, aktifkan **TinyASR Voice Input** dan **Talkback**, setujui izin `microphone`, `server-rpc`, dan (untuk Talkback) `server-write`. Model TinyASR disalin otomatis dari cache DSH jika ada (`~/.dsh/speech-to-text/tinyasr/models`); jika tidak, model diunduh sekali (~34 MB) saat pertama dipakai.
- **Voice**: klik di toolbar composer, bicara, klik **Stop**; transkrip masuk ke draft untuk diperiksa.
- **Talkback**: tersedia di sesi maupun draft sesi baru. Klik, bicara, berhenti ~1,2 detik → terkirim otomatis, tunggu balasan, balasan dibacakan dengan **Pocket TTS Indonesian** (neural, lokal di CPU; Andika hanya fallback), lalu mendengarkan lagi. Suara yang dipakai: model `anak10thn/pocket-tts-indonesian` (CC-BY-4.0, dilatih pada 502 jam data LEMAS) dengan 4 prompt suara CC0 bawaan (`v0`–`v3`, atur di `~/.local/share/opencode/voice/tts.json`). **Barge-in**: saat AI masih menulis atau sedang berbicara, Anda bisa langsung bicara untuk memotong — Talkback menghentikan audio, mengirim interrupt ke sesi, dan memproses ucapan baru Anda sebagai giliran berikutnya. Klik tombol Talkback lagi untuk berhenti total. Gunakan headphone agar suara TTS tidak memicu barge-in sendiri. Saat agen sibuk, pesan diantrikan (`queue`) dan tombol menampilkan **Thinking…**. Jika dimulai dari draft sesi baru, sesi baru dibuat otomatis saat ucapan pertama berhasil dikenali (memakai folder, model, dan agent draft tersebut) lalu tab sesi baru dibuka.
- Perintah palette: **Voice input: Prepare TinyASR model**, **Voice input: Choose microphone**, **Talkback: Choose microphone**, **Talkback: Choose TTS voice** (Automatic / Pocket TTS `v0`–`v3` / Windows Andika), **Talkback: Toggle diagnostic overlay**, dan toggle masing-masing.
- Tidak ada rekaman yang keluar dari komputer. Akses jaringan hanya untuk unduhan model TinyASR (±34 MB) dan model Pocket TTS Indonesian (±438 MB, sekali saja). TTS berjalan lokal di CPU; Andika bawaan Windows hanya fallback.
- Instalasi standar Pocket TTS: jalankan `powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-pocket-tts.ps1` (tambahkan `-Root D:\folder` jika ingin venv/model di drive lain). Script menulis konfigurasi ke `~/.local/share/opencode/voice/tts.json`; Talkback otomatis memakainya setelah plugin di-reload.
- Jika tombol belum muncul: pastikan folder plugin ada di `%USERPROFILE%\.config\opencode\plugins`, restart OpenCode Desktop, dan setujui plugin di Settings → Extensions → Plugins.
