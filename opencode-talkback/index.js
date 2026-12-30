/**
 * opencode-talkback — server half.
 *
 * Registers a local Windows TTS RPC (`talkback`) that synthesizes speech with the
 * Windows Indonesian voice (Microsoft Andika, id-ID) through WinRT and returns a WAV.
 * The GUI half plays the WAV through the host Audio service.
 *
 * Ported from the DSH plugin `dsh-talkback` (MIT).
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, 'tts-andika.ps1')
const MAX_CHARACTERS = 2000

function powershellPath() {
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
}

async function synthesize(text, signal) {
  if (process.platform !== 'win32') {
    throw new Error('Talkback TTS (Microsoft Andika via WinRT) is only available on Windows.')
  }
  if (typeof text !== 'string' || text.trim() === '') throw new Error('Text is empty')
  if (text.length > MAX_CHARACTERS) throw new Error(`Text exceeds ${MAX_CHARACTERS} characters for one Windows TTS request`)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'opencode-talkback-'))
  const textFile = path.join(dir, 'text.txt')
  const wavFile = path.join(dir, 'speech.wav')
  try {
    await writeFile(textFile, text, 'utf8')
    await new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(powershellPath(), [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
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
        finish(reject, Object.assign(new Error('Windows TTS aborted'), { name: 'AbortError' }))
      }
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      child.stderr.on('data', (chunk) => { if (diagnostic.length < 4096) diagnostic += chunk.toString('utf8') })
      child.on('error', (error) => finish(reject, new Error(`cannot start Windows TTS: ${error.message}`)))
      child.on('close', (code) => {
        if (signal?.aborted) { finish(reject, Object.assign(new Error('Windows TTS aborted'), { name: 'AbortError' })); return }
        if (code !== 0) {
          const line = diagnostic.trim().split(/\r?\n/).find((l) => l.trim().length > 0) || ''
          finish(reject, new Error(`Windows TTS failed${line ? `: ${line.trim()}` : ` (exit ${code})`}`))
        } else {
          finish(resolve)
        }
      })
    })
    if (signal?.aborted) throw Object.assign(new Error('Windows TTS aborted'), { name: 'AbortError' })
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
    const registration = await ctx.rpc.register(TalkbackRpc, {
      synthesize: async (input, call) => {
        try {
          const voice = input.voice === undefined || input.voice === '' || input.voice === 'andika'
            ? 'andika'
            : input.voice
          if (voice !== 'andika') {
            return { ok: false, error: `Unsupported voice: ${voice} (only "andika" is offered)` }
          }
          const wav = await synthesize(input.text, call?.signal)
          return { ok: true, mime: 'audio/wav', audioBase64: wav.toString('base64'), characters: input.text.length }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
    })
    return async () => {
      try { await registration?.dispose?.() } catch { /* best effort */ }
    }
  },
}
