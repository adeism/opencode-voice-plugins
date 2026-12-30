#!/usr/bin/env python3
"""Persistent Pocket TTS Indonesian worker for opencode-talkback.

Loads the Kyutai Pocket TTS Indonesian 6-layer student
(anak10thn/pocket-tts-indonesian, CC-BY-4.0, trained on LEMAS) once on CPU,
then serves line-delimited JSON requests on stdin and writes JSON responses on
stdout. All library logs go to stderr so stdout stays a clean protocol channel.

Request:  {"id": 1, "text": "Halo ...", "voice": "v0"}
Response: {"id": 1, "ok": true, "audioBase64": "...", "mime": "audio/wav", "engine": "pocket"}
"""
import argparse
import base64
import glob
import io
import json
import os
import sys

DEFAULT_CONFIG = "hf://anak10thn/pocket-tts-indonesian/indonesian_6l.yaml@17257664e384561c957b02ac92edd1a24807f0e5"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--voices-dir", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "voices"))
    parser.add_argument("--config", default=DEFAULT_CONFIG)
    parser.add_argument("--eos-threshold", type=float, default=-6.0)
    args = parser.parse_args()

    proto = sys.stdout
    sys.stdout = sys.stderr  # keep protocol stdout clean

    def send(payload: dict) -> None:
        proto.write(json.dumps(payload, ensure_ascii=False) + "\n")
        proto.flush()

    try:
        import numpy as np
        import soundfile as sf
        from pocket_tts import TTSModel

        model = TTSModel.load_model(config=args.config, eos_threshold=args.eos_threshold)
        sample_rate = int(model.sample_rate)
        files = sorted(glob.glob(os.path.join(args.voices_dir, "*.mp3")))
        files += sorted(glob.glob(os.path.join(args.voices_dir, "*.wav")))
        if not files:
            raise FileNotFoundError(f"no voice prompt files in {args.voices_dir}")

        voices = [os.path.splitext(os.path.basename(f))[0] for f in files]
        states = {}
        send({"ready": True, "engine": "pocket", "sampleRate": sample_rate, "voices": voices})

        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            request_id = None
            try:
                request = json.loads(line)
                request_id = request.get("id")
                text = str(request.get("text") or "").strip()
                if not text:
                    raise ValueError("text is empty")
                voice = str(request.get("voice") or "v0").strip()
                path = None
                if os.path.isfile(voice):
                    path = voice
                else:
                    for candidate in files:
                        stem = os.path.splitext(os.path.basename(candidate))[0]
                        if voice in (stem, os.path.basename(candidate)):
                            path = candidate
                            break
                    if path is None and voice.lower().startswith("v") and voice[1:].isdigit():
                        index = int(voice[1:])
                        if 0 <= index < len(files):
                            path = files[index]
                    if path is None:
                        path = files[0]
                state = states.get(path)
                if state is None:
                    state = model.get_state_for_audio_prompt(path)
                    states[path] = state
                audio = model.generate_audio(state, text)
                if hasattr(audio, "detach"):
                    audio = audio.detach().cpu().numpy()
                array = np.asarray(audio, dtype=np.float32).squeeze()
                buffer = io.BytesIO()
                sf.write(buffer, array, sample_rate, format="WAV", subtype="PCM_16")
                send({
                    "id": request_id,
                    "ok": True,
                    "engine": "pocket",
                    "mime": "audio/wav",
                    "sampleRate": sample_rate,
                    "audioBase64": base64.b64encode(buffer.getvalue()).decode("ascii"),
                })
            except Exception as error:  # keep the worker alive for later requests
                send({"id": request_id, "ok": False, "error": f"{type(error).__name__}: {error}"})
        return 0
    except Exception as error:
        send({"ready": False, "error": f"{type(error).__name__}: {error}"})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
