# Third-party notices

This repository's own code and documentation are MIT-licensed (see `LICENSE`). It bundles or builds against the following third-party components; their licenses remain in effect.

## TinyASR (Rust library, C API, WebAssembly) and quantized model files

- Upstream: <https://github.com/dkaraush/tinyasr> (source) and <https://huggingface.co/TelegramMessenger/TinyASR> (model files).
- License: Apache License 2.0. A copy is included at [`vendor/tinyasr/LICENSE`](vendor/tinyasr/LICENSE).
- What is included here: the upstream Rust source pinned at commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84` under `vendor/tinyasr/`, and a prebuilt Windows x64 helper (`opencode-tinyasr-voice/bin/tinyasr-helper.exe`) statically linked with that source. The Rust source is otherwise unmodified.
- Model assets (`models/*.tzf.gz`, `models/silero_vad.onnx.gz`, `models/tinypar.tpar.gz`) are **not** in this repository; the plugin downloads them at runtime from the URLs in `opencode-tinyasr-voice/index.js` after an exact-size and SHA-256 check against the pinned Hugging Face revision.

## Silero VAD

- Upstream: <https://github.com/snakers4/silero-vad>.
- License: MIT. Used through the TinyASR model pack (`silero_vad.onnx`), downloaded at runtime; not bundled here.

## Pocket TTS and Pocket TTS Indonesian

- Kyutai Pocket TTS (base model and runtime): <https://github.com/kyutai-labs/pocket-tts> and <https://huggingface.co/kyutai/pocket-tts> — CC-BY-4.0.
- Indonesian fine-tune `anak10thn/pocket-tts-indonesian` (6-layer student, trained on 502 hours of LEMAS Indonesian speech): <https://huggingface.co/anak10thn/pocket-tts-indonesian> — CC-BY-4.0. Model weights are **not** bundled in this repository; `opencode-talkback/pocket_tts_worker.py` loads them from Hugging Face at runtime.
- Voice prompts in `opencode-talkback/voices/` are four CC0 Indonesian clips from Mozilla Common Voice, redistributed with the model repository as reference voices.
- LEMAS dataset: <https://huggingface.co/datasets/LEMAS-Project/LEMAS-Dataset-train>.

## Microsoft Andika (optional Windows speech synthesis fallback)

- Part of Microsoft Windows / Microsoft Edge speech synthesis; redistributed only as part of Windows. This repository does not bundle the voice files. `opencode-talkback/tts-andika.ps1` calls the locally installed `Windows.Media.SpeechSynthesis` voice through WinRT and writes a temporary WAV; audio is discarded after playback. It is only used when Pocket TTS is unavailable or explicitly selected.
- Microsoft, Windows, and Edge are trademarks of Microsoft Corporation. This project is not affiliated with or endorsed by Microsoft.

## OpenCode

- This is an independent, unofficial plugin collection for OpenCode Desktop. It does not bundle OpenCode code. The OpenCode host APIs used here are experimental and remain subject to their own upstream licenses and terms.
- Names such as "OpenCode" identify the target application only.

## Model downloads and network services

The plugins contact Hugging Face (or its mirror) only to download TinyASR model assets when preparing the recognizer. No analytics, credentials, or telemetry are collected by this repository.
