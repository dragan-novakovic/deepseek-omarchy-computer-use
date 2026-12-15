/** Bounded child-process execution with binary-safe output. @module exec */
import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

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
    this.timedOut = details.timedOut === true
    this.aborted = details.aborted === true
  }
}

function abortError(command, signal) {
  const reason = signal?.reason
  const message = reason instanceof Error && reason.message
    ? `${command} was aborted: ${reason.message}`
    : `${command} was aborted`
  const error = new CommandError(message, { command, aborted: true })
  error.name = 'AbortError'
  return error
}

/** Whether an error was caused by an aborted execution signal. */
export function isAbortError(error) {
  return error instanceof Error && (error.name === 'AbortError' || error.aborted === true)
}

/**
 * Run one command and collect its output.
 * @param {string} command Executable name or path.
 * @param {readonly string[]} args Arguments without shell interpretation.
 * @param {{timeoutMs?: number, input?: string | Uint8Array, env?: NodeJS.ProcessEnv, cwd?: string, signal?: AbortSignal, maxBytes?: number}} [options]
 *   Bounds, stdin content, environment, directory, cancellation and output limit.
 * @returns {Promise<{exitCode: number | null, signal: string | null, stdout: Buffer, stderr: Buffer}>}
 */
export function run(command, args, options = {}) {
  const { timeoutMs = 5000, input, env, cwd, signal, maxBytes = MAX_BYTES } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(command, signal))
      return
    }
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
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      if (child.exitCode === null) child.kill('SIGKILL')
      reject(error)
    }
    const onAbort = () => fail(abortError(command, signal))
    const collect = (chunks) => (chunk) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > maxBytes) {
        fail(new CommandError(`${command} output exceeded ${maxBytes} bytes`, { command }))
        return
      }
      chunks.push(chunk)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.on('error', (error) => {
      fail(new CommandError(`${command} failed: ${messageOf(error)}`, { command }))
    })
    timer = setTimeout(() => {
      fail(new CommandError(`${command} timed out after ${timeoutMs} ms`, { command, timedOut: true }))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('close', (exitCode, childSignal) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode,
        signal: childSignal,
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

/** Whether an executable resolves on PATH (without spawning a login shell). */
export async function commandExists(command) {
  if (typeof command !== 'string' || command === '') return false
  const isExecutable = async (candidate) => {
    try {
      await access(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  if (command.includes('/') || isAbsolute(command)) return isExecutable(command)
  const path = process.env.PATH ?? ''
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    if (await isExecutable(join(dir, command))) return true
  }
  return false
}

/** Readable message for an unknown thrown value. */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
