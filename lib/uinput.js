/** Long-lived uinput pointer helper process. @module uinput */
import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { messageOf } from './exec.js'

const HELPER = fileURLToPath(new URL('../scripts/uinput-helper.py', import.meta.url))
const PYTHON = process.env.DSH_PYTHON || 'python3'
const UINPUT = '/dev/uinput'

/**
 * Access and setup check for the virtual pointer device.
 * @returns {Promise<{available: boolean, reason?: string}>}
 */
export async function pointerAvailability() {
  try {
    await access(UINPUT, constants.W_OK)
  } catch {
    return {
      available: false,
      reason: `No write access to ${UINPUT}. Add a udev rule such as 'KERNEL=="uinput", MODE="0660", GROUP="input"' `
        + 'and add your user to the input group, then reload the rules and replug or reload uinput.',
    }
  }
  return { available: true }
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
    if (!check.available) throw new Error(check.reason)
    const child = spawn(PYTHON, ['-u', HELPER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    this.#child = child
    this.#stderr = ''
    child.stderr.on('data', (chunk) => {
      this.#stderr += chunk.toString('utf8').slice(0, 4000)
    })
    await new Promise((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => {
        cleanup()
        child.kill('SIGKILL')
        reject(new Error(`The pointer helper did not start within ${this.timeoutMs} ms${this.#stderr ? `: ${this.#stderr.trim().split('\n').at(-1)}` : ''}`))
      }, this.timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        child.off('error', onError)
        child.stdout.off('data', onData)
      }
      const onError = (error) => {
        cleanup()
        reject(new Error(`The pointer helper could not start (${messageOf(error)}). Install python3.`))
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
            child.kill('SIGKILL')
            reject(new Error(`The pointer helper failed to create its device: ${message.error}`))
            return
          }
        }
      }
      child.once('error', onError)
      child.stdout.on('data', onData)
    })
    child.stdout.on('data', (chunk) => this.#consume(chunk))
    child.once('exit', (code, signal) => {
      if (this.#closing) return
      const error = new Error(`The pointer helper exited unexpectedly (code ${code}, signal ${signal ?? 'none'})${this.#stderr ? `: ${this.#stderr.trim().split('\n').at(-1)}` : ''}`)
      this.#fail(error)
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
      clearTimeout(pending.timer)
      if (message.error !== undefined) pending.reject(new Error(String(message.error)))
      else pending.resolve(message.result)
    }
    return undefined
  }

  #fail(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
    this.#child = undefined
  }

  /**
   * Dispatch one helper operation.
   * @param {string} op Operation name understood by the helper.
   * @param {Record<string, unknown>} params Operation parameters.
   * @param {{timeoutMs?: number}} [options] Per-call bound.
   */
  async request(op, params = {}, { timeoutMs = this.timeoutMs } = {}) {
    await this.ensure()
    const child = this.#child
    if (!child || child.exitCode !== null) throw new Error('The pointer helper is not running')
    const id = ++this.#sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`Pointer input timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`, (error) => {
        if (!error) return
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(new Error(`Pointer helper write failed: ${messageOf(error)}`))
      })
    })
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
    this.#fail(new Error('Pointer helper disposed'))
    this.#child = undefined
    this.#closing = false
  }
}
