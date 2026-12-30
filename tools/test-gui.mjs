/**
 * Offline smoke tests for the OpenCode Desktop GUI halves using a small mock host.
 * Run: node tools/test-gui.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function loadGui(rel) {
  const file = path.join(ROOT, rel)
  let definition = null
  const plugin = {
    defineWindow(setup) {
      definition = setup
      return { kind: 'window' }
    },
  }
  const ui = new Proxy({}, {
    get: (_target, prop) => (props) => ({ type: String(prop), ...props }),
  })
  const module = { exports: {} }
  const task = {
    spawn(callback, ...args) {
      Promise.resolve()
        .then(() => callback(...args))
        .catch((error) => console.error('[task.spawn]', error))
      return { cancel() {} }
    },
    wait(seconds) {
      return sleep(Math.max(0, Number(seconds) || 0) * 1000)
    },
  }
  const sandbox = {
    require: (id) => {
      if (id === '@opencode/plugin') return plugin
      if (id === '@opencode/ui') return ui
      throw new Error(`unexpected require: ${id}`)
    },
    module,
    exports: module.exports,
    console,
    task,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Promise,
    Error,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    isFinite,
    Uint8Array,
    Float32Array,
    Uint32Array,
  }
  vm.createContext(sandbox)
  new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file }).runInContext(sandbox)
  assert.equal(module.exports.kind, 'window')
  assert.equal(typeof definition, 'function')
  return definition
}

function makeSignal() {
  let version = 0
  const listeners = new Set()
  return {
    Fire() {
      version += 1
      for (const cb of [...listeners]) {
        try { cb() } catch (error) { console.error(error) }
      }
    },
    Version() { return version },
    Connect(cb) {
      listeners.add(cb)
      return { Connected: true, Disconnect() { listeners.delete(cb) } }
    },
  }
}

function makeStore(initial = {}) {
  const values = { ...initial }
  return {
    Value(name, fallback) {
      if (!(name in values)) values[name] = fallback
      return {
        Get: () => values[name],
        Set: (value) => { values[name] = value },
        Version: () => 0,
      }
    },
  }
}

function makeToast() {
  const toasts = []
  return {
    toasts,
    Info: (title, description) => toasts.push({ type: 'info', title, description }),
    Success: (title, description) => toasts.push({ type: 'success', title, description }),
    Error: (title, description) => toasts.push({ type: 'error', title, description }),
  }
}

function makeWindowContext(services, options = {}) {
  const slots = []
  const commands = []
  const ctx = {
    options,
    CreateSignal: makeSignal,
    GetService: (name) => {
      if (!(name in services)) throw new Error(`missing service ${name}`)
      return services[name]
    },
    AddSlot: (spec) => { slots.push(spec); return { Refresh() {} } },
    AddCommand: (spec) => { commands.push(spec); return { Refresh() {} } },
    Disposing: { Connect: () => ({ Disconnect() {} }) },
  }
  return { ctx, slots, commands }
}

function makeFakeWav(seconds = 0.4) {
  const samples = Math.floor(16000 * seconds)
  const bytes = new Uint8Array(44 + samples * 2)
  const view = new DataView(bytes.buffer)
  const write = (at, text) => { for (let i = 0; i < text.length; i += 1) bytes[at + i] = text.charCodeAt(i) }
  write(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); write(8, 'WAVE'); write(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, 'data')
  view.setUint32(40, samples * 2, true)
  return bytes
}

/* ------------------------------------------------------------------ voice input GUI test */

async function testTinyAsrGui() {
  const setup = loadGui('opencode-tinyasr-voice/gui.js')
  const inserted = []
  const rpcCalls = []
  let captureStarted = 0
  const toasts = makeToast()
  const wav = makeFakeWav(0.5)
  let rpcReady = false
  const services = {
    Audio: {
      async StartCaptureAsync() {
        captureStarted += 1
        return {
          Cancel() {},
          async StopAsync() { return wav },
        }
      },
      async ListInputDevicesAsync() { return [{ id: 'mic-1', name: 'Test mic', isDefault: true }] },
    },
    Composer: {
      Text: () => 'tolong ',
      Selection: () => ({ start: 7, stop: 7 }),
      InsertText: (text) => inserted.push(text),
    },
    Dialog: { async SelectAsync() { return 'mic-1' } },
    Server: {
      IsLive: () => true,
      EncodeUri: encodeURIComponent,
      async RpcAsync(id, method, input) {
        rpcCalls.push({ id, method, input })
        if (method === 'status') {
          return { ok: true, json: { output: rpcReady ? { ready: true, phase: 'ready' } : { ready: false, phase: 'unprepared' } } }
        }
        if (method === 'prepare') {
          rpcReady = true
          return { ok: true, json: { output: { ready: false, phase: 'checking' } } }
        }
        if (method === 'transcribe') {
          assert.equal(id, 'tinyasr')
          assert.equal(input.format, 'wav')
          assert.ok(input.audioBase64.length > 100)
          return { ok: true, json: { output: { ok: true, text: 'halo dunia' } } }
        }
        throw new Error(`unexpected rpc ${id}.${method}`)
      },
    },
    Store: makeStore({ microphone: 'mic-1' }),
    Toast: toasts,
    App: { Announce() {} },
  }
  const { ctx, slots, commands } = makeWindowContext(services, { language: 'id' })
  setup(ctx)
  assert.equal(slots.length, 1)
  assert.equal(slots[0].at, 'composer.toolbar')
  assert.ok(commands.some((c) => c.id === 'microphone'))

  const view = {
    Memo: (_key, _version, build) => build(),
    Handler: (fn) => fn,
  }
  const button = () => slots[0].render(view, { sessionId: 'ses_test', compact: false })
  assert.equal(button().icon, 'microphone')
  assert.equal(button().pressed, false)
  assert.match(button().label, /click to start dictation/i)
  await button().onPress()
  // Recording is async (startRecording runs in a background task); wait for listening state.
  await sleep(40)
  assert.equal(captureStarted, 1)
  const listening = button()
  assert.equal(listening.icon, 'stop')
  assert.match(listening.label, /listening/i)
  assert.equal(listening.pressed, true)
  await listening.onPress()
  await sleep(80)
  assert.deepEqual(inserted, ['halo dunia'])
  assert.equal(button().icon, 'microphone')
  assert.equal(button().pressed, false)
  assert.match(button().label, /click to start dictation/i)
  assert.ok(rpcCalls.some((c) => c.method === 'prepare'))
  assert.ok(toasts.toasts.some((t) => t.type === 'success'))
  console.log('ok - tinyasr voice input GUI')
}

/* ------------------------------------------------------------------ talkback GUI test */

async function testTalkbackGui() {
  const setup = loadGui('opencode-talkback/gui.js')
  const rpcCalls = []
  const requestCalls = []
  const played = []
  const spokenTexts = []
  const spokenVoices = []
  const toasts = makeToast()
  const wav = makeFakeWav(0.5)
  const userMessage = { id: 'msg_user', type: 'user', text: 'halo', time: { created: 0 } }
  let promptSubmittedAt = 0
  let captureCount = 0
  let activeFeed = null
  let stopCount = 0

  const audio = {
    async StartCaptureAsync(opts) {
      captureCount += 1
      const captureIndex = captureCount
      assert.equal(opts.sampleRate, 16000)
      assert.equal(opts.channels, 1)
      assert.equal(opts.format, 'wav')
      const listeners = new Set()
      let stopped = false
      const handle = {
        Recording: () => !stopped,
        Level: {
          Connect(cb) {
            listeners.add(cb)
            return { Connected: true, Disconnect() { listeners.delete(cb) } }
          },
        },
        Cancel() {
          stopped = true
          if (activeFeed) clearInterval(activeFeed)
        },
        async StopAsync() {
          stopped = true
          stopCount += 1
          if (activeFeed) clearInterval(activeFeed)
          await sleep(30)
          return wav
        },
      }
      // First capture: calibration noise, then speech, then silence. Later captures are
      // barge-in monitors / next-turn listeners and stay silent.
      let tick = 0
      activeFeed = setInterval(() => {
        if (stopped) return
        tick += 1
        let level = 0.01
        if (captureIndex === 1) {
          if (tick > 6 && tick <= 12) level = 0.25
          else if (tick > 12) level = 0.008
        } else {
          level = 0.005
        }
        for (const cb of listeners) cb(level)
      }, 60)
      return handle
    },
    async PlayBytesAsync(bytes, mime) {
      played.push({ bytes, mime })
      await sleep(10)
      return true
    },
    Stop() {},
    StopSpeaking() {},
    async ListInputDevicesAsync() { return [] },
  }

  const server = {
    IsLive: () => true,
    EncodeUri: encodeURIComponent,
    async RpcAsync(id, method, input) {
      rpcCalls.push({ id, method, input })
      if (id === 'tinyasr' && method === 'status') return { ok: true, json: { output: { ready: true, phase: 'ready' } } }
      if (id === 'tinyasr' && method === 'transcribe') {
        assert.ok(input.audioBase64.length > 100)
        return { ok: true, json: { output: { ok: true, text: 'halo' } } }
      }
      if (id === 'talkback' && method === 'synthesize') {
        spokenTexts.push(input.text)
        spokenVoices.push(input.voice)
        return { ok: true, json: { output: { ok: true, mime: 'audio/wav', audioBase64: Buffer.from(wav).toString('base64') } } }
      }
      throw new Error(`unexpected rpc ${id}.${method}`)
    },
    async RequestAsync(method, p, body) {
      requestCalls.push({ method, p, body })
      if (method === 'POST' && p.endsWith('/prompt')) {
        promptSubmittedAt = Date.now()
        return { ok: true, json: { data: { id: 'inbox_1' } } }
      }
      if (method === 'POST' && p.includes('/interrupt')) {
        return { ok: true, json: { data: { interrupted: true } } }
      }
      if (method === 'GET' && p.includes('/message')) {
        if (!promptSubmittedAt) return { ok: true, json: { data: [] } }
        if (Date.now() - promptSubmittedAt < 120) return { ok: true, json: { data: [] } }
        const user = { ...userMessage, time: { created: promptSubmittedAt } }
        if (Date.now() - promptSubmittedAt < 350) {
          return { ok: true, json: { data: [user] } }
        }
        const reply = {
          id: 'msg_reply',
          type: 'assistant',
          time: { created: promptSubmittedAt + 100, completed: promptSubmittedAt + 200 },
          content: [{ type: 'reasoning', text: 'internal' }, { type: 'text', text: '**Selesai** dari [OpenCode](https://opencode.ai).' }],
        }
        return { ok: true, json: { data: [reply, user] } }
      }
      if (method === 'GET' && /\/api\/session\/[^/]+$/.test(p)) {
        return { ok: true, json: { data: { time: { created: 0, idle: promptSubmittedAt + 250 }, outcome: 'succeeded' } } }
      }
      throw new Error(`unexpected request ${method} ${p}`)
    },
  }

  const services = {
    Audio: audio,
    Composer: {
      Model: () => ({ providerId: 'test', modelId: 'model', variant: 'low' }),
      Agent: () => 'build',
      Directory: () => 'C:\\work',
    },
    Dialog: { async SelectAsync() { return 'pocket:v1' } },
    Server: server,
    Sessions: { Routed: () => ({ id: 'ses_test' }) },
    Store: makeStore({}),
    Tabs: { Open: () => 'tab_1' },
    Toast: toasts,
    App: { Announce() {} },
  }
  const { ctx, slots, commands } = makeWindowContext(services, { language: 'id' })
  setup(ctx)
  assert.equal(slots.length, 1)
  const ttsCommand = commands.find((c) => c.id === 'tts')
  assert.ok(ttsCommand, 'Talkback should expose a TTS voice picker command')
  await ttsCommand.run()
  const view = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn }
  const button = () => slots[0].render(view, { sessionId: 'ses_test', compact: false })
  assert.equal(button().icon, 'talkback')
  assert.equal(button().pressed, false)
  assert.match(button().label, /click to start/i)
  // Draft (no session) also renders the Talkback button.
  const draftButton = slots[0].render(view, { sessionId: undefined, directory: 'C:\\work' })
  assert.equal(draftButton.icon, 'talkback')
  assert.equal(draftButton.pressed, false)

  await button().onPress()
  await sleep(50)
  assert.equal(button().icon, 'stop')
  assert.match(button().label, /Listening|Writing|Thinking|Speaking|Starting/i)

  // Wait for the first loop to reach playback and then go back to listening.
  const deadline = Date.now() + 7000
  while (played.length === 0 && Date.now() < deadline) await sleep(100)
  assert.equal(played.length, 1, 'reply should be played once')
  assert.equal(played[0].mime, 'audio/wav')
  assert.ok(requestCalls.some((c) => c.method === 'POST' && c.p.endsWith('/prompt') && c.body.text === 'halo' && c.body.delivery === 'queue'))
  assert.deepEqual(spokenTexts, ['Selesai dari OpenCode.'])
  assert.deepEqual(spokenVoices, ['v1'], 'the chosen TTS voice should be sent to the talkback RPC')

  // It should start listening again for the next utterance.
  const waitListen = Date.now() + 3000
  while (captureCount < 2 && Date.now() < waitListen) await sleep(100)
  assert.ok(captureCount >= 2, 'should listen again after speaking')

  // Toggle off.
  await button().onPress()
  await sleep(120)
  assert.equal(button().icon, 'talkback')
  assert.equal(button().pressed, false)
  assert.match(button().label, /click to start/i)
  assert.ok(!toasts.toasts.some((t) => t.type === 'error'), `unexpected error toasts: ${JSON.stringify(toasts.toasts)}`)
  if (activeFeed) clearInterval(activeFeed)
  console.log('ok - talkback GUI loop')
}

/* ------------------------------------------------------------------ markdown cleanup */

async function testSpeechCleanup() {
  // Exercise cleanup through the talkback synth path with a Markdown-heavy reply.
  const setup = loadGui('opencode-talkback/gui.js')
  const spoken = []
  const wav = makeFakeWav(0.1)
  const toasts = makeToast()
  let submittedAt = 0
  let captureCount = 0
  const services = {
    Composer: {
      Model: () => null,
      Agent: () => null,
      Directory: () => 'C:\\work',
    },
    Tabs: { Open: () => 'tab' },
    Audio: {
      async StartCaptureAsync() {
        captureCount += 1
        const captureIndex = captureCount
        const listeners = new Set()
        let stopped = false
        const handle = {
          Recording: () => !stopped,
          Level: { Connect(cb) { listeners.add(cb); return { Disconnect() {} } } },
          Cancel() { stopped = true },
          async StopAsync() { stopped = true; return wav },
        }
        let tick = 0
        const feed = setInterval(() => {
          if (stopped) { clearInterval(feed); return }
          tick += 1
          const level = captureIndex === 1
            ? (tick > 6 && tick <= 9 ? 0.3 : tick > 9 ? 0.005 : 0.01)
            : 0.005
          for (const cb of listeners) cb(level)
        }, 30)
        return handle
      },
      async PlayBytesAsync() { return true },
      Stop() {},
      StopSpeaking() {},
    },
    Dialog: {},
    Server: {
      IsLive: () => true,
      EncodeUri: encodeURIComponent,
      async RpcAsync(id, method, input) {
        if (method === 'status') return { ok: true, json: { output: { ready: true } } }
        if (method === 'transcribe') return { ok: true, json: { output: { ok: true, text: 'tes' } } }
        if (method === 'synthesize') {
          spoken.push(input.text)
          return { ok: true, json: { output: { ok: true, mime: 'audio/wav', audioBase64: Buffer.from(wav).toString('base64') } } }
        }
        throw new Error(`unexpected rpc ${id}.${method}`)
      },
      async RequestAsync(method, p, body) {
        if (method === 'POST' && p.endsWith('/prompt')) { submittedAt = Date.now(); return { ok: true, json: {} } }
        if (method === 'POST' && p.includes('/interrupt')) return { ok: true, json: {} }
        if (method === 'GET' && p.includes('/message')) {
          if (!submittedAt) return { ok: true, json: { data: [] } }
          if (Date.now() - submittedAt < 60) return { ok: true, json: { data: [] } }
          if (Date.now() - submittedAt < 160) return { ok: true, json: { data: [{ id: 'u', type: 'user', text: 'tes', time: { created: submittedAt } }] } }
          return {
            ok: true,
            json: {
              data: [
                {
                  id: 'a', type: 'assistant', time: { created: submittedAt + 10, completed: submittedAt + 20 },
                  content: [{
                    type: 'text',
                    text: '# Judul\n\n**Tebal** dan [tautan](https://example.com).\n\n```js\nconst x = 1\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- satu\n- dua',
                  }],
                },
                { id: 'u', type: 'user', text: 'tes', time: { created: submittedAt } },
              ],
            },
          }
        }
        if (method === 'GET' && /\/api\/session\/[^/]+$/.test(p)) {
          return { ok: true, json: { data: { time: { created: 0, idle: submittedAt + 50 }, outcome: 'succeeded' } } }
        }
        throw new Error(`unexpected request ${method} ${p}`)
      },
    },
    Sessions: { Routed: () => ({ id: 'ses_test' }) },
    Store: makeStore({}),
    Toast: toasts,
    App: { Announce() {} },
  }
  const { ctx, slots } = makeWindowContext(services)
  setup(ctx)
  const view = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn }
  const button = () => slots[0].render(view, { sessionId: 'ses_test' })
  await button().onPress()
  const deadline = Date.now() + 6000
  while (spoken.length === 0 && Date.now() < deadline) await sleep(80)
  await button().onPress()
  assert.deepEqual(spoken, ['Judul Tebal dan tautan. satu dua'])
  console.log('ok - talkback markdown cleanup')
}

/* ------------------------------------------------------------------ talkback on a new-session draft */

async function testTalkbackDraft() {
  const setup = loadGui('opencode-talkback/gui.js')
  const toasts = makeToast()
  const wav = makeFakeWav(0.2)
  const createdBodies = []
  const tabsOpened = []
  const prompts = []
  const played = []
  const spoken = []
  let submittedAt = 0
  const createdId = 'ses_created_by_talkback'
  let captureCount = 0

  const services = {
    Audio: {
      async StartCaptureAsync() {
        captureCount += 1
        const captureIndex = captureCount
        const listeners = new Set()
        let stopped = false
        const handle = {
          Recording: () => !stopped,
          Level: { Connect(cb) { listeners.add(cb); return { Disconnect() {} } } },
          Cancel() { stopped = true },
          async StopAsync() { stopped = true; return wav },
        }
        let tick = 0
        const feed = setInterval(() => {
          if (stopped) { clearInterval(feed); return }
          tick += 1
          const level = captureIndex === 1
            ? (tick > 6 && tick <= 9 ? 0.3 : tick > 9 ? 0.005 : 0.01)
            : 0.005
          for (const cb of listeners) cb(level)
        }, 30)
        return handle
      },
      async PlayBytesAsync(bytes, mime) { played.push({ bytes, mime }); return true },
      Stop() {},
      StopSpeaking() {},
    },
    Composer: {
      Model: () => ({ providerId: 'test-provider', modelId: 'test-model', variant: 'low' }),
      Agent: () => 'build',
      Directory: () => 'C:\\work',
    },
    Dialog: {},
    Server: {
      IsLive: () => true,
      EncodeUri: encodeURIComponent,
      async RpcAsync(id, method, input) {
        if (id === 'tinyasr' && method === 'status') return { ok: true, json: { output: { ready: true } } }
        if (id === 'tinyasr' && method === 'transcribe') return { ok: true, json: { output: { ok: true, text: 'mulai sesi baru' } } }
        if (id === 'talkback' && method === 'synthesize') {
          spoken.push(input.text)
          return { ok: true, json: { output: { ok: true, mime: 'audio/wav', audioBase64: Buffer.from(wav).toString('base64') } } }
        }
        throw new Error(`unexpected rpc ${id}.${method}`)
      },
      async RequestAsync(method, p, body) {
        if (method === 'POST' && p === '/api/session') {
          createdBodies.push(body)
          return { ok: true, json: { data: { id: createdId } } }
        }
        if (method === 'POST' && p.includes('/interrupt')) return { ok: true, json: {} }
        if (method === 'POST' && p === `/api/session/${createdId}/prompt`) {
          prompts.push(body)
          submittedAt = Date.now()
          return { ok: true, json: { data: { id: 'msg_u' } } }
        }
        if (method === 'GET' && p.startsWith(`/api/session/${createdId}/message`)) {
          if (!submittedAt) return { ok: true, json: { data: [] } }
          if (Date.now() - submittedAt < 80) return { ok: true, json: { data: [] } }
          const user = { id: 'msg_u', type: 'user', text: 'mulai sesi baru', time: { created: submittedAt } }
          if (Date.now() - submittedAt < 200) return { ok: true, json: { data: [user] } }
          return {
            ok: true,
            json: {
              data: [
                { id: 'msg_a', type: 'assistant', time: { created: submittedAt + 10, completed: submittedAt + 30 }, content: [{ type: 'text', text: 'Sesi baru siap.' }] },
                user,
              ],
            },
          }
        }
        if (method === 'GET' && p === `/api/session/${createdId}`) {
          return { ok: true, json: { data: { time: { created: 0, idle: submittedAt + 50 }, outcome: 'succeeded' } } }
        }
        throw new Error(`unexpected request ${method} ${p}`)
      },
    },
    Sessions: { Routed: () => null },
    Store: makeStore({}),
    Tabs: {
      Open: (spec) => {
        tabsOpened.push(spec)
        return 'tab_created'
      },
    },
    Toast: toasts,
    App: { Announce() {} },
  }
  const { ctx, slots } = makeWindowContext(services)
  setup(ctx)
  const view = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn }
  const draftButton = () => slots[0].render(view, { directory: 'C:\\work' })
  const createdButton = () => slots[0].render(view, { sessionId: createdId, directory: 'C:\\work' })

  assert.equal(draftButton().icon, 'talkback')
  assert.match(draftButton().label, /click to start/i)
  await draftButton().onPress()
  await sleep(40)
  assert.match(draftButton().label, /Listening|Writing|Thinking|Speaking|Starting/i)

  const deadline = Date.now() + 8000
  while (played.length === 0 && Date.now() < deadline) await sleep(80)
  assert.equal(createdBodies.length, 1, 'draft talkback should create exactly one session')
  const plain = (value) => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(createdBodies[0]), {
    location: { directory: 'C:\\work' },
    model: { providerID: 'test-provider', id: 'test-model', variant: 'low' },
    agent: 'build',
  })
  assert.deepEqual(plain(tabsOpened), [{ sessionId: createdId, focus: true }])
  assert.deepEqual(plain(prompts), [{ text: 'mulai sesi baru', delivery: 'queue' }])
  assert.deepEqual(spoken, ['Sesi baru siap.'])
  assert.equal(played.length, 1)

  // The created session's Talkback button is now the active one; the draft is inactive.
  assert.equal(draftButton().pressed, false)
  assert.equal(createdButton().pressed, true)

  await createdButton().onPress()
  await sleep(100)
  assert.equal(createdButton().icon, 'talkback')
  assert.equal(createdButton().pressed, false)
  assert.match(createdButton().label, /click to start/i)
  assert.ok(!toasts.toasts.some((t) => t.type === 'error'), `unexpected error toasts: ${JSON.stringify(toasts.toasts)}`)
  console.log('ok - talkback draft creates a session on first utterance')
}

/* ------------------------------------------------------------------ talkback barge-in */

async function runBargeScenario(mode) {
  const setup = loadGui('opencode-talkback/gui.js')
  const toasts = makeToast()
  const wav = makeFakeWav(0.2)
  const prompts = []
  const spoken = []
  const played = []
  const transcribeTexts = []
  let captureCount = 0
  let transcribeCount = 0
  let interruptCount = 0
  let audioStopCount = 0
  const playResolvers = []
  const turns = new Map()
  const bargeText = mode === 'waiting' ? 'tunggu dulu' : 'stop sebentar'
  const targetBargeCapture = mode === 'waiting' ? 2 : 3
  let turnCounter = 0

  const allMessages = () => {
    const messages = []
    for (const [text, info] of turns) {
      messages.push({ id: `msg_u_${info.index}`, type: 'user', text, time: { created: info.userCreated } })
      if (info.reply) {
        messages.push({
          id: `msg_a_${info.index}`,
          type: 'assistant',
          time: { created: info.userCreated + 5, completed: info.userCreated + 15 },
          content: [{ type: 'text', text: info.reply }],
        })
      }
    }
    return messages.sort((a, b) => b.time.created - a.time.created)
  }

  const services = {
    Audio: {
      async StartCaptureAsync() {
        captureCount += 1
        const captureIndex = captureCount
        const listeners = new Set()
        let stopped = false
        const handle = {
          Recording: () => !stopped,
          Level: { Connect(cb) { listeners.add(cb); return { Disconnect() {} } } },
          Cancel() { stopped = true },
          async StopAsync() { stopped = true; return wav },
        }
        let tick = 0
        const feed = setInterval(() => {
          if (stopped) { clearInterval(feed); return }
          tick += 1
          const speechCapture = captureIndex === 1 || captureIndex === targetBargeCapture
          const level = speechCapture
            ? (tick > 6 && tick <= 20 ? 0.3 : tick > 20 ? 0.005 : 0.01)
            : 0.005
          for (const cb of listeners) cb(level)
        }, 25)
        return handle
      },
      PlayBytesAsync(bytes, mime) {
        played.push({ mime })
        return new Promise((resolve) => playResolvers.push(resolve))
      },
      Stop() {
        audioStopCount += 1
        while (playResolvers.length > 0) {
          const resolve = playResolvers.shift()
          resolve(false)
        }
      },
      StopSpeaking() {},
    },
    Composer: {
      Model: () => null,
      Agent: () => null,
      Directory: () => 'C:\\work',
    },
    Dialog: {},
    Server: {
      IsLive: () => true,
      EncodeUri: encodeURIComponent,
      async RpcAsync(id, method, input) {
        if (id === 'tinyasr' && method === 'status') return { ok: true, json: { output: { ready: true } } }
        if (id === 'tinyasr' && method === 'transcribe') {
          transcribeCount += 1
          const text = transcribeCount === 1 ? 'halo' : bargeText
          transcribeTexts.push(text)
          return { ok: true, json: { output: { ok: true, text } } }
        }
        if (id === 'talkback' && method === 'synthesize') {
          spoken.push(input.text)
          return { ok: true, json: { output: { ok: true, mime: 'audio/wav', audioBase64: Buffer.from(wav).toString('base64') } } }
        }
        throw new Error(`unexpected rpc ${id}.${method}`)
      },
      async RequestAsync(method, p, body) {
        if (method === 'POST' && p.endsWith('/interrupt?resume=false')) {
          interruptCount += 1
          return { ok: true, json: { data: { interrupted: true } } }
        }
        if (method === 'POST' && p === '/api/session/ses_test/prompt') {
          prompts.push(body.text)
          turnCounter += 1
          const isFirst = turnCounter === 1
          const reply = isFirst && mode === 'speaking' ? 'Ini balasan panjang dari asisten.' : null
          turns.set(body.text, {
            index: turnCounter,
            userCreated: Date.now(),
            reply,
            idleAt: reply ? Date.now() + 1000 : undefined,
          })
          return { ok: true, json: { data: { id: `inbox_${turnCounter}` } } }
        }
        if (method === 'GET' && p.includes('/message')) {
          return { ok: true, json: { data: allMessages() } }
        }
        if (method === 'GET' && /\/api\/session\/[^/]+$/.test(p)) {
          let idle
          for (const info of turns.values()) {
            if (typeof info.idleAt === 'number' && (idle === undefined || info.idleAt > idle)) idle = info.idleAt
          }
          return { ok: true, json: { data: { time: { created: 0, idle }, outcome: idle !== undefined ? 'succeeded' : undefined } } }
        }
        throw new Error(`unexpected request ${method} ${p}`)
      },
    },
    Sessions: { Routed: () => ({ id: 'ses_test' }) },
    Store: makeStore({}),
    Tabs: { Open: () => 'tab' },
    Toast: toasts,
    App: { Announce() {} },
  }
  const { ctx, slots } = makeWindowContext(services)
  setup(ctx)
  const view = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn }
  const button = () => slots[0].render(view, { sessionId: 'ses_test' })

  await button().onPress()
  const deadline = Date.now() + 9000
  while (prompts.length < 2 && Date.now() < deadline) await sleep(80)

  assert.equal(prompts[0], 'halo')
  assert.equal(prompts[1], bargeText, `barge-in while ${mode} should submit the new utterance: ${JSON.stringify({ prompts, captureCount, transcribeCount, transcribeTexts, spoken, played: played.length, interruptCount, audioStopCount, toasts: toasts.toasts })}`)
  assert.ok(interruptCount >= 1, 'barge-in should interrupt the agent session')
  if (mode === 'speaking') {
    assert.ok(played.length >= 1, 'speaking should have started playing audio before barge-in')
    assert.ok(audioStopCount >= 1, 'barge-in should stop ongoing audio playback')
  } else {
    assert.equal(played.length, 0, 'no reply playback should have started while waiting')
  }
  assert.ok(transcribeTexts.includes(bargeText))
  assert.ok(!toasts.toasts.some((t) => t.type === 'error'), `unexpected error toasts: ${JSON.stringify(toasts.toasts)}`)

  await button().onPress()
  await sleep(120)
  assert.equal(button().pressed, false)
  console.log(`ok - talkback barge-in while ${mode}`)
}

await testTinyAsrGui()
await testTalkbackGui()
await testSpeechCleanup()
await testTalkbackDraft()
await runBargeScenario('waiting')
await runBargeScenario('speaking')
console.log('all GUI smoke tests passed')
