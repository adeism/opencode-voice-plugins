// Talkback for OpenCode Desktop (window half).
//
// Adds a compact Talkback toggle to the composer toolbar of an open session.
// While active it:
//   1. records the microphone and stops by itself after ~1.2 s of silence,
//   2. transcribes with the local TinyASR plugin RPC (`tinyasr`),
//   3. submits the transcript to the session (queued while the agent is busy),
//   4. waits for the finalized assistant reply while listening for a barge-in utterance,
//   5. speaks the reply through the local `talkback` RPC (Pocket TTS Indonesian, or the
//      Windows Andika fallback) and the host Audio service while still listening for barge-in,
//   6. listens again. Speaking while the agent writes or Talkback speaks interrupts the
//      turn (Audio.Stop + session interrupt) and submits the new utterance as the next turn.
//      Click Talkback again to stop at any time.
//
// Ported from the DSH plugin `dsh-talkback` (MIT).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const SILENCE_MS = 1200;
const WAIT_FOR_SPEECH_MS = 15000;
const MAX_UTTERANCE_MS = 30000;
const REPLY_TIMEOUT_MS = 15 * 60 * 1000;
const POLL_SECONDS = 0.4;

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

function decodeBase64(input) {
    const clean = String(input || "").replace(/[^A-Za-z0-9+/=]/g, "");
    const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4) - padding);
    let p = 0;
    for (let i = 0; i < clean.length; i += 4) {
        const a = B64.indexOf(clean[i]);
        const b = B64.indexOf(clean[i + 1] || "=");
        const c = B64.indexOf(clean[i + 2] || "=");
        const d = B64.indexOf(clean[i + 3] || "=");
        if (p < bytes.length) bytes[p++] = (a << 2) | (b >> 4);
        if (p < bytes.length) bytes[p++] = ((b & 15) << 4) | (c >> 2);
        if (p < bytes.length) bytes[p++] = ((c & 3) << 6) | d;
    }
    return bytes;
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
    if (res && typeof res.text === "string" && res.text.trim()) return res.text.trim().slice(0, 300);
    return `Server request failed (HTTP ${res ? res.status : "?"})`;
}

function unwrapRpc(res) {
    if (!res.ok) throw new Error(responseError(res));
    const body = res.json || {};
    return body.output !== undefined ? body.output : body.data && body.data.output !== undefined ? body.data.output : body;
}

/** Remove Markdown noise so the reply reads cleanly aloud. */
function textForSpeech(input) {
    let s = String(input || "");
    s = s.replace(/```[\s\S]*?```/g, " ");
    s = s.replace(/~~~[\s\S]*?~~~/g, " ");
    s = s.replace(/`([^`]*)`/g, "$1");
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, " ");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
    s = s.replace(/^\s{0,3}>\s?/gm, "");
    s = s.replace(/^\s*[-*+]\s+/gm, "");
    s = s.replace(/^\s*\d+[.)]\s+/gm, "");
    s = s.replace(/^\s*\|.*\|\s*$/gm, " ");
    s = s.replace(/^\s*[-*_]{3,}\s*$/gm, " ");
    s = s.replace(/<[^>]+>/g, " ");
    s = s.replace(/(\*\*|__)(.*?)\1/g, "$2");
    s = s.replace(/(\*|_)(.*?)\1/g, "$2");
    s = s.replace(/~~(.*?)~~/g, "$1");
    s = s.replace(/\s+/g, " ").trim();
    return s;
}

function splitForSpeech(text, maxLen) {
    const chunks = [];
    let rest = String(text || "").trim();
    while (rest.length > maxLen) {
        let cut = rest.lastIndexOf("\n", maxLen);
        if (cut < maxLen * 0.5) {
            const windowText = rest.slice(0, maxLen);
            cut = Math.max(
                windowText.lastIndexOf(". "),
                windowText.lastIndexOf("! "),
                windowText.lastIndexOf("? "),
                windowText.lastIndexOf("; "),
                windowText.lastIndexOf(", "),
            );
            if (cut > 0) cut += 1;
        }
        if (cut < maxLen * 0.5) cut = rest.lastIndexOf(" ", maxLen);
        if (cut < 1) cut = maxLen;
        const head = rest.slice(0, cut).trim();
        if (head) chunks.push(head);
        rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
}

function assistantText(message) {
    if (!message || message.type !== "assistant" || !Array.isArray(message.content)) return "";
    return message.content
        .filter((part) => part && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
        .trim();
}

module.exports = plugin.defineWindow((ctx) => {
    const Audio = ctx.GetService("Audio");
    const Composer = ctx.GetService("Composer");
    const Dialog = ctx.GetService("Dialog");
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Store = ctx.GetService("Store");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const App = ctx.GetService("App");

    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const language = typeof options.language === "string" && options.language ? options.language : "id";
    const optionMic = typeof options.microphone === "string" ? options.microphone : "";
    const microphone = Store.Value("microphone", "");
    const ttsSelection = Store.Value("tts", "auto");
    const debugFlag = Store.Value("debug", false);
    const TTS_OPTIONS = [
        { value: "auto", label: "Automatic (follow tts.json)", description: "Use the engine configured in ~/.local/share/opencode/voice/tts.json" },
        { value: "pocket:v0", label: "Pocket TTS Indonesian — Voice v0", description: "Local neural TTS (CPU), CC-BY-4.0" },
        { value: "pocket:v1", label: "Pocket TTS Indonesian — Voice v1", description: "Local neural TTS (CPU), CC-BY-4.0" },
        { value: "pocket:v3", label: "Pocket TTS Indonesian — Voice v3", description: "Local neural TTS (CPU), CC-BY-4.0" },
        { value: "andika", label: "Windows built-in — Microsoft Andika (id-ID)", description: "Windows WinRT TTS voice, fast and light" },
    ];
    const changed = ctx.CreateSignal();

    let active = false;
    // The target is an existing session id, or "" while Talkback is attached to a new-session
    // draft (in which case a session is created on the first recognized utterance).
    let targetSession = "";
    let targetDirectory = "";
    let pendingDraft = null; // { model, agent, directory } captured when Talkback starts on a draft
    let phase = "idle"; // starting | listening | transcribing | waiting | speaking | cooldown
    let generation = 0;
    let capture = null;
    let lastDebug = "";

    const PHASE_LABELS = {
        starting: "Starting…",
        listening: "Listening…",
        transcribing: "Writing…",
        waiting: "Thinking…",
        speaking: "Speaking…",
        cooldown: "Listening…",
    };

    function currentMic() {
        return microphone.Get() || optionMic || undefined;
    }

    function isCurrent(run) {
        return active && generation === run;
    }

    function setPhase(next) {
        phase = next;
        changed.Fire();
    }

    function setDebug(value) {
        if (!debugFlag.Get()) return;
        if (value === lastDebug) return;
        lastDebug = value;
        changed.Fire();
    }

    async function rpc(id, method, input) {
        const res = await Server.RpcAsync(id, method, input ?? {});
        return unwrapRpc(res);
    }

    async function rpcTinyAsr(method, input) {
        try {
            return await rpc("tinyasr", method, input);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/404|not found|method_not_found|unavailable/i.test(message)) {
                throw new Error("TinyASR voice plugin is not available on this server. Install/open opencode-tinyasr-voice first.");
            }
            throw error;
        }
    }

    async function ensureTinyAsr(run) {
        let out = await rpcTinyAsr("status", {});
        if (out.ready) return true;
        if (out.phase === "failed") {
            out = await rpcTinyAsr("prepare", { retry: true });
            if (!out.ready && out.phase === "failed") throw new Error(out.message || "TinyASR preparation failed");
        } else if (out.phase !== "checking" && out.phase !== "downloading" && out.phase !== "loading") {
            Toast.Info("Talkback", "Preparing the local TinyASR model (about 34 MB on first use)…");
            out = await rpcTinyAsr("prepare", { retry: false });
        }
        while (isCurrent(run)) {
            if (out.ready) return true;
            if (out.phase === "failed") throw new Error(out.message || "TinyASR preparation failed");
            await task.wait(POLL_SECONDS);
            if (!isCurrent(run)) return false;
            out = await rpcTinyAsr("status", {});
        }
        return false;
    }

    async function transcribe(audioBytes, run) {
        const out = await rpcTinyAsr("transcribe", {
            audioBase64: encodeBase64(audioBytes),
            format: "wav",
            language,
        });
        if (!isCurrent(run)) return null;
        if (!out || out.ok === false) throw new Error((out && out.error) || "Speech recognition failed");
        const text = typeof out.text === "string" ? out.text.trim() : "";
        return text || null;
    }

    /**
     * Start recording one utterance with adaptive VAD, auto-stopping on silence.
     * Resolves to { type: "speech", text } | { type: "silence" } | { type: "cancelled" }.
     * `cancel()` stops capture without ending the Talkback loop (used for barge-in monitors).
     */
    function startListener(run, options = {}) {
        const normal = options.normal === true;
        const thresholdScale = typeof options.thresholdScale === "number" && options.thresholdScale > 0 ? options.thresholdScale : 1;
        const confirmFrames = Math.max(1, Number.isInteger(options.confirmFrames) ? options.confirmFrames : 1);
        let cancelled = false;
        let handle = null;
        let stopRequested = false;
        const cancel = () => {
            cancelled = true;
            if (handle && !stopRequested) {
                try { handle.Cancel(); } catch { /* already stopped */ }
            }
        };
        const alive = () => isCurrent(run) && !cancelled;

        const promise = (async () => {
            if (normal) setPhase("listening");
            const opened = await Audio.StartCaptureAsync({
                deviceId: currentMic(),
                sampleRate: 16000,
                channels: 1,
                format: "wav",
                maxSeconds: 30,
            });
            handle = opened;
            if (!handle) {
                const error = new Error("Microphone capture is unavailable. Check Windows microphone privacy/access settings.");
                error.fatal = true;
                throw error;
            }
            if (!alive()) {
                try { handle.Cancel(); } catch { /* already stopped */ }
                return { type: "cancelled" };
            }
            capture = handle;

            let lastLevel = 0;
            let lastLevelAt = 0;
            let connection = null;
            try {
                connection = handle.Level.Connect((level) => {
                    lastLevel = typeof level === "number" && Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
                    lastLevelAt = Date.now();
                });
            } catch {
                connection = null;
            }

            const startedAt = Date.now();
            let noiseAvg = 0;
            let calibration = 0;
            let hasSpeech = false;
            let loudFrames = 0;
            let lastLoud = startedAt;

            try {
                while (alive()) {
                    await task.wait(0.08);
                    if (!alive()) break;
                    const now = Date.now();
                    // If the host throttles the level signal to changes only, a stale reading means silence.
                    const level = now - lastLevelAt > 450 ? 0 : lastLevel;
                    if (!hasSpeech) {
                        if (calibration < 6) {
                            noiseAvg = (noiseAvg * calibration + level) / (calibration + 1);
                            calibration += 1;
                        } else {
                            noiseAvg = noiseAvg * 0.97 + level * 0.03;
                        }
                    }
                    const baseThreshold = Math.min(0.09, Math.max(0.015, noiseAvg * 2.2 + 0.008));
                    const threshold = Math.min(0.25, baseThreshold * thresholdScale);
                    if (debugFlag.Get()) {
                        setDebug(`rms ${level.toFixed(3)} thr ${threshold.toFixed(3)}${hasSpeech ? " speech" : ""}`);
                    }
                    if (level > threshold) {
                        loudFrames += 1;
                        lastLoud = now;
                        if (loudFrames >= confirmFrames) hasSpeech = true;
                    } else {
                        loudFrames = 0;
                    }
                    if (hasSpeech && now - lastLoud > SILENCE_MS) break;
                    if (hasSpeech && now - startedAt > MAX_UTTERANCE_MS) break;
                    if (!hasSpeech && now - startedAt > WAIT_FOR_SPEECH_MS) break;
                    if (now - startedAt > 29500) break;
                }

                if (connection) {
                    try { connection.Disconnect(); } catch { /* already disconnected */ }
                    connection = null;
                }

                if (!alive()) {
                    if (!stopRequested) {
                        try { handle.Cancel(); } catch { /* already stopped */ }
                    }
                    return { type: "cancelled" };
                }

                if (!hasSpeech) {
                    stopRequested = true;
                    try { handle.Cancel(); } catch { /* already stopped */ }
                    return { type: "silence" };
                }

                if (normal) setPhase("transcribing");
                const bytes = await handle.StopAsync();
                stopRequested = true;
                if (!alive()) return { type: "cancelled" };
                if (!bytes || bytes.length < 1000) return { type: "silence" };
                const text = await transcribe(bytes, run);
                if (!alive()) return { type: "cancelled" };
                if (!text) return { type: "silence" };
                return { type: "speech", text };
            } catch (error) {
                if (!stopRequested) {
                    try { handle.Cancel(); } catch { /* already stopped */ }
                }
                throw error;
            } finally {
                if (connection) {
                    try { connection.Disconnect(); } catch { /* already stopped */ }
                }
                if (capture === handle) capture = null;
            }
        })();
        return { promise, cancel };
    }

    /**
     * Keep listening for a barge-in utterance while the agent writes or Talkback speaks.
     * Silence windows simply restart monitoring until canceled or speech arrives.
     */
    function startMonitor(run, options = {}) {
        let stopped = false;
        let current = null;
        const promise = (async () => {
            while (isCurrent(run) && !stopped) {
                const listener = startListener(run, { ...options, normal: false });
                current = listener;
                let result;
                try {
                    result = await listener.promise;
                } catch (error) {
                    current = null;
                    if (stopped || !isCurrent(run)) return { type: "cancelled" };
                    return { type: "error", error };
                }
                current = null;
                if (stopped || !isCurrent(run)) return { type: "cancelled" };
                if (result.type === "speech") return result;
                // silence or a stale cancel: restart until the monitor itself is canceled.
            }
            return { type: "cancelled" };
        })();
        return {
            promise,
            cancel() {
                stopped = true;
                if (current) {
                    try { current.cancel(); } catch { /* already stopped */ }
                }
            },
        };
    }

    /** Race AI work against a barge-in monitor. */
    function raceWithMonitor(monitor, work) {
        return new Promise((resolve, reject) => {
            let settled = false;
            work.then(
                (value) => {
                    if (settled) return;
                    settled = true;
                    try { monitor.cancel(); } catch { /* already canceled */ }
                    resolve({ kind: "work", value });
                },
                (error) => {
                    if (settled) return;
                    settled = true;
                    try { monitor.cancel(); } catch { /* already canceled */ }
                    reject(error);
                },
            );
            monitor.promise.then(
                (result) => {
                    if (settled) return;
                    if (result && result.type === "speech") {
                        settled = true;
                        resolve({ kind: "barge", text: result.text });
                    } else if (result && result.type === "error") {
                        // Microphone monitor failed; let the AI work finish without barge-in.
                        if (result.error) showNotice(result.error);
                    }
                },
                () => { /* monitor promise never rejects */ },
            );
        });
    }

    async function fetchMessages(sessionId) {
        const res = await Server.RequestAsync("GET", `/api/session/${Server.EncodeUri(sessionId)}/message?order=desc&limit=100`);
        if (!res.ok) throw new Error(responseError(res));
        const body = res.json || {};
        return Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
    }

    function turnAlive(run, token) {
        return isCurrent(run) && !token.cancelled;
    }

    /** Send the transcript (queued while busy). Returns the submit timestamp. */
    async function postPrompt(sessionId, text) {
        const submittedAt = Date.now();
        const res = await Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(sessionId)}/prompt`, {
            text,
            delivery: "queue",
        });
        if (!res.ok) throw new Error(responseError(res));
        return submittedAt;
    }

    async function waitForUserMessage(sessionId, text, submittedAt, run, token) {
        const deadline = submittedAt + REPLY_TIMEOUT_MS;
        while (turnAlive(run, token) && Date.now() < deadline) {
            const messages = await fetchMessages(sessionId);
            const found = messages.find(
                (m) => m && m.type === "user" && typeof m.text === "string" && m.text === text && (m.time ? m.time.created : 0) >= submittedAt - 500,
            );
            if (found) return found;
            await task.wait(POLL_SECONDS);
        }
        return null;
    }

    async function waitForReply(sessionId, userMessage, run, token) {
        const deadline = Date.now() + REPLY_TIMEOUT_MS;
        while (turnAlive(run, token) && Date.now() < deadline) {
            const messages = await fetchMessages(sessionId);
            const userIndex = messages.findIndex((m) => m && m.id === userMessage.id);
            if (userIndex >= 0) {
                const after = messages.slice(0, userIndex); // newest first
                const withText = after.find((m) => m && m.type === "assistant" && assistantText(m) !== "");
                const infoRes = await Server.RequestAsync("GET", `/api/session/${Server.EncodeUri(sessionId)}`);
                if (!turnAlive(run, token)) return null;
                const info = infoRes.ok ? (infoRes.json && (infoRes.json.data || infoRes.json)) : null;
                const idleAt = info && info.time ? info.time.idle : undefined;
                if (typeof idleAt === "number" && idleAt >= userMessage.time.created) {
                    if (withText) return assistantText(withText);
                    if (info.outcome === "failed" || info.outcome === "interrupted") {
                        throw new Error("The agent did not finish the turn.");
                    }
                }
            }
            await task.wait(POLL_SECONDS);
        }
        return null;
    }

    function interruptSession(sessionId) {
        try {
            const pending = Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(sessionId)}/interrupt?resume=false`);
            if (pending && typeof pending.catch === "function") pending.catch(() => { /* best effort */ });
        } catch { /* best effort */ }
    }

    async function synthesizeChunk(text) {
        const request = { text };
        const selected = ttsSelection.Get();
        if (typeof selected === "string" && selected !== "" && selected !== "auto") {
            request.voice = selected.startsWith("pocket:") ? selected.slice("pocket:".length) : selected;
        }
        const out = await rpc("talkback", "synthesize", request);
        if (!out || out.ok === false) throw new Error((out && out.error) || "Local text-to-speech failed");
        if (typeof out.audioBase64 !== "string" || out.audioBase64.length === 0) {
            throw new Error("Local text-to-speech returned no audio.");
        }
        return { wav: decodeBase64(out.audioBase64), mime: out.mime || "audio/wav" };
    }

    async function speakReply(replyText, run, token) {
        const alive = () => isCurrent(run) && !(token && token.cancelled);
        const plain = textForSpeech(replyText);
        if (!plain) return;
        // Short chunks keep the CPU Pocket TTS model stable and let the next chunk synthesize
        // while the current one is playing.
        const chunks = splitForSpeech(plain, 240);
        let nextPromise = synthesizeChunk(chunks[0]);
        nextPromise.catch(() => {});
        try {
            for (let i = 0; i < chunks.length; i += 1) {
                if (!alive()) return;
                const current = await nextPromise;
                if (!alive()) return;
                if (i + 1 < chunks.length) {
                    nextPromise = synthesizeChunk(chunks[i + 1]);
                    nextPromise.catch(() => {});
                }
                const played = await Audio.PlayBytesAsync(current.wav, current.mime);
                if (!alive()) return;
                if (played === false) throw new Error("Audio playback is unavailable.");
            }
        } catch (error) {
            try { await nextPromise; } catch { /* ignore the prefetched chunk on failure */ }
            throw error;
        }
    }

    function showNotice(error) {
        const message = error instanceof Error ? error.message : String(error);
        Toast.Error("Talkback", message);
    }

    function captureDraftContext(directory) {
        let model = null;
        let agent = null;
        let dir = directory || "";
        try {
            const selected = Composer.Model();
            if (selected && selected.providerId && selected.modelId) {
                model = {
                    providerId: selected.providerId,
                    modelId: selected.modelId,
                    variant: selected.variant || undefined,
                };
            }
        } catch { /* use the server's default model */ }
        try {
            const selectedAgent = Composer.Agent();
            if (typeof selectedAgent === "string" && selectedAgent.length > 0) agent = selectedAgent;
        } catch { /* use the server's default agent */ }
        if (!dir) {
            try { dir = Composer.Directory() || ""; } catch { /* leave empty */ }
        }
        return { model, agent, directory: dir };
    }

    async function createSessionFromDraft(run, pending) {
        const info = pending || { model: null, agent: null, directory: "" };
        const directory = info.directory || targetDirectory || "";
        const body = {};
        if (directory) body.location = { directory };
        if (info.model && info.model.providerId && info.model.modelId) {
            body.model = { providerID: info.model.providerId, id: info.model.modelId };
            if (info.model.variant) body.model.variant = info.model.variant;
        }
        if (info.agent) body.agent = info.agent;
        const res = await Server.RequestAsync("POST", "/api/session", body);
        if (!res.ok) throw new Error(responseError(res));
        const payload = res.json && typeof res.json === "object" ? (res.json.data || res.json) : null;
        const id = payload && typeof payload.id === "string" ? payload.id : "";
        if (!id) throw new Error("Could not create a new session for Talkback.");
        if (!isCurrent(run)) return null;
        targetSession = id;
        if (directory) targetDirectory = directory;
        try {
            Tabs.Open({ sessionId: id, focus: true });
        } catch { /* the session still works even if the tab cannot be opened */ }
        changed.Fire();
        return id;
    }

    async function runLoop(run) {
        const ready = await ensureTinyAsr(run);
        if (!ready || !isCurrent(run)) return;
        let nextText = null;

        while (isCurrent(run)) {
            let text = nextText;
            nextText = null;

            if (!text) {
                let listened;
                try {
                    const listener = startListener(run, { normal: true });
                    listened = await listener.promise;
                } catch (error) {
                    if (!isCurrent(run)) return;
                    showNotice(error);
                    if (error && error.fatal) {
                        stopAll();
                        return;
                    }
                    setPhase("cooldown");
                    await task.wait(1.0);
                    continue;
                }
                if (!isCurrent(run)) return;
                if (listened.type === "cancelled") return;
                if (listened.type !== "speech") continue;
                text = listened.text;
            }
            if (!text) continue;

            // Started from a new-session draft: create the session on the first utterance.
            if (!targetSession) {
                try {
                    setPhase("waiting");
                    const created = await createSessionFromDraft(run, pendingDraft);
                    if (!created || !isCurrent(run)) return;
                    pendingDraft = null;
                } catch (error) {
                    if (!isCurrent(run)) return;
                    showNotice(error);
                    setPhase("cooldown");
                    await task.wait(1.0);
                    continue;
                }
            }

            const sessionId = targetSession;
            setPhase("waiting");
            let submittedAt;
            try {
                submittedAt = await postPrompt(sessionId, text);
            } catch (error) {
                if (!isCurrent(run)) return;
                showNotice(error);
                setPhase("cooldown");
                await task.wait(1.0);
                continue;
            }
            if (!isCurrent(run)) return;

            // Wait for the reply while listening for a barge-in utterance.
            const turnToken = { cancelled: false };
            const waitWork = (async () => {
                const userMessage = await waitForUserMessage(sessionId, text, submittedAt, run, turnToken);
                if (!turnAlive(run, turnToken)) return { status: "cancelled" };
                if (!userMessage) throw new Error("No reply was received in time.");
                const reply = await waitForReply(sessionId, userMessage, run, turnToken);
                if (!turnAlive(run, turnToken)) return { status: "cancelled" };
                if (!reply) throw new Error("No reply was received in time.");
                return { status: "reply", text: reply };
            })();
            const waitMonitor = startMonitor(run, { thresholdScale: 1.2, confirmFrames: 2 });
            let raced;
            try {
                raced = await raceWithMonitor(waitMonitor, waitWork);
            } catch (error) {
                waitMonitor.cancel();
                if (!isCurrent(run)) return;
                showNotice(error);
                setPhase("cooldown");
                await task.wait(1.0);
                continue;
            }
            if (!isCurrent(run)) {
                waitMonitor.cancel();
                return;
            }

            if (raced.kind === "barge") {
                // User interrupted while the agent was still writing.
                turnToken.cancelled = true;
                waitMonitor.cancel();
                interruptSession(sessionId);
                try { Audio.Stop(); } catch { /* nothing playing */ }
                nextText = raced.text;
                await task.wait(0.15);
                continue;
            }

            waitMonitor.cancel();
            const waited = raced.value;
            if (!waited || waited.status !== "reply" || !waited.text) continue;

            // Speak the reply while still listening for a barge-in utterance.
            setPhase("speaking");
            const speakToken = { cancelled: false };
            const speakWork = (async () => {
                await speakReply(waited.text, run, speakToken);
                return { status: "done" };
            })();
            const speakMonitor = startMonitor(run, { thresholdScale: 1.5, confirmFrames: 3 });
            let speakRace;
            try {
                speakRace = await raceWithMonitor(speakMonitor, speakWork);
            } catch (error) {
                speakMonitor.cancel();
                if (!isCurrent(run)) return;
                showNotice(error);
                setPhase("cooldown");
                await task.wait(1.0);
                continue;
            }
            if (!isCurrent(run)) {
                speakMonitor.cancel();
                return;
            }

            if (speakRace.kind === "barge") {
                // User interrupted while Talkback was speaking.
                speakToken.cancelled = true;
                speakMonitor.cancel();
                interruptSession(sessionId);
                try { Audio.Stop(); } catch { /* nothing playing */ }
                nextText = speakRace.text;
                await task.wait(0.15);
                continue;
            }

            speakMonitor.cancel();
            setPhase("cooldown");
            await task.wait(0.5);
        }
    }

    function stopAll() {
        generation += 1;
        active = false;
        targetSession = "";
        targetDirectory = "";
        pendingDraft = null;
        phase = "idle";
        lastDebug = "";
        const handle = capture;
        capture = null;
        if (handle) {
            try { handle.Cancel(); } catch { /* already stopped */ }
        }
        try { Audio.Stop(); } catch { /* nothing playing */ }
        try { Audio.StopSpeaking(); } catch { /* nothing speaking */ }
        changed.Fire();
    }

    function start(sessionId, directory) {
        generation += 1;
        const run = generation;
        active = true;
        targetSession = typeof sessionId === "string" ? sessionId : "";
        targetDirectory = typeof directory === "string" ? directory : "";
        pendingDraft = targetSession ? null : captureDraftContext(targetDirectory);
        phase = "starting";
        changed.Fire();
        App.Announce("Talkback on", "polite");
        void runLoop(run).catch((error) => {
            if (run === generation) {
                showNotice(error);
                stopAll();
            }
        });
    }

    function toggle(sessionId, directory) {
        const sid = typeof sessionId === "string" ? sessionId : "";
        const dir = typeof directory === "string" ? directory : "";
        const activeHere = active && (sid ? targetSession === sid : targetSession === "" && targetDirectory === dir);
        if (activeHere) {
            stopAll();
            return;
        }
        if (active) stopAll();
        start(sid, dir);
    }

    ctx.AddSlot({
        id: "talkback",
        at: "composer.toolbar",
        order: 32,
        render: (view, props) => {
            const sid = typeof props.sessionId === "string" ? props.sessionId : "";
            const dir = typeof props.directory === "string" ? props.directory : "";
            const activeHere = active && (sid ? targetSession === sid : targetSession === "" && targetDirectory === dir);
            const shownPhase = activeHere ? phase : "idle";
            const slotKey = sid || `draft:${dir}`;
            return view.Memo(
                "talkback",
                `${slotKey}:${activeHere ? 1 : 0}:${shownPhase}:${activeHere && debugFlag.Get() ? lastDebug : ""}`,
                () => {
                    const phaseLabel = PHASE_LABELS[shownPhase] || "Listening…";
                    const debugSuffix = activeHere && debugFlag.Get() && lastDebug ? ` · ${lastDebug}` : "";
                    const label = activeHere
                        ? `Talkback: ${phaseLabel} — click to stop${debugSuffix}`
                        : "Talkback: click to start hands-free voice conversation";
                    return ui.iconButton({
                        key: "talkback-btn",
                        icon: activeHere ? "stop" : "talkback",
                        label,
                        size: "small",
                        variant: activeHere ? "primary" : "ghost",
                        pressed: activeHere,
                        onPress: view.Handler(() => {
                            toggle(sid, dir);
                        }),
                    });
                },
            );
        },
    });

    ctx.AddCommand({
        id: "toggle",
        title: "Talkback: Toggle hands-free voice",
        description: "Listen, send automatically, read the reply aloud, and listen again",
        keywords: "talkback voice hands-free conversation speak listen",
        section: "session",
        requiresSession: true,
        run: () => {
            const session = Sessions.Routed();
            if (!session) {
                Toast.Info("Talkback", "Open a session first.");
                return;
            }
            toggle(session.id, session.directory);
        },
    });

    ctx.AddCommand({
        id: "microphone",
        title: "Talkback: Choose microphone",
        description: "Pick the input device Talkback listens with",
        keywords: "talkback voice microphone input device audio",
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
                    title: "Microphone for Talkback",
                    value: microphone.Get() || "",
                    options: optionsList,
                });
                if (picked === null || picked === undefined) return;
                microphone.Set(picked);
                const chosen = optionsList.find((o) => o.value === picked);
                Toast.Success("Talkback", `Microphone: ${chosen ? chosen.label : picked || "System default"}`);
            } catch (error) {
                showNotice(error);
            }
        },
    });

    ctx.AddCommand({
        id: "tts",
        title: "Talkback: Choose TTS voice",
        description: "Pick Pocket TTS Indonesian (local neural) or the Windows built-in voice",
        keywords: "talkback tts voice engine pocket andika windows speech",
        section: "general",
        run: async () => {
            try {
                const current = ttsSelection.Get() || "auto";
                const picked = await Dialog.SelectAsync({
                    title: "TTS voice for Talkback",
                    value: current,
                    options: TTS_OPTIONS,
                });
                if (picked === null || picked === undefined) return;
                ttsSelection.Set(picked);
                const chosen = TTS_OPTIONS.find((o) => o.value === picked);
                Toast.Success("Talkback", `TTS: ${chosen ? chosen.label : picked}`);
            } catch (error) {
                showNotice(error);
            }
        },
    });

    ctx.AddCommand({
        id: "debug",
        title: "Talkback: Toggle diagnostic overlay",
        description: "Show rms and threshold readings in the Talkback button while listening",
        keywords: "talkback voice debug diagnostics rms threshold",
        section: "general",
        run: () => {
            const next = !debugFlag.Get();
            debugFlag.Set(next);
            lastDebug = "";
            changed.Fire();
            Toast.Info("Talkback", next ? "Diagnostics on" : "Diagnostics off");
        },
    });

    try {
        ctx.Disposing.Connect(() => {
            generation += 1;
            active = false;
            const handle = capture;
            capture = null;
            if (handle) {
                try { handle.Cancel(); } catch { /* already stopped */ }
            }
            try { Audio.Stop(); } catch { /* nothing playing */ }
        });
    } catch {
        /* older host without Disposing */
    }
});
