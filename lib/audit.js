/** Durable action audit for computer use. @module audit */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stateRoot } from './capture.js'

function auditFile() {
  return join(stateRoot(), 'audit.jsonl')
}

/**
 * Append one audit record. Audit failures never fail the action itself.
 * @param {Record<string, unknown>} entry
 */
export async function recordAudit(entry) {
  try {
    await mkdir(stateRoot(), { recursive: true })
    const line = `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`
    await appendFile(auditFile(), line, { mode: 0o600 })
  } catch {
    // Auditing is best-effort; the action outcome is already reported.
  }
}

/**
 * Read the most recent audit records.
 * @param {number} limit Maximum records to return, newest last.
 */
export async function readAudit(limit = 20) {
  try {
    const raw = await readFile(auditFile(), 'utf8')
    const lines = raw.split('\n').filter(Boolean).slice(-Math.max(1, Math.min(limit, 200)))
    return lines.flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}
