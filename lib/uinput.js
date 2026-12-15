/** Long-lived uinput pointer helper process. @module uinput */
import { spawn } from 'node:child_process'
import { access, constants, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { commandExists, messageOf } from './exec.js'

const HELPER = fileURLToPath(new URL('../scripts/uinput-helper.py', import.meta.url))
const UINPUT = '/dev/uinput'

const UDEV_RULE = 'KERNEL=="uinput", MODE="0660", GROUP="input", OPTIONS+="static_node=uinput", TAG+="uaccess"'

async function inputGroups() {
  try {
    const groups = await readFile('/etc/group', 'utf8')
    const line = groups.split('\n').find((entry) => entry.startsWith('input:'))
    if (!line) return undefined
    const gid = Number(line.split(':')[2])
    if (!Number.isFinite(gid)) return undefined
    const memberGids = typeof process.getgroups === 'function' ? process.getgroups() : []
    return { gid, member: memberGids.includes(gid) }
  } catch {
    return undefined
  }
}

async function moduleLoaded() {
  try {
    return /(?:^|\s)uinput(?:\s|$)/m.test(await readFile('/proc/misc', 'utf8'))
  } catch {
    return false
  }
}

/**
 * Detailed diagnostics for the virtual pointer device setup.
 * @returns {Promise<{available: boolean, reason?: string, checks?: object, setup?: string[]}>}
 */
export async function pointerAvailability() {
  let exists = true
  let writable = true
  try {
    await access(UINPUT, constants.F_OK)
  } catch {
    exists = false
  }
  if (exists) {
    try {
      await access(UINPUT, constants.W_OK)
    } catch {
      writable = false
    }
  }
  const [loaded, group, python3] = await Promise.all([moduleLoaded(), inputGroups(), commandExists(process.env.DSH_PYTHON || 'python3')])
  const checks = {
    devicePresent: exists,
    deviceWritable: writable,
    moduleLoaded: loaded,
    inputGroupMember: group ? group.member : undefined,
    python3,
  }
  if (writable && python3) return { available: true, checks }
  const setup = []
  if (!loaded) {
    setup.push('sudo modprobe uinput')
    setup.push("echo uinput | sudo tee /etc/modules-load.d/omarchy-computer-use.conf >/dev/null")
  }
  if (!exists || !writable) {
    setup.push(`echo '${UDEV_RULE}' | sudo tee /etc/udev/rules.d/60-omarchy-computer-use.rules >/dev/null`)
    setup.push('sudo udevadm control --reload-rules && sudo udevadm trigger')
    if (group && !group.member) setup.push('sudo usermod -aG input "$USER"  # then log out and back in')
  }
  if (!python3) setup.push('Install python3 for the virtual pointer helper')
  const reasons = []
  if (!loaded) reasons.push('the uinput kernel module is not loaded')
  if (!exists) reasons.push(`${UINPUT} does not exist`)
  else if (!writable) reasons.push(`no write access to ${UINPUT}`)
  if (!python3) reasons.push('python3 was not found')
  return {
    available: false,
    reason: `${reasons.join('; ')}. Run the setup commands from omarchy_status, then retry.`,
    checks,
    setup,
  }
}

function abortReason(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('Pointer input was aborted')
  error.name = 'AbortError'
  return error
}

/** Owns one helper subprocess and correlates JSON requests with responses. */
export class PointerHelper {
  #child = undefined
  #starting = undefined
  #buffer = ''
  #sequence = 0
  #pending = new Map()
  #stderr = ''
  #closing = false

  constructor({ timeoutMs = 20000 } = {}) {
    this.timeoutMs = timeoutMs
  }

  async ensure() {
    if (this.#child && this.#child.exitCode === null) return
    this.#starting ??= this.#start().finally(() => { this.#starting = undefined })
    await this.#starting
  }

  async #start() {
    const check = await pointerAvailability()
    if (!check.available) {
      const setup = check.setup?.length ? ` Setup: ${check.setup.join('; ')}` : ''
      throw new Error(`${check.reason}${setup}`)
    }
    const python = process.env.DSH_PYTHON || 'python3'
    const child = spawn(python, ['-u', HELPER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    this.#child = child
    this.#buffer = ''
    this.#stderr = ''
    const failStart = (error) => {
      if (this.#child === child) this.#child = undefined
      if (child.exitCode === null) child.kill('SIGKILL')
      throw error
    }
    child.stderr.on('data', (chunk) => {
      if (this.#stderr.length < 4000) this.#stderr += chunk.toString('utf8').slice(0, 4000 - this.#stderr.length)
    })
    try {
      await new Promise((resolve, reject) => {
        let buffer = ''
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error(`The pointer helper did not start within ${this.timeoutMs} ms${this.#stderr ? `: ${this.#stderr.trim().split('\n').at(-1)}` : ''}`))
        }, this.timeoutMs)
        const cleanup = () => {
          clearTimeout(timer)
          child.off('error', onError)
          child.off('exit', onExit)
          child.stdout.off('data', onData)
        }
        const onError = (error) => {
          cleanup()
          reject(new Error(`The pointer helper could not start (${messageOf(error)}). Install python3.`))
        }
        const onExit = (code, exitSignal) => {
          cleanup()
          reject(new Error(`The pointer helper exited during startup (code ${code}, signal ${exitSignal ?? 'none'})${this.#stderr ? `: ${this.#stderr.trim().split('\n').at(-1)}` : ''}`))
        }
        const onData = (chunk) => {
          buffer += chunk.toString('utf8')
          let newline
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            if (!line) continue
            let message
            try {
              message = JSON.parse(line)
            } catch {
              continue
            }
            if (message.ready === true) {
              cleanup()
              resolve()
              return
            }
            if (message.ready === false) {
              cleanup()
              reject(new Error(`The pointer helper failed to create its device: ${message.error}`))
              return
            }
          }
        }
        child.once('error', onError)
        child.once('exit', onExit)
        child.stdout.on('data', onData)
      })
    } catch (error) {
      failStart(error)
    }
    child.stdout.on('data', (chunk) => this.#consume(chunk))
    child.once('exit', (code, signal) => {
      if (this.#closing || this.#child !== child) return
      const error = new Error(`The pointer helper exited unexpectedly (code ${code}, signal ${signal ?? 'none'})${this.#stderr ? `: ${this.#stderr.trim().split('\n').at(-1)}` : ''}`)
      this.#fail(error, child)
    })
  }

  #consume(chunk) {
    this.#buffer += chunk.toString('utf8')
    let newline
    while ((newline = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, newline).trim()
      this.#buffer = this.#buffer.slice(newline + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id === undefined) {
        if (message.ready === false) this.#fail(new Error(String(message.error ?? 'pointer helper startup failed')))
        continue
      }
      const pending = this.#pending.get(message.id)
      if (!pending) continue
      this.#pending.delete(message.id)
      pending.cleanup()
      if (message.error !== undefined) pending.reject(new Error(String(message.error)))
      else pending.resolve(message.result)
    }
    return undefined
  }

  #fail(error, failedChild) {
    if (failedChild && this.#child !== failedChild) return
    for (const pending of this.#pending.values()) {
      pending.cleanup()
      pending.reject(error)
    }
    this.#pending.clear()
    this.#buffer = ''
    if (!failedChild || this.#child === failedChild) this.#child = undefined
  }

  /**
   * Dispatch one helper operation.
   * @param {string} op Operation name understood by the helper.
   * @param {Record<string, unknown>} params Operation parameters.
   * @param {{timeoutMs?: number, signal?: AbortSignal}} [options] Per-call bound and cancellation.
   */
  async request(op, params = {}, { timeoutMs = this.timeoutMs, signal } = {}) {
    if (signal?.aborted) throw abortReason(signal)
    await this.ensure()
    const child = this.#child
    if (!child || child.exitCode !== null) throw new Error('The pointer helper is not running')
    const id = ++this.#sequence
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (!this.#pending.has(id)) return
        this.#pending.delete(id)
        cleanup()
        reject(abortReason(signal))
      }
      const timer = setTimeout(() => {
        if (!this.#pending.has(id)) return
        this.#pending.delete(id)
        cleanup()
        reject(new Error(`Pointer input timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, { resolve, reject, cleanup, timer })
      child.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`, (error) => {
        if (!error) return
        const pending = this.#pending.get(id)
        if (!pending) return
        this.#pending.delete(id)
        pending.cleanup()
        reject(new Error(`Pointer helper write failed: ${messageOf(error)}`))
      })
    })
  }

  /** Kill the helper immediately, releasing any held buttons and rejecting requests. */
  interrupt(reason = 'Pointer helper interrupted') {
    const child = this.#child
    this.#fail(new Error(reason), child)
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }

  async dispose() {
    const child = this.#child
    if (!child) return
    this.#closing = true
    if (child.exitCode === null) {
      try {
        child.stdin.write(`${JSON.stringify({ op: 'quit' })}\n`)
      } catch {
        // The pipe is already gone; terminate below.
      }
      const exited = new Promise((resolve) => child.once('exit', resolve))
      const killed = setTimeout(() => child.kill('SIGKILL'), 1000)
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))])
      clearTimeout(killed)
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    this.#fail(new Error('Pointer helper disposed'), child)
    this.#child = undefined
    this.#closing = false
  }
}
