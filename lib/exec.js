/** Bounded child-process execution with binary-safe output. @module exec */
import { spawn } from 'node:child_process'

const MAX_BYTES = 8 * 1024 * 1024

/** Failure of an external helper command, carrying what it printed. */
export class CommandError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'CommandError'
    this.command = details.command
    this.exitCode = details.exitCode
    this.stderr = details.stderr
    this.stdout = details.stdout
  }
}

/**
 * Run one command and collect its output.
 * @param {string} command Executable name or path.
 * @param {readonly string[]} args Arguments without shell interpretation.
 * @param {{timeoutMs?: number, input?: string | Uint8Array, env?: NodeJS.ProcessEnv, cwd?: string}} [options]
 *   Bounds, stdin content, environment and directory.
 * @returns {Promise<{exitCode: number | null, signal: string | null, stdout: Buffer, stderr: Buffer}>}
 */
export function run(command, args, options = {}) {
  const { timeoutMs = 5000, input, env, cwd } = options
  return new Promise((resolve, reject) => {
    let settled = false
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: env ?? process.env,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(new CommandError(`${command} could not be started: ${messageOf(error)}`, { command }))
      return
    }
    const stdout = []
    const stderr = []
    let bytes = 0
    const collect = (chunks) => (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BYTES) {
        child.kill('SIGKILL')
        return
      }
      chunks.push(chunk)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new CommandError(`${command} failed: ${messageOf(error)}`, { command }))
    })
    const timer = setTimeout(() => {
      if (settled) return
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      })
    })
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }
  })
}

/** Run a command that must succeed; rejects with its stderr otherwise. */
export async function runChecked(command, args, options = {}) {
  const result = await run(command, args, options)
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString('utf8').trim()
    const stdout = result.stdout.toString('utf8').trim()
    throw new CommandError(
      `${command} exited with code ${result.exitCode}${stderr ? `: ${stderr.split('\n')[0]}` : ''}`,
      { command, exitCode: result.exitCode, stderr, stdout },
    )
  }
  return result
}

/** Whether an executable resolves on PATH. */
export async function commandExists(command) {
  const result = await run('sh', ['-lc', `command -v ${shellQuote(command)} >/dev/null 2>&1`], { timeoutMs: 3000 })
  return result.exitCode === 0
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** Readable message for an unknown thrown value. */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
