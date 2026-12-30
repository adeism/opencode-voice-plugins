/**
 * opencode-tinyasr-voice — server half.
 *
 * A local, on-device TinyASR recognizer exposed to OpenCode through a plugin RPC
 * (`tinyasr`). Audio never leaves the machine. Model assets are downloaded on demand
 * from Hugging Face / HF-Mirror, verified against pinned SHA-256 hashes, and piped
 * through a small one-shot native helper (bin/tinyasr-helper.exe).
 *
 * Ported from the DSH plugin `dsh-tinyasr-voice` (MIT).
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Hugging Face revision of TelegramMessenger/TinyASR the hashes below were pinned from. */
const REVISION = '0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239'
const REPO = 'TelegramMessenger/TinyASR'
const DEFAULT_SOURCES = ['https://huggingface.co', 'https://hf-mirror.com']
const DEFAULT_PACK = 'id-ms'
const MAX_STDOUT_BYTES = 1 << 20
const MAX_STDERR_BYTES = 64 * 1024
const MAX_AUDIO_BYTES = 40 * 1024 * 1024

/** Quantized INT4 recognizer packs on Hugging Face: base language codes in each pack. */
const PACK_LANGUAGES = {
  am: ['am'], ar: ['ar'], be: ['be'], 'bg-sr-hr-bs-sl-mk': ['bg', 'sr', 'hr', 'bs', 'sl', 'mk'],
  bn: ['bn'], el: ['el'], 'en-es-it-pt': ['en', 'es', 'it', 'pt'], 'en-fa': ['en', 'fa'], 'en-km': ['en', 'km'],
  'en-ru-uk': ['en', 'ru', 'uk'], fa: ['fa'], 'fr-de': ['fr', 'de'], 'gu-bn-pa-si-or-as': ['gu', 'bn', 'pa', 'si', 'or', 'as'],
  he: ['he'], 'hi-mr-ur': ['hi', 'mr', 'ur'], 'hu-fi-et': ['hu', 'fi', 'et'], 'id-ms': ['id', 'ms'], ja: ['ja'],
  'ka-hy': ['ka', 'hy'], 'kk-ky': ['kk', 'ky'], ko: ['ko'], ku: ['ku'], 'lt-lv': ['lt', 'lv'], mn: ['mn'], my: ['my'],
  'nl-sv-no-da-is-af': ['nl', 'sv', 'no', 'da', 'is', 'af'], 'pl-cs-sk': ['pl', 'cs', 'sk'], 'ro-sq': ['ro', 'sq'],
  'ta-te-kn-ml': ['ta', 'te', 'kn', 'ml'], tg: ['tg'], 'th-lo': ['th', 'lo'], tk: ['tk'], 'tr-az': ['tr', 'az'],
  'tt-ba': ['tt', 'ba'], uz: ['uz'], vi: ['vi'], yue: ['yue'], zh: ['zh'],
}

/** Expected sizes and SHA-256 digests of the compressed assets at REVISION. */
const PACK_ASSETS = {
  am: [36730123, '51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827'],
  ar: [31288180, 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3'],
  be: [36771925, '550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744'],
  'bg-sr-hr-bs-sl-mk': [36792910, '5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189'],
  bn: [35834382, 'acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791'],
  el: [35845004, 'd3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361'],
  'en-es-it-pt': [32201841, '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20'],
  'en-fa': [30111631, '026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411'],
  'en-km': [30127841, '3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590'],
  'en-ru-uk': [33400935, '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53'],
  fa: [35815690, '88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f'],
  'fr-de': [32274593, 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226'],
  'gu-bn-pa-si-or-as': [38290793, '5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d'],
  he: [37799563, 'dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365'],
  'hi-mr-ur': [31845582, 'e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed'],
  'hu-fi-et': [37774766, '1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353'],
  'id-ms': [31307736, '5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac'],
  ja: [38764152, 'a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7'],
  'ka-hy': [36813389, '28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b'],
  'kk-ky': [37766858, '9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12'],
  ko: [37771646, '90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0'],
  ku: [36787158, '142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8'],
  'lt-lv': [36807639, '908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991'],
  mn: [36715471, '4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295'],
  my: [35838550, 'd0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce'],
  'nl-sv-no-da-is-af': [38278216, 'f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234'],
  'pl-cs-sk': [31813763, '66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd'],
  'ro-sq': [36809390, '3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91'],
  'ta-te-kn-ml': [38749394, '650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853'],
  tg: [36742394, '362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69'],
  'th-lo': [36804870, '0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8'],
  tk: [36778359, '17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967'],
  'tr-az': [31313496, '8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78'],
  'tt-ba': [37754681, '3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052'],
  uz: [34192838, '28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546'],
  vi: [36794068, '57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe'],
  yue: [39728127, '8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e'],
  zh: [37248428, '533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59'],
}
const VAD_ASSET = { fileName: 'silero_vad.onnx', remote: 'models/silero_vad.onnx.gz', size: 1936861, sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13' }
const PARA_ASSET = { fileName: 'tinypar.tpar', remote: 'models/tinypar.tpar.gz', size: 714826, sha256: 'cc84c450dd4e4fd84932e09f1e4154cced22ce2026a2e949d26ceeca072a4d50' }

function defaultDataRoot() {
  if (process.env.OPENCODE_TINYASR_DATA) return path.resolve(process.env.OPENCODE_TINYASR_DATA)
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'voice', 'tinyasr')
}

async function fileExists(file) {
  try {
    const s = await stat(file)
    return s.isFile() && s.size > 0
  } catch {
    return false
  }
}

function helperFileName() {
  return process.platform === 'win32' ? 'tinyasr-helper.exe' : 'tinyasr-helper'
}

/** Spawn the helper, feed optional stdin bytes, and collect bounded stdout/stderr. */
function spawnHelper(exe, args, { stdin, timeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      reject(new Error(`cannot start TinyASR helper: ${error.message}`))
      return
    }
    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let timer
    let settled = false
    const abortError = () => Object.assign(new Error('TinyASR helper aborted'), { name: 'AbortError' })
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      try { child.kill() } catch { /* already gone */ }
      reject(error)
    }
    const onAbort = () => fail(abortError())
    if (signal !== undefined) {
      if (signal.aborted) { fail(abortError()); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => fail(new Error('TinyASR helper timed out')), timeoutMs)
      timer.unref?.()
    }
    child.stdout.on('data', (chunk) => {
      if (outBytes < MAX_STDOUT_BYTES) { outChunks.push(chunk); outBytes += chunk.length }
    })
    child.stderr.on('data', (chunk) => {
      if (errBytes < MAX_STDERR_BYTES) { errChunks.push(chunk); errBytes += chunk.length }
    })
    child.on('error', (error) => fail(new Error(`cannot start TinyASR helper: ${error.message}`)))
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') })
    })
    child.stdin.on('error', () => { /* helper exited early; reported via close/stderr */ })
    child.stdin.end(stdin)
  })
}

/**
 * Decode a canonical or chunked 16 kHz mono PCM16 WAV into f32le samples.
 */
function decodeWave(audio) {
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  if (data.length < 44 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Audio must be a 16 kHz mono PCM16 WAV recording')
  }
  let fmt
  let pcmData
  let offset = 12
  while (offset + 8 <= data.length) {
    const id = data.toString('ascii', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    const body = offset + 8
    const end = Math.min(data.length, body + size)
    if (id === 'fmt ') {
      fmt = {
        audioFormat: data.readUInt16LE(body),
        channels: data.readUInt16LE(body + 2),
        sampleRate: data.readUInt32LE(body + 4),
        bits: data.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      pcmData = data.subarray(body, end)
      break
    }
    offset = body + size + (size % 2)
  }
  if (!fmt || !pcmData) throw new Error('Audio WAV has no fmt or data chunk')
  if (fmt.audioFormat !== 1 || fmt.channels !== 1 || fmt.sampleRate !== 16000 || fmt.bits !== 16) {
    throw new Error('Audio must be 16 kHz mono 16-bit PCM')
  }
  const samples = Math.floor(pcmData.length / 2)
  if (samples < 160) throw new Error('Recording is too short')
  const out = Buffer.allocUnsafe(samples * 4)
  for (let i = 0; i < samples; i += 1) out.writeFloatLE(pcmData.readInt16LE(i * 2) / 32768, i * 4)
  return { pcm: out, seconds: samples / 16000 }
}

/** Convert raw little-endian PCM16 samples into f32le samples. */
function decodePcm16(audio) {
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  const samples = Math.floor(data.length / 2)
  if (samples < 160) throw new Error('Recording is too short')
  const out = Buffer.allocUnsafe(samples * 4)
  for (let i = 0; i < samples; i += 1) out.writeFloatLE(data.readInt16LE(i * 2) / 32768, i * 4)
  return { pcm: out, seconds: samples / 16000 }
}

class TinyAsrProvider {
  constructor(config = {}) {
    this.dataRoot = path.resolve(typeof config.dataRoot === 'string' && config.dataRoot.length > 0 ? config.dataRoot : defaultDataRoot())
    this.modelDir = path.join(this.dataRoot, 'models')
    this.helperPath = path.join(HERE, 'bin', helperFileName())
    const sources = Array.isArray(config.downloadSources) && config.downloadSources.length > 0 ? config.downloadSources : DEFAULT_SOURCES
    this.sources = sources.map((s) => new URL(s).origin)
    this.paragraphs = config.paragraphs !== false
    this.threads = Number.isInteger(config.threads) && config.threads > 0 ? config.threads : Math.max(1, Math.min(4, os.cpus()?.length ?? 2))
    this.beam = Number.isInteger(config.beam) && config.beam > 0 ? config.beam : 4
    this.inferenceTimeoutMs = Number.isInteger(config.inferenceTimeoutMs) && config.inferenceTimeoutMs > 0 ? config.inferenceTimeoutMs : 300000

    const names = Array.isArray(config.packs) && config.packs.length > 0 ? config.packs : [DEFAULT_PACK]
    this.packs = names.map((name) => {
      const digest = PACK_ASSETS[name]
      if (!digest) throw new Error(`Unknown TinyASR model pack: ${name}. Known packs: ${Object.keys(PACK_ASSETS).join(', ')}`)
      return { name, languages: PACK_LANGUAGES[name], remote: `models/${name}.tzf.gz`, size: digest[0], sha256: digest[1], file: `${name}.tzf` }
    })
    this.languages = Array.isArray(config.languages) && config.languages.length > 0
      ? config.languages
      : [...new Set(this.packs.flatMap((p) => p.languages))]
    this.defaultLanguage = typeof config.defaultLanguage === 'string' && config.defaultLanguage.length > 0
      ? config.defaultLanguage
      : this.languages[0]

    this.providerId = typeof config.providerId === 'string' && config.providerId.length > 0 ? config.providerId : 'tinyasr-local'
    this.listeners = new Set()
    this.state = { phase: 'checking' }
    this.task = null
    this.abort = null
  }

  assets() {
    const list = this.packs.map((p) => ({
      kind: 'model', fileName: `${p.name}.tzf`, remote: p.remote, size: p.size, sha256: p.sha256,
      dest: path.join(this.modelDir, p.file),
    }))
    list.push({ kind: 'vad', fileName: VAD_ASSET.fileName, remote: VAD_ASSET.remote, size: VAD_ASSET.size, sha256: VAD_ASSET.sha256, dest: path.join(this.modelDir, VAD_ASSET.fileName) })
    if (this.paragraphs) {
      list.push({ kind: 'model', fileName: PARA_ASSET.fileName, remote: PARA_ASSET.remote, size: PARA_ASSET.size, sha256: PARA_ASSET.sha256, dest: path.join(this.modelDir, PARA_ASSET.fileName) })
    }
    return list
  }

  snapshot() {
    return {
      ...this.state,
      ready: this.state.phase === 'ready',
      packs: this.packs.map((p) => p.name),
      languages: ['auto', ...this.languages],
      defaultLanguage: this.defaultLanguage,
      providerId: this.providerId,
    }
  }

  setPhase(phase) {
    this.state = phase
  }

  /* ------------------------------------------------------------------ inspection and preparation */

  async inspect() {
    try {
      if (!(await fileExists(this.helperPath))) {
        this.setPhase({ phase: 'failed', message: `TinyASR helper is missing from the plugin install (${this.helperPath}).` })
        return this.snapshot()
      }
      const present = await Promise.all(this.assets().map((a) => fileExists(a.dest)))
      if (this.task === null) {
        this.setPhase({ phase: present.every(Boolean) ? 'ready' : 'unprepared' })
      }
    } catch (error) {
      this.setPhase({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
    return this.snapshot()
  }

  /** Start preparation in the background. Returns immediately. */
  prepare(options = {}) {
    if (this.state.phase === 'ready' || this.task !== null) return this.snapshot()
    const source = options?.downloadSource
    if (source !== undefined && !this.sources.includes(source)) {
      this.setPhase({ phase: 'failed', message: `Unsupported download source: ${source}` })
      return this.snapshot()
    }
    this.abort = new AbortController()
    this.task = this.runPrepare({ manualSource: source, signal: this.abort.signal })
      .catch(() => { /* runPrepare records its own failure state */ })
      .finally(() => { this.task = null; this.abort = null })
    return this.snapshot()
  }

  async cancel() {
    if (this.abort !== null) this.abort.abort()
    if (this.task !== null) await this.task
  }

  async dispose() {
    await this.cancel()
    this.listeners.clear()
  }

  abortError() {
    return Object.assign(new Error('TinyASR preparation aborted'), { name: 'AbortError' })
  }

  async runPrepare({ manualSource, signal }) {
    this.setPhase({ phase: 'checking', startedAt: Date.now() })
    try {
      if (!(await fileExists(this.helperPath))) throw new Error(`TinyASR helper is missing from the plugin install (${this.helperPath}).`)
      await mkdir(this.modelDir, { recursive: true })
      const assets = this.assets()
      const missing = []
      for (const asset of assets) {
        if (!(await fileExists(asset.dest))) missing.push(asset)
      }
      if (missing.length === 0) {
        this.setPhase({ phase: 'ready' })
        return
      }
      for (const asset of missing) {
        if (signal.aborted) throw this.abortError()
        const origins = manualSource === undefined ? this.sources : [manualSource]
        let lastError
        for (const origin of origins) {
          if (signal.aborted) throw this.abortError()
          const url = `${origin}/${REPO}/resolve/${REVISION}/${asset.remote}`
          let lastProgress = 0
          const onProgress = (completed, total) => {
            const now = Date.now()
            if (now - lastProgress < 200 && completed !== total) return
            lastProgress = now
            this.setPhase({ phase: 'downloading', resource: asset.fileName, completedBytes: completed, totalBytes: total })
          }
          try {
            await this.downloadAsset(url, asset, signal, onProgress)
            lastError = undefined
            break
          } catch (error) {
            if (signal.aborted || error?.name === 'AbortError') throw this.abortError()
            lastError = error
          }
        }
        if (lastError !== undefined) throw new Error(`Could not prepare ${asset.fileName}: ${lastError.message}`)
      }
      if (signal.aborted) throw this.abortError()
      this.setPhase({ phase: 'loading', startedAt: Date.now() })
      const check = await spawnHelper(this.helperPath, ['langs', '--asr', this.modelPath(this.packs[0]), '--vad', this.vadPath()], { timeoutMs: 120000, signal })
      if (check.code !== 0) throw new Error(`TinyASR model check failed: ${(check.stderr || check.stdout).trim() || `exit ${check.code}`}`)
      this.setPhase({ phase: 'ready' })
    } catch (error) {
      const aborted = signal.aborted || error?.name === 'AbortError'
      this.setPhase(aborted ? { phase: 'unprepared' } : { phase: 'failed', message: error instanceof Error ? error.message : String(error) })
    }
  }

  async downloadAsset(url, asset, signal, onProgress) {
    const dest = asset.dest
    const tmpGz = `${dest}.download.tmp`
    const tmpOut = `${dest}.gunzip.tmp`
    const ac = new AbortController()
    const onAbort = () => ac.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const res = await fetch(url, { signal: ac.signal, redirect: 'follow', headers: { 'user-agent': 'opencode-tinyasr-voice/0.1.0' } })
      if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status} from ${new URL(url).origin}`)
      const reader = res.body.getReader()
      const hash = createHash('sha256')
      const sink = createWriteStream(tmpGz)
      let received = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          const chunk = Buffer.from(value)
          received += chunk.length
          hash.update(chunk)
          if (!sink.write(chunk)) await once(sink, 'drain')
          onProgress(received, asset.size)
        }
        await new Promise((resolve, reject) => sink.end((error) => (error ? reject(error) : resolve())))
      } catch (error) {
        sink.destroy()
        throw error
      }
      if (received !== asset.size || hash.digest('hex') !== asset.sha256) {
        throw new Error(`integrity check failed for ${asset.fileName}`)
      }
      await pipeline(createReadStream(tmpGz), createGunzip(), createWriteStream(tmpOut))
      await rm(dest, { force: true })
      await rename(tmpOut, dest)
    } finally {
      signal.removeEventListener('abort', onAbort)
      await rm(tmpGz, { force: true }).catch(() => {})
      await rm(tmpOut, { force: true }).catch(() => {})
    }
  }

  /* ------------------------------------------------------------------ recognition */

  modelPath(pack) {
    return path.join(this.modelDir, pack.file)
  }

  vadPath() {
    return path.join(this.modelDir, VAD_ASSET.fileName)
  }

  paraPath() {
    return path.join(this.modelDir, PARA_ASSET.fileName)
  }

  resolveLanguage(hint) {
    if (hint !== undefined && hint !== 'auto' && hint !== '') {
      const pack = this.packs.find((p) => p.languages.includes(hint))
      if (pack !== undefined) return { pack, lang: hint }
    }
    const pack = this.packs.find((p) => p.languages.includes(this.defaultLanguage)) ?? this.packs[0]
    const lang = pack.languages.includes(this.defaultLanguage) ? this.defaultLanguage : pack.languages[0]
    return { pack, lang }
  }

  async transcribe(input, signal) {
    if (this.state.phase !== 'ready') {
      throw new Error(`TinyASR is not ready (${this.state.phase}${this.state.message ? `: ${this.state.message}` : ''}).`)
    }
    const audio = Buffer.from(String(input.audioBase64 ?? ''), 'base64')
    if (audio.length === 0) throw new Error('No audio was provided')
    if (audio.length > MAX_AUDIO_BYTES) throw new Error('Recording is too large')
    const decoded = input.format === 'pcm16' ? decodePcm16(audio) : decodeWave(audio)
    const { pack, lang } = this.resolveLanguage(input.language)
    const args = ['transcribe', '--asr', this.modelPath(pack), '--vad', this.vadPath()]
    if (this.paragraphs) args.push('--para', this.paraPath())
    args.push('--lang', lang, '--beam', String(this.beam), '--threads', String(this.threads))
    const result = await spawnHelper(this.helperPath, args, { stdin: decoded.pcm, timeoutMs: this.inferenceTimeoutMs, signal })
    if (result.code !== 0) {
      const diagnostic = (result.stderr || result.stdout).trim().slice(0, 2000) || `exit ${result.code}`
      throw new Error(`TinyASR transcription failed: ${diagnostic}`)
    }
    let payload
    try {
      payload = JSON.parse(result.stdout)
    } catch {
      throw new Error('TinyASR helper returned malformed output')
    }
    if (typeof payload?.text !== 'string') throw new Error('TinyASR helper returned no transcript')
    return {
      text: payload.text,
      language: lang,
      pack: pack.name,
      audioSeconds: typeof payload.audioSeconds === 'number' && Number.isFinite(payload.audioSeconds) ? payload.audioSeconds : decoded.seconds,
      inferenceSeconds: typeof payload.inferenceSeconds === 'number' && Number.isFinite(payload.inferenceSeconds) ? payload.inferenceSeconds : 0,
    }
  }
}

/** RPC contract served by this plugin. */
const TinyAsrRpc = {
  id: 'tinyasr',
  methods: {
    status: {
      input: { type: 'object', additionalProperties: false },
      output: { type: 'object' },
    },
    prepare: {
      input: {
        type: 'object',
        properties: { downloadSource: { type: 'string' }, retry: { type: 'boolean' } },
        additionalProperties: false,
      },
      output: { type: 'object' },
    },
    transcribe: {
      input: {
        type: 'object',
        properties: {
          audioBase64: { type: 'string' },
          format: { type: 'string', enum: ['wav', 'pcm16'] },
          language: { type: 'string' },
        },
        required: ['audioBase64'],
        additionalProperties: false,
      },
      output: { type: 'object' },
    },
  },
  events: {},
}

export default {
  id: 'opencode-tinyasr-voice',
  async setup(ctx) {
    const options = ctx?.options && typeof ctx.options === 'object' ? ctx.options : {}
    let provider
    try {
      provider = new TinyAsrProvider(options)
    } catch (error) {
      console.error('[tinyasr] configuration error:', error instanceof Error ? error.message : error)
      throw error
    }
    await provider.inspect()

    let registration
    if (ctx?.rpc && typeof ctx.rpc.register === 'function') {
      registration = await ctx.rpc.register(TinyAsrRpc, {
        status: async () => provider.snapshot(),
        prepare: async (input) => {
          if (input?.retry) await provider.inspect()
          const snap = provider.prepare(input ?? {})
          return snap
        },
        transcribe: async (input, call) => {
          try {
            const result = await provider.transcribe(input, call?.signal)
            return { ok: true, ...result }
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
          }
        },
      })
    } else {
      console.error('[tinyasr] host does not expose ctx.rpc.register; transcription RPC is unavailable')
    }

    return async () => {
      try { await registration?.dispose?.() } catch { /* best effort */ }
      await provider.dispose()
    }
  },
}
