/** Screen capture through grim, with PNG geometry inspection. @module capture */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { run, runChecked, CommandError, messageOf } from './exec.js'

const MAX_SHOTS = 40

/** Root directory that keeps plugin runtime files for this host. */
export function stateRoot() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'omarchy-computer-use')
}

async function shotsDir() {
  const dir = join(stateRoot(), 'shots')
  await mkdir(dir, { recursive: true })
  return dir
}

/** Decode a PNG's pixel dimensions from its IHDR chunk. */
export function pngDimensions(buffer) {
  if (buffer.length < 24) throw new Error('captured file is too short to be a PNG')
  const signature = buffer.subarray(0, 8).toString('latin1')
  if (signature !== '\x89PNG\r\n\x1a\n') throw new Error('capture backend did not produce a PNG')
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * Capture one region of the desktop.
 * @param {object} request
 * @param {'screen' | 'monitor' | 'window' | 'region'} request.target
 * @param {string} [request.monitorName]
 * @param {{x: number, y: number, width: number, height: number}} [request.geometry]
 * @param {string} [request.sessionId]
 * @param {AbortSignal} [request.signal]
 */
export async function captureScreen({ target, monitorName, geometry, sessionId = 'session', signal }) {
  const dir = await shotsDir()
  const file = join(dir, `${sanitize(sessionId)}-${Date.now()}-${randomBytes(4).toString('hex')}.png`)
  const args = []
  if (target === 'monitor') {
    if (!monitorName) throw new Error('monitor capture requires a monitor name')
    args.push('-o', monitorName)
  } else if (target === 'window' || target === 'region') {
    if (!geometry) throw new Error(`${target} capture requires a geometry`)
    args.push('-g', `${Math.round(geometry.x)},${Math.round(geometry.y)} ${Math.round(geometry.width)}x${Math.round(geometry.height)}`)
  }
  args.push(file)
  try {
    await runChecked('grim', args, { timeoutMs: 15000, signal })
  } catch (error) {
    const detail = error instanceof CommandError ? error.stderr : messageOf(error)
    throw new Error(
      `Screen capture failed (${detail ? detail.split('\n')[0] : 'no detail'}). `
      + 'grim needs an active Wayland session with the wlr-screencopy protocol, which Hyprland provides.',
    )
  }
  const buffer = await readFile(file)
  const { width, height } = pngDimensions(buffer)
  await pruneShots(dir).catch(() => {})
  return { path: file, buffer, pixelWidth: width, pixelHeight: height }
}

function sanitize(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
}

async function pruneShots(dir) {
  const entries = await readdir(dir)
  if (entries.length <= MAX_SHOTS) return
  const sorted = entries.filter((name) => name.endsWith('.png')).sort()
  const excess = sorted.length - MAX_SHOTS
  await Promise.all(sorted.slice(0, excess).map((name) => rm(join(dir, name), { force: true })))
}

/** Remove every captured screenshot for one session at plugin disposal. */
export async function clearShots(sessionId) {
  const dir = await shotsDir()
  const entries = await readdir(dir)
  const prefix = `${sanitize(sessionId)}-`
  await Promise.all(entries.filter((name) => name.startsWith(prefix)).map((name) => rm(join(dir, name), { force: true })))
}

/** Read a captured screenshot back, verifying it is still a PNG. */
export async function readShot(path) {
  return readFile(path)
}
