/** Consent gate backed by the Harness approval service. @module consent */
import { recordAudit } from './audit.js'

export const SCREEN_KEY = 'screen'
export const CLIPBOARD_KEY = 'clipboard'
export const LAUNCH_KEY = 'launch'

/** Consent key for one application class. */
export function appKey(window) {
  return `app:${String(window?.class ?? 'unknown').toLowerCase()}`
}

const OUTCOME_MESSAGES = {
  rejected: 'The user declined desktop access for this request. Do not retry; ask what they would like instead.',
  cancelled: 'The user cancelled the desktop access request.',
  unavailable: 'No approval answerer is available, so desktop access was refused. The user can set consentMode: "allow" '
    + 'in the plugin configuration, or change the session approval policy, and retry.',
}

/**
 * Obtain consent for the requested capability keys, once per live session.
 * @param {object} ctx Plugin context, for optional services.
 * @param {object} request
 * @param {object} request.execution Tool execution (agent, callId, signal).
 * @param {import('./state.js').SessionState} request.state
 * @param {string} request.toolName
 * @param {readonly string[]} request.keys Capability keys this call needs.
 * @param {string} request.reason Human-facing explanation for the prompt.
 * @param {'ask' | 'allow'} request.mode Configured consent mode.
 * @param {boolean} [request.audit] Whether consent decisions are written to the audit log.
 */
export async function authorize(ctx, { execution, state, toolName, keys, reason, mode, audit = true }) {
  if (state.stopped) throw new Error('Computer use is stopped for this session. The user can run /cu resume to allow it again.')
  if (mode === 'allow') return
  const missing = keys.filter((key) => !state.allowed.has(key))
  if (missing.length === 0) return
  const agent = execution.agent
  if (!agent) throw new Error('omarchy-computer-use tools require an agent-owned session')
  const approval = ctx.get?.('approval')
  if (!approval) {
    throw new Error('Desktop access needs the approval service, which is not mounted in this profile. '
      + 'Set consentMode: "allow" in the plugin configuration to trust every session, or mount the approval plugin.')
  }
  let outcome
  try {
    outcome = await approval.request({
      agent,
      toolName,
      callId: execution.callId,
      reason,
      displayReason: { en: reason },
      signal: execution.signal,
    })
  } catch (error) {
    throw new Error(`Desktop access could not be requested: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (outcome === 'allowed-once') {
    for (const key of missing) state.allowed.add(key)
    await recordAudit({
      session: state.sessionId,
      tool: toolName,
      action: 'consent',
      keys: missing,
      outcome: 'allowed',
    }, { enabled: audit })
    return
  }
  await recordAudit({ session: state.sessionId, tool: toolName, action: 'consent', keys: missing, outcome }, { enabled: audit })
  throw new Error(OUTCOME_MESSAGES[outcome] ?? `Desktop access was refused (${outcome}).`)
}
