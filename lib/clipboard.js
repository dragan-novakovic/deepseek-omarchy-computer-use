/** Clipboard access through wl-clipboard. @module clipboard */
import { spawn } from 'node:child_process'
import { run, messageOf } from './exec.js'

const MAX_CLIPBOARD_BYTES = 1024 * 1024

/** Read the Wayland clipboard as UTF-8 text. */
export async function readClipboard() {
  let result
  try {
    result = await run('wl-paste', ['--no-newline', '--type', 'text'], { timeoutMs: 4000 })
  } catch (error) {
    throw new Error(`Clipboard read failed: ${messageOf(error)}. Install wl-clipboard.`)
  }
  if (result.exitCode !== 0) {
    const message = result.stderr.toString('utf8').trim()
    if (/nothing is copied|no selection|No selection/i.test(message) || result.exitCode === 1) {
      return { text: '', empty: true }
    }
    throw new Error(`Clipboard read failed: ${message || `wl-paste exited with ${result.exitCode}`}`)
  }
  const text = result.stdout.subarray(0, MAX_CLIPBOARD_BYTES).toString('utf8')
  return { text, empty: false, truncated: result.stdout.length > MAX_CLIPBOARD_BYTES }
}

/** Replace the Wayland clipboard with text. */
export async function writeClipboard(text) {
  if (typeof text !== 'string') throw new Error('text must be a string')
  // wl-copy forks a background owner that serves the selection; its inherited
  // pipes would otherwise keep the command open forever, so ignore them and
  // let the daemon outlive this call.
  return await new Promise((resolve, reject) => {
    const child = spawn('wl-copy', ['--type', 'text/plain;charset=utf-8'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true,
    })
    let settled = false
    const timer = setTimeout(() => finish(undefined, 0), 3000)
    const finish = (error, code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.unref()
      if (error) reject(error)
      else if (code === 0 || code === undefined) resolve({ bytes: Buffer.byteLength(text) })
      else reject(new Error(`Clipboard write failed: wl-copy exited with code ${code}`))
    }
    child.once('error', (error) => finish(new Error(`Clipboard write failed: ${messageOf(error)}. Install wl-clipboard.`)))
    child.once('exit', (code) => finish(undefined, code))
    child.stdin.on('error', () => {})
    child.stdin.end(text)
  })
}
