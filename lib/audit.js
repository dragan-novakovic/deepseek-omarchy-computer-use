/** Durable action audit for computer use. @module audit */
import { appendFile, chmod, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { stateRoot } from './capture.js'

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const MAX_TAIL_SCAN_BYTES = 4 * 1024 * 1024
const TAIL_CHUNK_BYTES = 64 * 1024

function auditFile() {
  return join(stateRoot(), 'audit.jsonl')
}

/** Absolute path of the audit log for this host. */
export function auditFilePath() {
  return auditFile()
}

/**
 * Append one audit record. Audit failures never fail the action itself.
 * @param {Record<string, unknown>} entry
 * @param {{enabled?: boolean, maxBytes?: number}} [options]
 */
export async function recordAudit(entry, { enabled = true, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!enabled) return
  try {
    const root = stateRoot()
    await mkdir(root, { recursive: true, mode: 0o700 })
    await chmod(root, 0o700).catch(() => {})
    const file = auditFile()
    try {
      const info = await stat(file)
      if (Number.isFinite(maxBytes) && maxBytes > 0 && info.size >= maxBytes) {
        const backup = `${file}.1`
        await rm(backup, { force: true })
        await rename(file, backup)
        await chmod(backup, 0o600).catch(() => {})
      }
    } catch {
      // No existing audit file yet.
    }
    const line = `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`
    await appendFile(file, line, { mode: 0o600 })
    await chmod(file, 0o600).catch(() => {})
  } catch {
    // Auditing is best-effort; the action outcome is already reported.
  }
}

/**
 * Read the most recent audit records, tail-first so a large log is never loaded
 * into memory in full.
 * @param {number} limit Maximum records to return, newest last.
 */
export async function readAudit(limit = 20) {
  const wanted = Math.max(1, Math.min(Number(limit) || 20, 200))
  let handle
  try {
    handle = await open(auditFile(), 'r')
    const info = await handle.stat()
    let position = info.size
    let scanned = 0
    let remainder = Buffer.alloc(0)
    const collected = []
    while (position > 0 && collected.length < wanted && scanned < MAX_TAIL_SCAN_BYTES) {
      const chunkSize = Math.min(TAIL_CHUNK_BYTES, position, MAX_TAIL_SCAN_BYTES - scanned)
      position -= chunkSize
      scanned += chunkSize
      const chunk = Buffer.allocUnsafe(chunkSize)
      const { bytesRead } = await handle.read(chunk, 0, chunkSize, position)
      const data = Buffer.concat([chunk.subarray(0, bytesRead), remainder])
      let searchEnd = data.length
      let done = false
      while (searchEnd > 0) {
        const newline = data.lastIndexOf(0x0a, searchEnd - 1)
        if (newline === -1) {
          remainder = data.subarray(0, searchEnd)
          break
        }
        const line = data.subarray(newline + 1, searchEnd)
        if (line.length > 0) collected.push(line.toString('utf8'))
        searchEnd = newline
        if (collected.length >= wanted) {
          remainder = Buffer.alloc(0)
          done = true
          break
        }
      }
      if (done) break
      if (searchEnd === 0) remainder = Buffer.alloc(0)
    }
    if (collected.length < wanted && remainder.length > 0 && position === 0) {
      const line = remainder.toString('utf8').trim()
      if (line) collected.push(line)
    }
    const records = collected.slice(0, wanted).flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
    records.reverse()
    return records
  } catch {
    return []
  } finally {
    await handle?.close().catch(() => {})
  }
}
