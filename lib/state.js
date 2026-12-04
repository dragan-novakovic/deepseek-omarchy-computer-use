/** Per-session consent, stop switch and screenshot mapping. @module state */

/** Mutable state owned by one live conversation. */
export class SessionState {
  constructor(sessionId) {
    this.sessionId = sessionId
    this.allowed = new Set()
    this.stopped = false
    this.mapping = undefined
    this.screenshots = 0
    this.lastAction = undefined
  }

  /** Record one notable action for `/cu status`. */
  note(action) {
    this.lastAction = { action, time: new Date().toISOString() }
  }
}

/** Session-keyed state with explicit disposal. */
export class SessionStates {
  #states = new Map()

  get(agentId) {
    let state = this.#states.get(agentId)
    if (!state) {
      state = new SessionState(agentId)
      this.#states.set(agentId, state)
    }
    return state
  }

  delete(agentId) {
    this.#states.delete(agentId)
  }

  entries() {
    return [...this.#states.entries()]
  }

  clear() {
    this.#states.clear()
  }
}
