/**
 * opencode-talkback — server half.
 *
 * Registers a local TTS RPC (`talkback`) for Talkback.
 *
 * Default engine: Kyutai Pocket TTS Indonesian (fine-tune anak10thn/pocket-tts-indonesian,
 * CC-BY-4.0, 6-layer student trained on 502 h LEMAS speech). It runs on CPU in a persistent
 * Python worker (~0.7x realtime here) and needs no GPU or cloud service.
 *
 * Fallback engine: Windows Indonesian voice (Microsoft Andika) via WinRT, used when the
 * Pocket worker is unavailable or when the caller asks for voice "andika".
 *
 * Configuration is read from `~/.local/share/opencode/voice/tts.json` (and plugin options):
 *   { "engine": "pocket" | "andika", "python": "...python.exe", "hfHome": "...", "voice": "v0" }
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ANDIKA_SCRIPT = path.join(HERE, 'tts-andika.ps1')
const POCKET_SCRIPT = path.join(HERE, 'pocket_tts_worker.py')
const POCKET_VOICES = path.join(HERE, 'voices')
const TTS_CONFIG_FILE = path.join(os.homedir(), '.local', 'share', 'opencode', 'voice', 'tts.json')
const POCKET_MODEL_CONFIG = 'hf://anak10thn/pocket-tts-indonesian/indonesian_6l.yaml@17257664e384561c957b02ac92edd1a24807f0e5'
const MAX_CHARACTERS = 2000
const POCKET_START_TIMEOUT_MS = 180000
const POCKET_REQUEST_TIMEOUT_MS = 120000

function loadTtsConfig() {
  try {
    let raw = readFileSync(TTS_CONFIG_FILE, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1) // strip UTF-8 BOM from PowerShell writes
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function findPython(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    if (candidate === 'python' || candidate === 'python3') return candidate
    if (existsSync(candidate)) return candidate
  }
  return ''
}

function abortError(message = 'TTS aborted') {
  return Object.assign(new Error(message), { name: 'AbortError' })
}

function tail(text, max = 500) {
  const trimmed = String(text || '').trim()
  return trimmed.length > max ? trimmed.slice(-max) : trimmed
}

/* ------------------------------------------------------------------ Pocket TTS worker */

class PocketWorker {
  constructor(options) {
    this.options = options
    this.child = null
    this.ready = false
    this.readyPromise = null
    this.disabled = false
    this.lastError = ''
    this.nextId = 1
    this.pending = new Map()
    this.chain = Promise.resolve()
    this.stderr = ''
  }

  ensureStarted() {
    if (this.ready && this.child) return Promise.resolve()
    if (this.disabled) return Promise.reject(new Error(this.lastError || 'Pocket TTS is unavailable'))
    if (this.readyPromise) return this.readyPromise
    if (!this.options.python) {
      this.disabled = true
      this.lastError = 'Pocket TTS Python interpreter was not found. Run tools/install-pocket-tts.ps1 or set "python" in tts.json.'
      return Promise.reject(new Error(this.lastError))
    }
    if (!existsSync(POCKET_SCRIPT)) {
      this.disabled = true
      this.lastError = `Pocket TTS worker script is missing: ${POCKET_SCRIPT}`
      return Promise.reject(new Error(this.lastError))
    }

    this.readyPromise = new Promise((resolve, reject) => {
      let settled = false
      let stderr = ''
      const args = [
        '-u', POCKET_SCRIPT,
        '--voices-dir', POCKET_VOICES,
        '--config', this.options.configUrl || POCKET_MODEL_CONFIG,
        '--eos-threshold', String(this.options.eosThreshold ?? -6.0),
      ]
      const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' }
      if (this.options.hfHome) env.HF_HOME = this.options.hfHome
      if (this.options.hfEndpoint) env.HF_ENDPOINT = this.options.hfEndpoint
      let child
      try {
        child = spawn(this.options.python, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env })
      } catch (error) {
        settled = true
        this.disabled = true
        this.lastError = `cannot start Pocket TTS worker: ${error.message}`
        this.readyPromise = null
        reject(new Error(this.lastError))
        return
      }
      this.child = child
      this.stderr = ''

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.disabled = true
        this.lastError = `Pocket TTS worker did not become ready in time.${stderr.trim() ? ` ${tail(stderr)}` : ''}`
        try { child.kill() } catch { /* already gone */ }
        this.child = null
        this.ready = false
        this.readyPromise = null
        reject(new Error(this.lastError))
      }, POCKET_START_TIMEOUT_MS)
      timer.unref?.()

      const failStart = (message) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.disabled = true
        this.lastError = message
        try { child.kill() } catch { /* already gone */ }
        this.child = null
        this.ready = false
        this.readyPromise = null
        reject(new Error(message))
      }

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
        if (stderr.length > 8192) stderr = stderr.slice(-8192)
        this.stderr = stderr
      })
      child.on('error', (error) => failStart(`cannot start Pocket TTS worker: ${error.message}`))
      child.on('exit', (code, signal) => {
        const wasReady = settled && this.ready
        if (!settled) {
          failStart(`Pocket TTS worker exited before ready (code ${code ?? signal}).${stderr.trim() ? ` ${tail(stderr)}` : ''}`)
          return
        }
        if (this.child === child) {
          this.child = null
          this.ready = false
          this.readyPromise = null
        }
        if (this.pending.size > 0) {
          const error = new Error(`Pocket TTS worker stopped (code ${code ?? signal}).${stderr.trim() ? ` ${tail(stderr)}` : ''}`)
          for (const entry of [...this.pending.values()]) entry.reject(error)
          this.pending.clear()
        }
        if (wasReady) this.stderr = ''
      })

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl.on('line', (line) => {
        const raw = line.trim()
        if (!raw) return
        let message
        try {
          message = JSON.parse(raw)
        } catch {
          return // ignore any stray non-protocol output
        }
        if (message.ready === false) {
          failStart(`Pocket TTS worker failed to start: ${message.error || 'unknown error'}`)
          return
        }
        if (message.ready === true) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.ready = true
          this.disabled = false
          resolve()
          return
        }
        const entry = this.pending.get(message.id)
        if (!entry) return
        if (message.ok === false) entry.reject(new Error(message.error || 'Pocket TTS synthesis failed'))
        else if (typeof message.audioBase64 === 'string' && message.audioBase64.length > 0) entry.resolve(Buffer.from(message.audioBase64, 'base64'))
        else entry.reject(new Error('Pocket TTS worker returned no audio'))
      })
    })
    return this.readyPromise
  }

  sendRequest(text, voice, signal) {
    return new Promise((resolve, reject) => {
      const child = this.child
      if (!child) {
        reject(new Error('Pocket TTS worker is not running'))
        return
      }
      const id = this.nextId++
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        fn(value)
      }
      const onAbort = () => {
        finish(reject, abortError('Pocket TTS synthesis aborted'))
        // Kill the worker so an in-flight generation stops; the next request restarts it.
        try { child.kill() } catch { /* already gone */ }
      }
      const timer = setTimeout(() => {
        finish(reject, new Error('Pocket TTS synthesis timed out'))
        try { child.kill() } catch { /* already gone */ }
      }, POCKET_REQUEST_TIMEOUT_MS)
      timer.unref?.()
      if (signal) {
        if (signal.aborted) {
          finish(reject, abortError())
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, {
        resolve: (buffer) => finish(resolve, buffer),
        reject: (error) => finish(reject, error),
      })
      try {
        child.stdin.write(JSON.stringify({ id, text, voice }) + '\n')
      } catch (error) {
        finish(reject, new Error(`cannot write to Pocket TTS worker: ${error.message}`))
      }
    })
  }

  /** Serialized request queue so one worker generates one utterance at a time. */
  synthesize(text, voice, signal) {
    const run = async () => {
      if (signal?.aborted) throw abortError()
      await this.ensureStarted()
      if (signal?.aborted) throw abortError()
      return await this.sendRequest(text, voice, signal)
    }
    const result = this.chain.then(run, run)
    this.chain = result.then(() => undefined, () => undefined)
    return result
  }

  dispose() {
    const child = this.child
    this.child = null
    this.ready = false
    this.readyPromise = null
    this.disabled = true
    if (child) {
      try { child.kill() } catch { /* already gone */ }
    }
    for (const entry of [...this.pending.values()]) entry.reject(new Error('Pocket TTS worker disposed'))
    this.pending.clear()
  }
}

/* ------------------------------------------------------------------ Windows Andika fallback */

function powershellPath() {
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
}

async function synthesizeAndika(text, signal) {
  if (process.platform !== 'win32') {
    throw new Error('The Andika fallback is only available on Windows.')
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opencode-talkback-'))
  const textFile = path.join(dir, 'text.txt')
  const wavFile = path.join(dir, 'speech.wav')
  try {
    await writeFile(textFile, text, 'utf8')
    await new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(powershellPath(), [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ANDIKA_SCRIPT,
          '-TextFile', textFile, '-OutFile', wavFile,
        ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      } catch (error) {
        reject(new Error(`cannot start Windows TTS: ${error.message}`))
        return
      }
      let diagnostic = ''
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        fn(value)
      }
      const onAbort = () => {
        try { child.kill() } catch { /* already gone */ }
        finish(reject, abortError('Windows TTS aborted'))
      }
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      child.stderr.on('data', (chunk) => { if (diagnostic.length < 4096) diagnostic += chunk.toString('utf8') })
      child.on('error', (error) => finish(reject, new Error(`cannot start Windows TTS: ${error.message}`)))
      child.on('close', (code) => {
        if (signal?.aborted) { finish(reject, abortError('Windows TTS aborted')); return }
        if (code !== 0) {
          const line = diagnostic.trim().split(/\r?\n/).find((l) => l.trim().length > 0) || ''
          finish(reject, new Error(`Windows TTS failed${line ? `: ${line.trim()}` : ` (exit ${code})`}`))
        } else {
          finish(resolve)
        }
      })
    })
    if (signal?.aborted) throw abortError('Windows TTS aborted')
    const wav = await readFile(wavFile)
    if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('Windows TTS returned an invalid WAV file')
    }
    return wav
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** RPC contract served by this plugin. */
const TalkbackRpc = {
  id: 'talkback',
  methods: {
    synthesize: {
      input: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          voice: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      output: { type: 'object' },
    },
  },
  events: {},
}

export default {
  id: 'opencode-talkback',
  async setup(ctx) {
    if (!ctx?.rpc || typeof ctx.rpc.register !== 'function') {
      console.error('[talkback] host does not expose ctx.rpc.register; TTS RPC is unavailable')
      return
    }
    const options = ctx.options && typeof ctx.options === 'object' ? ctx.options : {}
    const config = loadTtsConfig()
    const configuredEngine = String(options.ttsEngine || options.engine || config.engine || 'pocket').toLowerCase()
    const engine = configuredEngine === 'andika' ? 'andika' : 'pocket'
    const voiceDefault = typeof options.voice === 'string' && options.voice ? options.voice : typeof config.voice === 'string' && config.voice ? config.voice : 'v0'
    const python = findPython([
      options.python,
      process.env.OPENCODE_TTS_PYTHON,
      config.python,
      path.join(os.homedir(), '.local', 'share', 'opencode', 'voice', 'pocket-tts', 'pocket-venv', 'Scripts', 'python.exe'),
      path.join(os.homedir(), '.local', 'share', 'opencode', 'voice', 'pocket-venv', 'Scripts', 'python.exe'),
      '/usr/bin/python3',
      'python3',
    ])
    const worker = new PocketWorker({
      python,
      hfHome: options.hfHome || config.hfHome || process.env.HF_HOME || '',
      hfEndpoint: options.hfEndpoint || config.hfEndpoint || '',
      eosThreshold: typeof options.eosThreshold === 'number' ? options.eosThreshold : typeof config.eosThreshold === 'number' ? config.eosThreshold : -6.0,
      configUrl: options.pocketModel || config.pocketModel || POCKET_MODEL_CONFIG,
    })

    const registration = await ctx.rpc.register(TalkbackRpc, {
      synthesize: async (input, call) => {
        const text = typeof input?.text === 'string' ? input.text : ''
        const requestedVoice = typeof input?.voice === 'string' ? input.voice.trim() : ''
        try {
          if (text.trim() === '') throw new Error('Text is empty')
          if (text.length > MAX_CHARACTERS) throw new Error(`Text exceeds ${MAX_CHARACTERS} characters for one TTS request`)
          // An explicit voice from the GUI (v0-v3 or "andika") overrides the default engine in tts.json.
          const forceAndika = requestedVoice === 'andika' || (engine === 'andika' && requestedVoice === '')
          if (!forceAndika) {
            try {
              const wav = await worker.synthesize(text, requestedVoice || voiceDefault, call?.signal)
              return { ok: true, engine: 'pocket', mime: 'audio/wav', audioBase64: wav.toString('base64'), characters: text.length }
            } catch (error) {
              if (call?.signal?.aborted || process.platform !== 'win32') throw error
              const wav = await synthesizeAndika(text, call?.signal)
              return {
                ok: true,
                engine: 'andika',
                fallback: true,
                warning: `Pocket TTS unavailable, used Windows Andika instead: ${error instanceof Error ? error.message : String(error)}`,
                mime: 'audio/wav',
                audioBase64: wav.toString('base64'),
                characters: text.length,
              }
            }
          }
          if (requestedVoice && requestedVoice !== 'andika') {
            return { ok: false, error: `Unsupported voice for the Andika engine: ${requestedVoice}` }
          }
          const wav = await synthesizeAndika(text, call?.signal)
          return { ok: true, engine: 'andika', mime: 'audio/wav', audioBase64: wav.toString('base64'), characters: text.length }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
    })
    return async () => {
      try { await registration?.dispose?.() } catch { /* best effort */ }
      worker.dispose()
    }
  },
}
