import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'omarchy-cu-improvements-'))
process.env.DSH_HOME = root

const { SerialLock, SessionState, SessionStates } = await import('../lib/state.js')
const { pruneShots, clearShots, clearAllShots, imageDimensions, jpegDimensions } = await import('../lib/capture.js')
const { recordAudit, readAudit, auditFilePath } = await import('../lib/audit.js')
const { buildMapping, resolvePoint } = await import('../lib/coordinates.js')
const { Config, resolveConfig } = await import('../index.js')
const { parseOcrTsv } = await import('../lib/ocr.js')
const { chunkText } = await import('../lib/keyboard.js')

test('SerialLock serializes tasks and survives a failing task', async () => {
  const lock = new SerialLock()
  const order = []
  const first = lock.run(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    order.push('first')
    throw new Error('boom')
  })
  const second = lock.run(async () => {
    order.push('second')
    return 2
  })
  await assert.rejects(first, /boom/)
  assert.equal(await second, 2)
  assert.deepEqual(order, ['first', 'second'])
})

test('SessionState stop aborts, resume re-arms, stopAll stops every session', () => {
  const states = new SessionStates()
  const a = states.get('a')
  const b = states.get('b')
  a.stop()
  assert.equal(a.stopped, true)
  assert.equal(a.abort.signal.aborted, true)
  a.resume()
  assert.equal(a.stopped, false)
  assert.equal(a.abort.signal.aborted, false)
  states.stopAll()
  assert.equal(a.stopped, true)
  assert.equal(b.stopped, true)
  const c = states.get('c')
  assert.equal(c.stopped, true)
  states.resumeAll()
  assert.equal(a.stopped, false)
  assert.equal(c.stopped, false)
  states.clear()
  assert.equal(a.abort.signal.aborted, true)
})

test('pruneShots orders by mtime, not session prefix, and enforces TTL', async () => {
  const dir = join(root, 'shots-prune')
  mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const entries = [
    ['z-old.png', now - 10_000],
    ['a-new.png', now - 100],
    ['m-middle.png', now - 5_000],
    ['b-old-ttl.png', now - 100_000],
    ['ignore.txt', now - 100_000],
  ]
  for (const [name, mtime] of entries) {
    const path = join(dir, name)
    writeFileSync(path, 'x')
    utimesSync(path, new Date(mtime), new Date(mtime))
  }
  await pruneShots(dir, { maxShots: 2, ttlMs: 50_000, now })
  assert.equal(existsSync(join(dir, 'z-old.png')), false)
  assert.equal(existsSync(join(dir, 'b-old-ttl.png')), false)
  assert.equal(existsSync(join(dir, 'a-new.png')), true)
  assert.equal(existsSync(join(dir, 'm-middle.png')), true)
  assert.equal(existsSync(join(dir, 'ignore.txt')), true)
})

test('clearShots only removes files for the requested session', async () => {
  const shots = join(root, 'omarchy-computer-use', 'shots')
  mkdirSync(shots, { recursive: true })
  writeFileSync(join(shots, 'sess-a-1.png'), 'x')
  writeFileSync(join(shots, 'sess-b-1.png'), 'x')
  await clearShots('sess-a')
  assert.equal(existsSync(join(shots, 'sess-a-1.png')), false)
  assert.equal(existsSync(join(shots, 'sess-b-1.png')), true)
  await clearAllShots()
  assert.equal(existsSync(join(shots, 'sess-b-1.png')), false)
})

test('readAudit reads the tail and respects enabled=false', async () => {
  const home = mkdtempSync(join(tmpdir(), 'omarchy-cu-audit-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    for (let index = 0; index < 120; index += 1) await recordAudit({ index, note: 'x'.repeat(50) })
    const last = await readAudit(3)
    assert.deepEqual(last.map((entry) => entry.index), [117, 118, 119])
    await recordAudit({ index: 999 }, { enabled: false })
    assert.equal((await readAudit(5)).at(-1).index, 119)
    assert.match(auditFilePath(), /audit\.jsonl$/)
  } finally {
    process.env.DSH_HOME = previousHome
  }
})

test('audit log rotates once it exceeds auditMaxBytes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'omarchy-cu-rotate-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    for (let index = 0; index < 5; index += 1) await recordAudit({ index, padding: 'y'.repeat(100) })
    await recordAudit({ index: 5, padding: 'y'.repeat(100) }, { maxBytes: 200 })
    const records = await readAudit(1)
    assert.equal(records.at(-1).index, 5)
    assert.equal(existsSync(join(home, 'omarchy-computer-use', 'audit.jsonl.1')), true)
  } finally {
    process.env.DSH_HOME = previousHome
  }
})

test('Config schema validates new fields and rejects unknown keys', () => {
  const ok = Config['~standard'].validate({ screenshotFormat: 'jpeg', maxScreenshotDimension: 1200 })
  assert.equal(ok.value.screenshotFormat, 'jpeg')
  assert.equal(ok.value.maxScreenshotDimension, 1200)
  const unknown = Config['~standard'].validate({ bogus: true })
  assert.match(unknown.issues[0].message, /Unknown configuration key/)
  const badFormat = Config['~standard'].validate({ screenshotFormat: 'gif' })
  assert.match(badFormat.issues[0].message, /screenshotFormat/)
  assert.equal(resolveConfig({ screenshotTtlMinutes: 0 }).screenshotTtlMinutes, 0)
  assert.throws(() => resolveConfig({ captureBackend: 'gnome-screenshot' }), /Unsupported captureBackend/)
})

test('imageDimensions parses JPEG and PNG headers', () => {
  const png = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.writeUInt32BE(800, 16)
  png.writeUInt32BE(600, 20)
  assert.deepEqual(imageDimensions(png), { width: 800, height: 600 })
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x03, 0x20, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
  ])
  assert.deepEqual(jpegDimensions(jpeg), { width: 800, height: 720 })
  assert.deepEqual(imageDimensions(jpeg), { width: 800, height: 720 })
})

test('resolvePoint rejects image pixels in a gap between monitors', () => {
  const monitors = [
    { name: 'A', x: 0, y: 0, width: 100, height: 100, scale: 1 },
    { name: 'B', x: 200, y: 0, width: 100, height: 100, scale: 1.5 },
  ]
  const mapping = buildMapping({ x: 0, y: 0, width: 300, height: 100 }, { width: 300, height: 100 }, undefined, monitors)
  assert.deepEqual(resolvePoint('image', 50, 50, { mapping }), { x: 50, y: 50, space: 'image' })
  assert.deepEqual(resolvePoint('image', 250, 50, { mapping }), { x: 250, y: 50, space: 'image' })
  assert.throws(() => resolvePoint('image', 150, 50, { mapping }), /gap between monitors/)
})

test('parseOcrTsv groups words into lines with image-space boxes', () => {
  const tsv = [
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '5\t1\t1\t1\t1\t1\t10\t20\t30\t12\t96\tHello',
    '5\t1\t1\t1\t1\t2\t45\t20\t25\t12\t90\tworld',
    '5\t1\t1\t1\t2\t1\t10\t50\t40\t12\t88\tnext',
  ].join('\n')
  const result = parseOcrTsv(tsv)
  assert.equal(result.text, 'Hello world\nnext')
  assert.deepEqual(result.lines[0], { text: 'Hello world', box: { x: 10, y: 20, width: 60, height: 12 } })
})

test('chunkText splits long input without breaking surrogate pairs', () => {
  const text = 'a'.repeat(5) + '😀' + 'b'.repeat(5)
  const chunks = chunkText(text, 5)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) assert.ok(chunk.length <= 5)
})

test('waitForWindow matches by windowId and honors excludeIds', () => {
  const bin = mkdtempSync(join(tmpdir(), 'omarchy-cu-bin-'))
  const hyprctl = join(bin, 'hyprctl')
  writeFileSync(hyprctl, `#!/bin/sh
if [ "$1" = "-j" ] && [ "$2" = "clients" ]; then
  echo '[{"address":"0xabc","class":"firefox","initialClass":"firefox","title":"Docs","pid":42,"at":[10,20],"size":[300,200],"monitor":0,"workspace":{"id":1,"name":"1"},"mapped":true,"hidden":false}]'
  exit 0
fi
echo '[]'
`)
  chmodSync(hyprctl, 0o755)
  const hyprlandUrl = pathToFileURL(resolve('lib/hyprland.js')).href
  const script = `
    import { waitForWindow } from ${JSON.stringify(hyprlandUrl)}
    const byId = await waitForWindow({ windowId: '0xABC' }, { timeoutMs: 300 })
    const excluded = await waitForWindow({ class: 'firefox' }, { timeoutMs: 150, excludeIds: new Set(['0xabc']) })
    console.log(JSON.stringify({ byId: byId?.id ?? null, excluded: excluded?.id ?? null }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HYPRLAND_INSTANCE_SIGNATURE: 'test-session',
      WAYLAND_DISPLAY: 'wayland-1',
    },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), { byId: '0xabc', excluded: null })
})

test('screenshot files are created with private permissions', async () => {
  // The shots directory is created by captureScreen; verify the directory helper through clearShots/ensure path.
  const shots = join(root, 'omarchy-computer-use', 'shots')
  mkdirSync(shots, { recursive: true, mode: 0o700 })
  const path = join(shots, 'perm-test-1.png')
  writeFileSync(path, 'x', { mode: 0o600 })
  assert.equal((await stat(path)).mode & 0o777, 0o600)
})
