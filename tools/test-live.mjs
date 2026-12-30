/**
 * Live smoke test against a running OpenCode server with both plugins loaded.
 *   node tools/test-live.mjs
 *
 * Reads ~/.config/opencode/service.json, synthesizes an Indonesian sentence through the
 * `talkback` RPC, then transcribes that WAV through the `tinyasr` RPC. Audio stays local.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const serviceFiles = [
  path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json'),
  path.join(os.homedir(), '.config', 'opencode', 'service.json'),
]
let port = process.env.OPENCODE_PORT || 4096
let password = process.env.OPENCODE_PASSWORD || ''
for (const serviceFile of serviceFiles) {
  try {
    const service = JSON.parse(fs.readFileSync(serviceFile, 'utf8'))
    if (service.url) {
      serviceFiles.foundUrl = service.url
    }
    if (service.port) port = service.port
    else if (service.url) port = new URL(service.url).port
    if (service.password) password = service.password
    break
  } catch {
    /* try the next location */
  }
}
const base = (process.env.OPENCODE_SERVER || serviceFiles.foundUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '')
const headers = { 'Content-Type': 'application/json' }
if (password) headers.Authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')

async function rpc(id, method, input) {
  const res = await fetch(`${base}/api/rpc/${id}/${method}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ input: input ?? {} }),
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = null }
  if (!res.ok) throw new Error(`${id}.${method} -> HTTP ${res.status}: ${text.slice(0, 300)}`)
  return json && json.output !== undefined ? json.output : json && json.data && json.data.output !== undefined ? json.data.output : json
}

console.log(`Server: ${base}`)
let status = await rpc('tinyasr', 'status', {})
console.log('tinyasr.status:', JSON.stringify(status))
if (!status.ready) {
  console.log('Model not ready, starting prepare…')
  await rpc('tinyasr', 'prepare', { retry: true })
  for (let i = 0; i < 600; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    status = await rpc('tinyasr', 'status', {})
    if (status.ready) break
    if (status.phase === 'failed') throw new Error(`TinyASR prepare failed: ${status.message}`)
    if (i % 10 === 0) console.log('  ', status.phase, status.resource || '', status.completedBytes || '', '/', status.totalBytes || '')
  }
  if (!status.ready) throw new Error('TinyASR did not become ready in time')
}

const sentence = 'Halo, apa kabar? Ini adalah tes suara Bahasa Indonesia.'
const ttsStarted = Date.now()
const speech = await rpc('talkback', 'synthesize', { text: sentence })
const ttsSeconds = ((Date.now() - ttsStarted) / 1000).toFixed(2)
if (!speech || speech.ok === false) throw new Error(`Talkback TTS failed: ${speech && speech.error}`)
const wav = Buffer.from(speech.audioBase64, 'base64')
console.log(`talkback.synthesize: ${wav.length} bytes WAV, engine=${speech.engine || '?'}${speech.fallback ? ' (fallback)' : ''}, ${ttsSeconds}s`)
if (wav.subarray(0, 4).toString('ascii') !== 'RIFF') throw new Error('TTS did not return a RIFF WAV')

// TinyASR's RPC expects canonical 16 kHz mono PCM16 WAV; resample the TTS output if needed.
const sampleRate = wav.readUInt32LE(24)
const channels = wav.readUInt16LE(22)
let pcm16k = wav
if (sampleRate !== 16000 || channels !== 1) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-live-'))
  const input = path.join(tmp, 'tts.wav')
  const output = path.join(tmp, 'tts16k.wav')
  fs.writeFileSync(input, wav)
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', input, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', output])
  pcm16k = fs.readFileSync(output)
  fs.rmSync(tmp, { recursive: true, force: true })
}

const result = await rpc('tinyasr', 'transcribe', { audioBase64: pcm16k.toString('base64'), format: 'wav', language: 'id' })
if (!result || result.ok === false) throw new Error(`TinyASR transcribe failed: ${result && result.error}`)
console.log(`tinyasr.transcribe: "${result.text}" (${result.audioSeconds.toFixed(2)}s audio, ${result.inferenceSeconds.toFixed(3)}s inference)`)
if (!/bahasa\s+indonesia/i.test(result.text)) throw new Error('Transcript did not contain "Bahasa Indonesia"; the local voice pipeline may be misconfigured')
console.log('live voice RPC smoke test passed')
