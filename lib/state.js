/** Per-session consent, stop switch and screenshot mapping. @module state */

/** Mutable state owned by one live conversation. */
export class SessionState {
  constructor(sessionId) {
    this.sessionId = sessionId
    this.allowed = new Set()
    this.stopped = false
    this.abort = new AbortController()
    this.mapping = undefined
    this.screenshots = 0
    this.lastAction = undefined
  }

  /** Record one notable action for `/cu status`. */
  note(action) {
    this.lastAction = { action, time: new Date().toISOString() }
  }

  /** Stop computer use and cancel operations owned by this session. */
  stop() {
    this.stopped = true
    if (!this.abort.signal.aborted) this.abort.abort(new Error('Computer use is stopped for this session.'))
  }

  /** Allow computer use again and arm a fresh cancellation signal. */
  resume() {
    this.stopped = false
    if (this.abort.signal.aborted) this.abort = new AbortController()
  }
}

/** Session-keyed state with explicit disposal. */
export class SessionStates {
  #states = new Map()
  #globalStopped = false

  get(agentId) {
    let state = this.#states.get(agentId)
    if (!state) {
      state = new SessionState(agentId)
      if (this.#globalStopped) state.stop()
      this.#states.set(agentId, state)
    }
    return state
  }

  delete(agentId) {
    const state = this.#states.get(agentId)
    if (state && !state.abort.signal.aborted) state.abort.abort(new Error('Session disposed'))
    this.#states.delete(agentId)
  }

  /** Stop every live session and make new sessions start stopped too. */
  stopAll() {
    this.#globalStopped = true
    for (const state of this.#states.values()) state.stop()
  }

  /** Resume one session and clear the global stop flag. */
  resume(agentId) {
    this.#globalStopped = false
    this.get(agentId).resume()
  }

  /** Resume every live session and clear the global stop flag. */
  resumeAll() {
    this.#globalStopped = false
    for (const state of this.#states.values()) state.resume()
  }

  entries() {
    return [...this.#states.entries()]
  }

  clear() {
    for (const state of this.#states.values()) {
      if (!state.abort.signal.aborted) state.abort.abort(new Error('Plugin disposed'))
    }
    this.#states.clear()
    this.#globalStopped = false
  }
}

/**
 * Serialize desktop actions across sessions. Desktop input is global: two
 * sessions must never interleave focus changes, clicks or typing.
 */
export class SerialLock {
  #tail = Promise.resolve()

  /** Run one task after every previously queued task has finished. */
  run(task) {
    const previous = this.#tail
    let release
    this.#tail = new Promise((resolve) => { release = resolve })
    return previous.then(async () => {
      try {
        return await task()
      } finally {
        release()
      }
    })
  }
}
