import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'omarchy-cu-test-'))
import { chordArgs, parseChord } from '../lib/keyboard.js'
import { buildMapping, resolvePoint } from '../lib/coordinates.js'
import { containsPoint, describeWindow, luaString, matchWindow, monitorAt, monitorOfWindow } from '../lib/hyprland.js'
import { pngDimensions } from '../lib/capture.js'
import { resolveConfig } from '../index.js'
import { appKey, authorize } from '../lib/consent.js'
import { SessionState, SessionStates } from '../lib/state.js'

const monitor = { id: 0, name: 'DP-1', x: 1920, y: 0, width: 2560, height: 1440, scale: 1.5 }
const otherMonitor = { id: 1, name: 'HDMI-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1 }
const window = { id: '0xabc', address: '0xabc', class: 'firefox', initialClass: 'firefox', title: 'Docs', pid: 42, x: 2000, y: 100, width: 800, height: 600, monitor: 0, workspace: { id: 1, name: '1' }, floating: false, fullscreen: false, xwayland: false }

test('parseChord accepts modifiers and named keys', () => {
  assert.deepEqual(parseChord('CTRL+SHIFT+T'), { modifiers: ['ctrl', 'shift'], key: 't' })
  assert.deepEqual(parseChord('super+Return'), { modifiers: ['logo'], key: 'Return' })
  assert.deepEqual(parseChord('Escape'), { modifiers: [], key: 'Escape' })
  assert.deepEqual(parseChord('alt+F4'), { modifiers: ['alt'], key: 'F4' })
  assert.deepEqual(chordArgs('CTRL+SHIFT+T'), ['-M', 'ctrl', '-M', 'shift', '-k', 't', '-m', 'shift', '-m', 'ctrl'])
})

test('parseChord rejects unknown modifiers and empty chords', () => {
  assert.throws(() => parseChord('HYPER+T'), /Unknown modifier/)
  assert.throws(() => parseChord(''), /key chord/)
})

test('buildMapping maps image pixels to logical screen pixels', () => {
  const mapping = buildMapping({ x: 2000, y: 100, width: 800, height: 600 }, { width: 1600, height: 1200 }, '0xabc')
  assert.equal(mapping.screenPerPixelX, 0.5)
  assert.equal(mapping.screenPerPixelY, 0.5)
  assert.deepEqual(mapping.origin, { x: 2000, y: 100 })
  assert.equal(mapping.windowId, '0xabc')
  assert.throws(() => buildMapping({ x: 0, y: 0, width: 10, height: 10 }, { width: 0, height: 10 }), /no usable image/)
})

test('resolvePoint converts every supported space', () => {
  const mapping = buildMapping({ x: 2000, y: 100, width: 800, height: 600 }, { width: 1600, height: 1200 }, '0xabc')
  assert.deepEqual(resolvePoint('screen', 1900, 50), { x: 1900, y: 50, space: 'screen' })
  assert.deepEqual(resolvePoint('window', 10, 20, { window }), { x: 2010, y: 120, space: 'window' })
  assert.deepEqual(resolvePoint('relative', 500, 500, { window }), { x: 2400, y: 400, space: 'relative' })
  assert.deepEqual(resolvePoint('image', 800, 600, { window, mapping }), { x: 2400, y: 400, space: 'image' })
})

test('resolvePoint rejects unusable requests', () => {
  assert.throws(() => resolvePoint('image', 1, 1), /screenshot first/)
  assert.throws(() => resolvePoint('window', 900, 1, { window }), /outside window/)
  assert.throws(() => resolvePoint('relative', 1200, 1, { window }), /0 to 999/)
  assert.throws(() => resolvePoint('screen', Number.NaN, 1), /finite/)
  assert.throws(() => resolvePoint('nope', 1, 1), /unknown coordinate space/)
})

test('matchWindow filters by address, class, title and pid', () => {
  const windows = [window, { ...window, id: '0xdef', address: '0xdef', class: 'org.omarchy.agent', title: 'Terminal', pid: 7 }]
  assert.equal(matchWindow(windows, { windowId: '0xABC' }).window.id, '0xabc')
  assert.equal(matchWindow(windows, { class: 'FIREFOX' }).window.class, 'firefox')
  assert.equal(matchWindow(windows, { title: 'term' }).window.pid, 7)
  assert.equal(matchWindow(windows, { pid: 42 }).window.id, '0xabc')
  assert.deepEqual(matchWindow(windows, { class: 'missing' }).matches, [])
})

test('monitor helpers respect logical layout and scale', () => {
  const monitors = [otherMonitor, monitor]
  assert.equal(containsPoint(monitors, 2000, 500), true)
  assert.equal(containsPoint(monitors, 4480, 500), false)
  assert.equal(monitorAt(monitors, 100, 100).name, 'HDMI-1')
  assert.equal(monitorOfWindow(monitors, window).name, 'DP-1')
  assert.equal(monitorOfWindow(monitors, { ...window, monitor: 99, x: 5, y: 5 }).name, 'HDMI-1')
  assert.equal(describeWindow(window).class, 'firefox')
})

test('luaString escapes quotes, backslashes and control characters', () => {
  assert.equal(luaString('hi'), '"hi"')
  assert.equal(luaString('a"b'), '"a\\"b"')
  assert.equal(luaString('a\\b'), '"a\\\\b"')
  assert.equal(luaString('a\nb'), '"a\\nb"')
  assert.equal(luaString('a\u0000b'), '"ab"')
})

test('pngDimensions reads the IHDR chunk', () => {
  const header = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
  header.writeUInt32BE(800, 16)
  header.writeUInt32BE(600, 20)
  assert.deepEqual(pngDimensions(header), { width: 800, height: 600 })
  assert.throws(() => pngDimensions(Buffer.alloc(4)), /too short/)
  assert.throws(() => pngDimensions(Buffer.alloc(32)), /not produce a PNG/)
})

test('resolveConfig applies defaults and validation', () => {
  const defaults = resolveConfig()
  assert.equal(defaults.consentMode, 'ask')
  assert.equal(defaults.pointerBackend, 'uinput')
  assert.equal(defaults.audit, true)
  assert.equal(defaults.launchEnabled, true)
  assert.deepEqual(defaults.allowedApps, [])

  const allow = resolveConfig({ consentMode: 'allow', allowedApps: ['Firefox', ' firefox ', 'Code'], maxClickHoldMs: 999999 })
  assert.equal(allow.consentMode, 'allow')
  assert.deepEqual(allow.allowedApps, ['firefox', 'code'])
  assert.equal(allow.maxClickHoldMs, 30000)

  assert.throws(() => resolveConfig({ captureBackend: 'gnome-screenshot' }), /Unsupported captureBackend/)
})

test('appKey and session state are independent per session', () => {
  assert.equal(appKey({ class: 'Org.Omarchy.Agent' }), 'app:org.omarchy.agent')
  const states = new SessionStates()
  const a = states.get('a')
  const b = states.get('b')
  a.allowed.add(appKey(window))
  assert.equal(a.allowed.has('app:firefox'), true)
  assert.equal(b.allowed.has('app:firefox'), false)
  assert.equal(states.get('a'), a)
})

test('authorize records one session grant per approval', async () => {
  const state = new SessionState('session-a')
  const calls = []
  const ctx = {
    get: (name) => (name === 'approval' ? {
      request: async (request) => {
        calls.push(request)
        return 'allowed-once'
      },
    } : undefined),
  }
  const execution = { agent: { id: 'session-a' }, callId: 'call-1', signal: new AbortController().signal }
  await authorize(ctx, { execution, state, toolName: 'omarchy_click', keys: ['app:firefox'], reason: 'test', mode: 'ask' })
  assert.equal(state.allowed.has('app:firefox'), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].toolName, 'omarchy_click')
  // A second call for the same grant does not prompt again.
  await authorize(ctx, { execution, state, toolName: 'omarchy_click', keys: ['app:firefox'], reason: 'test', mode: 'ask' })
  assert.equal(calls.length, 1)
})

test('authorize fails closed on refusal, missing answerer and stopped sessions', async () => {
  const execution = { agent: { id: 'session-b' }, callId: 'call-2', signal: new AbortController().signal }
  const state = new SessionState('session-b')

  await assert.rejects(
    authorize({ get: () => undefined }, { execution, state, toolName: 'omarchy_click', keys: ['screen'], reason: 'test', mode: 'ask' }),
    /approval service/,
  )

  const rejecting = { get: () => ({ request: async () => 'rejected' }) }
  await assert.rejects(
    authorize(rejecting, { execution, state, toolName: 'omarchy_click', keys: ['screen'], reason: 'test', mode: 'ask' }),
    /declined/,
  )
  assert.equal(state.allowed.has('screen'), false)

  const allowing = { get: () => ({ request: async () => 'allowed-once' }) }
  state.stopped = true
  await assert.rejects(
    authorize(allowing, { execution, state, toolName: 'omarchy_click', keys: ['screen'], reason: 'test', mode: 'ask' }),
    /stopped/,
  )

  state.stopped = false
  await authorize({ get: () => undefined }, { execution, state, toolName: 'omarchy_click', keys: ['screen'], reason: 'test', mode: 'allow' })
  assert.equal(state.allowed.has('screen'), false)
})
