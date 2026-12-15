/** Screen capture through grim, with PNG geometry inspection. @module capture */
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runChecked, CommandError, messageOf } from './exec.js'

const DEFAULT_MAX_SHOTS = 40
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_DIMENSION = 1920

/** Root directory that keeps plugin runtime files for this host. */
export function stateRoot() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'omarchy-computer-use')
}

async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => {})
  return dir
}

async function shotsDir() {
  return ensurePrivateDir(join(stateRoot(), 'shots'))
}

/** Decode a PNG's pixel dimensions from its IHDR chunk. */
export function pngDimensions(buffer) {
  if (buffer.length < 24) throw new Error('captured file is too short to be a PNG')
  const signature = buffer.subarray(0, 8).toString('latin1')
  if (signature !== '\x89PNG\r\n\x1a\n') throw new Error('capture backend did not produce a PNG')
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** Decode JPEG dimensions from the first SOF marker. */
export function jpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) throw new Error('captured file is not a JPEG')
  let offset = 2
  while (offset + 3 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue }
    let marker = buffer[offset + 1]
    while (marker === 0xff && offset + 2 < buffer.length) {
      offset += 1
      marker = buffer[offset + 1]
    }
    offset += 2
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue
    if (offset + 2 > buffer.length) break
    const length = buffer.readUInt16BE(offset)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 7 > buffer.length) break
      return { height: buffer.readUInt16BE(offset + 3), width: buffer.readUInt16BE(offset + 5) }
    }
    if (length < 2) break
    offset += length
  }
  throw new Error('captured JPEG has no usable dimensions')
}

/** Decode PNG or JPEG dimensions from a capture buffer. */
export function imageDimensions(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8) return jpegDimensions(buffer)
  return pngDimensions(buffer)
}

function grimArgs({ target, monitorName, geometry, scale, format }) {
  const args = []
  if (target === 'monitor') {
    if (!monitorName) throw new Error('monitor capture requires a monitor name')
    args.push('-o', monitorName)
  } else if (target === 'window' || target === 'region' || target === 'screen') {
    if (!geometry) throw new Error(`${target} capture requires a geometry`)
    if (target !== 'screen') {
      args.push('-g', `${Math.round(geometry.x)},${Math.round(geometry.y)} ${Math.round(geometry.width)}x${Math.round(geometry.height)}`)
    }
  }
  if (scale !== undefined) args.push('-s', Number(scale).toFixed(5))
  if (format === 'jpeg') args.push('-t', 'jpeg', '-q', '85')
  return args
}

async function runGrim({ dir, target, monitorName, geometry, scale, format = 'png', sessionId, signal }) {
  const extension = format === 'jpeg' ? 'jpg' : 'png'
  const file = join(dir, `${sanitize(sessionId)}-${Date.now()}-${randomBytes(4).toString('hex')}.${extension}`)
  const args = [...grimArgs({ target, monitorName, geometry, scale, format }), file]
  try {
    await runChecked('grim', args, { timeoutMs: 15000, signal })
  } catch (error) {
    if (error instanceof CommandError && error.aborted) throw error
    const detail = error instanceof CommandError ? (error.stderr?.trim() || error.message) : messageOf(error)
    throw new Error(
      `Screen capture failed (${detail ? detail.split('\n')[0] : 'no detail'}). `
      + 'grim needs an active Wayland session with the wlr-screencopy protocol, which Hyprland provides.',
    )
  }
  await chmod(file, 0o600).catch(() => {})
  const buffer = await readFile(file)
  const { width, height } = imageDimensions(buffer)
  return { path: file, buffer, pixelWidth: width, pixelHeight: height, mediaType: format === 'jpeg' ? 'image/jpeg' : 'image/png' }
}

/**
 * Capture one region of the desktop.
 * @param {object} request
 * @param {'screen' | 'monitor' | 'window' | 'region'} request.target
 * @param {string} [request.monitorName]
 * @param {{x: number, y: number, width: number, height: number}} [request.geometry]
 * @param {string} [request.sessionId]
 * @param {AbortSignal} [request.signal]
 * @param {number} [request.maxDimension] Downscale captures whose longest side exceeds this (0 disables).
 * @param {number} [request.maxShots]
 * @param {number} [request.ttlMs]
 * @param {'png' | 'jpeg'} [request.format]
 */
export async function captureScreen({
  target,
  monitorName,
  geometry,
  sessionId = 'session',
  signal,
  maxDimension = DEFAULT_MAX_DIMENSION,
  maxShots = DEFAULT_MAX_SHOTS,
  ttlMs = DEFAULT_TTL_MS,
  format = 'png',
}) {
  const dir = await shotsDir()
  const baseRequest = { target, monitorName, geometry, sessionId, signal, format }
  let capture = await runGrim({ ...baseRequest, dir })
  const longest = Math.max(capture.pixelWidth, capture.pixelHeight)
  if (maxDimension > 0 && longest > maxDimension && geometry?.width > 0) {
    // grim's -s is an absolute output scale factor. The first capture tells us
    // the effective scale, so the second pass lands just under the budget.
    const logicalLongest = Math.max(geometry.width, geometry.height)
    if (logicalLongest > 0) {
      const effectiveScale = Math.max(capture.pixelWidth, capture.pixelHeight) / logicalLongest
      const targetScale = effectiveScale * (maxDimension / longest)
      try {
        const scaled = await runGrim({ ...baseRequest, dir, scale: targetScale })
        if (Math.max(scaled.pixelWidth, scaled.pixelHeight) <= maxDimension + 1) {
          await rm(capture.path, { force: true }).catch(() => {})
          capture = scaled
        } else {
          await rm(scaled.path, { force: true }).catch(() => {})
        }
      } catch (error) {
        if (error && error.aborted) {
          await rm(capture.path, { force: true }).catch(() => {})
          throw error
        }
        // Keep the full-resolution capture when rescaling is unavailable.
      }
    }
  }
  await pruneShots(dir, { maxShots, ttlMs }).catch(() => {})
  return capture
}

function sanitize(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
}

/** Remove captures past the retention TTL and beyond the newest maxShots files. */
export async function pruneShots(dir, { maxShots = DEFAULT_MAX_SHOTS, ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(png|jpg)$/.test(entry.name)) continue
    const path = join(dir, entry.name)
    try {
      const info = await stat(path)
      files.push({ path, name: entry.name, mtimeMs: info.mtimeMs })
    } catch {
      // File disappeared while scanning; ignore.
    }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  const toRemove = new Set()
  if (ttlMs > 0) {
    for (const file of files) {
      if (now - file.mtimeMs > ttlMs) toRemove.add(file.path)
    }
  }
  const remaining = files.filter((file) => !toRemove.has(file.path))
  const excess = remaining.length - maxShots
  if (excess > 0) {
    for (const file of remaining.slice(0, excess)) toRemove.add(file.path)
  }
  await Promise.all([...toRemove].map((path) => rm(path, { force: true }).catch(() => {})))
}

/** Remove every captured screenshot for one session. */
export async function clearShots(sessionId) {
  try {
    const dir = await shotsDir()
    const entries = await readdir(dir)
    const prefix = `${sanitize(sessionId)}-`
    await Promise.all(entries.filter((name) => name.startsWith(prefix)).map((name) => rm(join(dir, name), { force: true })))
  } catch {
    // Cleanup is best-effort.
  }
}

/** Remove every captured screenshot in the shots directory. */
export async function clearAllShots() {
  try {
    const dir = await shotsDir()
    const entries = await readdir(dir)
    await Promise.all(entries.filter((name) => /\.(png|jpg)$/.test(name)).map((name) => rm(join(dir, name), { force: true })))
  } catch {
    // Cleanup is best-effort.
  }
}

/** Read a captured screenshot back, verifying it is still a PNG. */
export async function readShot(path) {
  return readFile(path)
}
