/** Clipboard access through wl-clipboard. @module clipboard */
import { spawn } from 'node:child_process'
import { messageOf } from './exec.js'

const MAX_CLIPBOARD_BYTES = 1024 * 1024

/** Trim bytes that end in the middle of a UTF-8 sequence. */
function decodeTruncatedUtf8(buffer) {
  let end = buffer.length
  // Walk back over continuation bytes to the leading byte of the last sequence.
  let index = end - 1
  while (index >= 0 && (buffer[index] & 0xc0) === 0x80) index -= 1
  if (index >= 0) {
    const lead = buffer[index]
    const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
    if (expected > 1 && index + expected > end) end = index
  }
  return buffer.subarray(0, end).toString('utf8')
}

/** Read the Wayland clipboard as UTF-8 text. */
export async function readClipboard({ signal } = {}) {
  return await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Clipboard read was aborted'))
      return
    }
    let child
    try {
      child = spawn('wl-paste', ['--no-newline', '--type', 'text'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(new Error(`Clipboard read failed: ${messageOf(error)}. Install wl-clipboard.`))
      return
    }
    const chunks = []
    let bytes = 0
    let stderr = ''
    let truncated = false
    let settled = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(result)
    }
    const stop = (error) => {
      if (child.exitCode === null) child.kill('SIGKILL')
      finish(error)
    }
    const onAbort = () => stop(new Error('Clipboard read was aborted'))
    const timer = setTimeout(() => stop(new Error('Clipboard read timed out after 4000 ms')), 4000)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8')
    })
    child.stdout.on('data', (chunk) => {
      if (truncated) return
      if (bytes + chunk.length > MAX_CLIPBOARD_BYTES) {
        chunks.push(chunk.subarray(0, Math.max(0, MAX_CLIPBOARD_BYTES - bytes)))
        bytes = MAX_CLIPBOARD_BYTES
        truncated = true
        if (child.exitCode === null) child.kill('SIGTERM')
        return
      }
      chunks.push(chunk)
      bytes += chunk.length
    })
    child.once('error', (error) => {
      finish(new Error(`Clipboard read failed: ${messageOf(error)}. Install wl-clipboard.`))
    })
    child.once('close', (code) => {
      if (settled) return
      const text = decodeTruncatedUtf8(Buffer.concat(chunks))
      const message = stderr.trim()
      if (code === 0 || truncated) {
        finish(undefined, { text, empty: !truncated && text.length === 0, truncated })
        return
      }
      if (code === 1 && (message === '' || /nothing is copied|no selection/i.test(message))) {
        finish(undefined, { text: '', empty: true, truncated: false })
        return
      }
      finish(new Error(`Clipboard read failed: ${message || `wl-paste exited with ${code}`}`))
    })
  })
}

/** Replace the Wayland clipboard with text. */
export async function writeClipboard(text, { signal } = {}) {
  if (typeof text !== 'string') throw new Error('text must be a string')
  if (signal?.aborted) throw new Error('Clipboard write was aborted')
  // wl-copy forks a background owner that serves the selection; its inherited
  // pipes would otherwise keep the command open forever, so ignore them and
  // let the daemon outlive this call.
  return await new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('wl-copy', ['--type', 'text/plain;charset=utf-8'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: true,
      })
    } catch (error) {
      reject(new Error(`Clipboard write failed: ${messageOf(error)}. Install wl-clipboard.`))
      return
    }
    let settled = false
    const finish = (error, code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) {
        if (child.exitCode === null) child.kill('SIGKILL')
        reject(error)
        return
      }
      child.unref()
      if (code === 0 || code === undefined) resolve({ bytes: Buffer.byteLength(text) })
      else reject(new Error(`Clipboard write failed: wl-copy exited with code ${code}`))
    }
    const onAbort = () => finish(new Error('Clipboard write was aborted'))
    const timer = setTimeout(() => finish(new Error('Clipboard write timed out after 3000 ms')), 3000)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', (error) => finish(new Error(`Clipboard write failed: ${messageOf(error)}. Install wl-clipboard.`)))
    child.once('exit', (code) => finish(undefined, code))
    child.stdin.on('error', () => {})
    child.stdin.end(text)
  })
}
