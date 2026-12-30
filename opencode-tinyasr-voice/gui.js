// TinyASR Voice Input for OpenCode Desktop (window half).
//
// Adds a compact Voice button to the composer toolbar. Click it to start recording,
// click Stop to finish; the 16 kHz mono WAV is transcribed by the local TinyASR
// server plugin through RPC and inserted into the active composer for review.
//
// Ported from the DSH plugin `dsh-tinyasr-voice` / official Voice input flow (MIT).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
        out += B64[a >> 2];
        out += B64[((a & 3) << 4) | (b >> 4)];
        out += i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : "=";
        out += i + 2 < bytes.length ? B64[c & 63] : "=";
    }
    return out;
}

function truncate(value, max) {
    const text = String(value ?? "");
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function responseError(res) {
    const j = res && res.json;
    if (j && typeof j === "object") {
        if (typeof j.message === "string" && j.message) return j.message;
        if (typeof j.error === "string" && j.error) return j.error;
        if (j.error && typeof j.error.message === "string") return j.error.message;
        if (j.data && typeof j.data.message === "string") return j.data.message;
    }
    if (res && typeof res.error === "string" && res.error) return res.error;
    if (res && typeof res.text === "string" && res.text.trim()) return truncate(res.text.trim(), 300);
    return `Server request failed (HTTP ${res ? res.status : "?"})`;
}

module.exports = plugin.defineWindow((ctx) => {
    const Audio = ctx.GetService("Audio");
    const Composer = ctx.GetService("Composer");
    const Dialog = ctx.GetService("Dialog");
    const Server = ctx.GetService("Server");
    const SessionStore = ctx.GetService("Store");
    const Toast = ctx.GetService("Toast");
    const App = ctx.GetService("App");

    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const language = typeof options.language === "string" && options.language ? options.language : "id";
    const optionMic = typeof options.microphone === "string" ? options.microphone : "";
    const microphone = SessionStore.Value("microphone", "");
    const changed = ctx.CreateSignal();

    let phase = "idle"; // idle | preparing | listening | transcribing
    let capture = null;
    let generation = 0;
    let prepareLabel = "";

    function currentMic() {
        return microphone.Get() || optionMic || undefined;
    }

    function refresh(nextPhase, extra) {
        if (nextPhase !== undefined) phase = nextPhase;
        if (extra !== undefined) prepareLabel = extra;
        changed.Fire();
    }

    async function rpc(method, input) {
        const res = await Server.RpcAsync("tinyasr", method, input ?? {});
        if (!res.ok) throw new Error(responseError(res));
        const body = res.json || {};
        return body.output !== undefined ? body.output : body.data && body.data.output !== undefined ? body.data.output : body;
    }

    async function ensureReady(run) {
        let out = await rpc("status", {});
        if (out.ready) return true;
        if (out.phase === "failed") {
            out = await rpc("prepare", { retry: true });
            if (out.phase === "failed") throw new Error(out.message || "TinyASR preparation failed");
        } else if (out.phase === "unprepared" || out.phase === "cancelled") {
            Toast.Info("TinyASR", "Preparing the local speech model (about 34 MB on first use)…");
            out = await rpc("prepare", { retry: false });
        }
        if (out.ready) return true;
        let lastLabel = "";
        while (run === generation) {
            out = await rpc("status", {});
            if (out.ready) return true;
            if (out.phase === "failed") throw new Error(out.message || "TinyASR preparation failed");
            let label = "Preparing…";
            if (out.phase === "downloading" && typeof out.totalBytes === "number" && out.totalBytes > 0) {
                label = `Preparing ${Math.min(100, Math.round(((out.completedBytes || 0) / out.totalBytes) * 100))}%`;
            }
            if (label !== lastLabel) {
                lastLabel = label;
                refresh("preparing", label);
            }
            await task.wait(0.4);
        }
        return false;
    }

    function insertTranscript(text) {
        let value = text.trim();
        if (!value) return;
        try {
            const current = Composer.Text();
            const sel = Composer.Selection();
            const start = Math.min(sel.start, sel.stop);
            const stop = Math.max(sel.start, sel.stop);
            const before = current.slice(0, start);
            const after = current.slice(stop);
            const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
            const suffix = after.length > 0 && !/^\s/.test(after) ? " " : "";
            value = prefix + value + suffix;
        } catch {
            /* If the composer selection is unavailable, insert the plain transcript. */
        }
        Composer.InsertText(value);
    }

    async function startRecording() {
        const run = ++generation;
        capture = null;
        refresh("preparing", "Preparing…");
        try {
            if (!Server.IsLive()) throw new Error("The OpenCode server is offline.");
            const ready = await ensureReady(run);
            if (!ready || run !== generation) return;
            const handle = await Audio.StartCaptureAsync({
                deviceId: currentMic(),
                sampleRate: 16000,
                channels: 1,
                format: "wav",
                maxSeconds: 90,
            });
            if (!handle) throw new Error("Microphone capture is unavailable. Allow microphone access in Windows and try again.");
            if (run !== generation) {
                try { handle.Cancel(); } catch { /* not recording */ }
                return;
            }
            capture = handle;
            refresh("listening", "");
            App.Announce("Voice input listening", "polite");
        } catch (error) {
            if (run !== generation) return;
            refresh("idle", "");
            Toast.Error("Voice input", error instanceof Error ? error.message : String(error));
            App.Announce("Voice input failed", "polite");
        }
    }

    async function stopAndTranscribe() {
        const run = generation;
        const handle = capture;
        capture = null;
        if (!handle) {
            refresh("idle", "");
            return;
        }
        refresh("transcribing", "");
        try {
            const bytes = await handle.StopAsync();
            if (run !== generation) return;
            if (!bytes || bytes.length < 1000) {
                Toast.Info("Voice input", "Recording was too short.");
                refresh("idle", "");
                return;
            }
            let out = await rpc("transcribe", {
                audioBase64: encodeBase64(bytes),
                format: "wav",
                language,
            });
            if (run !== generation) return;
            if (!out || out.ok === false) throw new Error((out && out.error) || "Speech recognition failed");
            const text = typeof out.text === "string" ? out.text.trim() : "";
            if (!text) {
                Toast.Info("Voice input", "No speech was recognized.");
                refresh("idle", "");
                return;
            }
            insertTranscript(text);
            Toast.Success("Voice input", truncate(text, 140));
            App.Announce("Transcript inserted", "polite");
        } catch (error) {
            if (run !== generation) return;
            Toast.Error("Voice input", error instanceof Error ? error.message : String(error));
        } finally {
            if (run === generation) refresh("idle", "");
        }
    }

    function toggle() {
        if (phase === "listening") {
            void stopAndTranscribe();
            return;
        }
        if (phase !== "idle") return;
        void startRecording();
    }

    function cancel() {
        generation += 1;
        const handle = capture;
        capture = null;
        if (handle) {
            try { handle.Cancel(); } catch { /* already stopped */ }
        }
        phase = "idle";
        prepareLabel = "";
        changed.Fire();
    }

    ctx.AddSlot({
        id: "mic",
        at: "composer.toolbar",
        order: 31,
        render: (view, props) =>
            view.Memo("tinyasr-mic", `${phase}:${prepareLabel}:${props.sessionId || ""}:${props.compact ? 1 : 0}`, () => {
                if (phase === "preparing") {
                    return ui.iconButton({
                        key: "tinyasr-mic-btn",
                        icon: "microphone",
                        label: `Voice input: ${(prepareLabel || "Preparing…").toLowerCase()} the TinyASR model`,
                        size: "small",
                        variant: "ghost",
                        disabled: true,
                    });
                }
                if (phase === "transcribing") {
                    return ui.iconButton({
                        key: "tinyasr-mic-btn",
                        icon: "microphone",
                        label: "Voice input: transcribing…",
                        size: "small",
                        variant: "ghost",
                        disabled: true,
                    });
                }
                const listening = phase === "listening";
                return ui.iconButton({
                    key: "tinyasr-mic-btn",
                    icon: listening ? "stop" : "microphone",
                    label: listening
                        ? "Voice input: listening — click to stop and transcribe"
                        : "Voice input: click to start dictation",
                    size: "small",
                    variant: listening ? "primary" : "ghost",
                    pressed: listening,
                    onPress: view.Handler(toggle),
                });
            }),
    });

    ctx.AddCommand({
        id: "toggle",
        title: "Voice input: Start or stop dictation",
        description: "Record with the local TinyASR recognizer and insert the transcript",
        keywords: "voice dictation microphone speech tinyasr transcribe",
        section: "session",
        run: () => {
            toggle();
        },
    });

    ctx.AddCommand({
        id: "prepare",
        title: "Voice input: Prepare TinyASR model",
        description: "Download and verify the local TinyASR model files",
        keywords: "voice tinyasr model download prepare",
        section: "general",
        run: async () => {
            try {
                const out = await rpc("prepare", { retry: true });
                if (out.ready) Toast.Success("TinyASR", "The local speech model is ready.");
                else if (out.phase === "failed") Toast.Error("TinyASR", out.message || "Preparation failed");
                else Toast.Info("TinyASR", "Preparing the local speech model…");
                changed.Fire();
            } catch (error) {
                Toast.Error("TinyASR", error instanceof Error ? error.message : String(error));
            }
        },
    });

    ctx.AddCommand({
        id: "microphone",
        title: "Voice input: Choose microphone",
        description: "Pick the input device used for local dictation",
        keywords: "voice microphone input device audio",
        section: "general",
        run: async () => {
            try {
                const devices = (await Audio.ListInputDevicesAsync()) || [];
                const optionsList = [{ value: "", label: "System default", description: "Follow the Windows default input device" }];
                for (const device of devices) {
                    optionsList.push({
                        value: String(device.id),
                        label: String(device.name || device.id),
                        description: device.isDefault ? "Current system default" : undefined,
                    });
                }
                const picked = await Dialog.SelectAsync({
                    title: "Microphone for voice input",
                    value: microphone.Get() || "",
                    options: optionsList,
                });
                if (picked === null || picked === undefined) return;
                microphone.Set(picked);
                const chosen = optionsList.find((o) => o.value === picked);
                Toast.Success("Voice input", `Microphone: ${chosen ? chosen.label : picked || "System default"}`);
            } catch (error) {
                Toast.Error("Voice input", error instanceof Error ? error.message : String(error));
            }
        },
    });

    try {
        ctx.Disposing.Connect(() => {
            generation += 1;
            if (capture) {
                try { capture.Cancel(); } catch { /* already stopped */ }
                capture = null;
            }
        });
    } catch {
        /* older host without Disposing */
    }
});
