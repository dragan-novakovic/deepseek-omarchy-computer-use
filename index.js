/** DeepSeek Harness computer use for Omarchy/Hyprland desktops. @module deepseek-omarchy-computer-use */
import { SessionStates } from './lib/state.js'
import { PointerHelper } from './lib/uinput.js'
import { createTools } from './lib/tools.js'
import { readAudit, recordAudit } from './lib/audit.js'

export const inject = ['tools', 'systemPrompt']

const DEFAULT_CONFIG = {
  consentMode: 'ask',
  captureBackend: 'grim',
  pointerBackend: 'uinput',
  audit: true,
  launchEnabled: true,
  allowedApps: [],
  maxClickHoldMs: 5000,
  dragDurationMs: 400,
}

const GUIDANCE = `<omarchy-computer-use>
You can observe and control the user's Omarchy (Hyprland) desktop with the omarchy_* tools.

Workflow:
1. omarchy_windows to find a window; omarchy_focus_window to bring it forward.
2. omarchy_screenshot with target "active" or a windowId; the result includes the image and a mapping.
3. Click with space "image" and coordinates measured in that screenshot (omarchy_click, omarchy_scroll, omarchy_drag).
4. Take another screenshot to verify the result instead of assuming the click landed.

Coordinate spaces: "screen" is global logical pixels (monitors are reported with x, y, width and height), "window" is relative to the window origin, "relative" is 0-999 thousandths of the window size, and "image" uses pixels in the last screenshot.

Consent: the first observation or input for an application asks the user in chat. Call /cu status, /cu stop, /cu resume or /cu revoke when the user asks. Do not bypass a refused request.

Safety: ask the user before destructive or irreversible actions (closing apps, sending messages, purchases, deleting files). Never type passwords, tokens or other secrets. Prefer a fresh screenshot over guessing after a failure. Text typed with omarchy_type goes to the focused window; focus the intended window first.
</omarchy-computer-use>`

export function resolveConfig(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULT_CONFIG }
  if (input.consentMode === 'allow') config.consentMode = 'allow'
  if (input.pointerBackend === 'none') config.pointerBackend = 'none'
  if (typeof input.captureBackend === 'string' && input.captureBackend !== '') config.captureBackend = input.captureBackend
  if (input.audit === false) config.audit = false
  if (input.launchEnabled === false) config.launchEnabled = false
  if (Number.isFinite(input.maxClickHoldMs)) config.maxClickHoldMs = Math.max(0, Math.min(30000, Math.round(input.maxClickHoldMs)))
  if (Number.isFinite(input.dragDurationMs)) config.dragDurationMs = Math.max(50, Math.min(5000, Math.round(input.dragDurationMs)))
  if (Array.isArray(input.allowedApps)) {
    config.allowedApps = [...new Set(input.allowedApps
      .filter((value) => typeof value === 'string' && value.trim() !== '')
      .map((value) => value.trim().toLowerCase()))]
  }
  if (config.captureBackend !== 'grim') {
    throw new Error(`Unsupported captureBackend "${config.captureBackend}"; this plugin implements "grim".`)
  }
  return config
}

/**
 * Register Omarchy computer-use tools, guidance and the /cu command.
 * @param {object} ctx Cordis context.
 * @param {object} [rawConfig] Bundle row configuration.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const states = new SessionStates()
  const helper = new PointerHelper()
  const tools = createTools({ ctx, config, states, helper })

  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool))
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // The registration is already gone.
        }
      }
    }
  }, 'omarchy-computer-use.tools')

  if (ctx.get('systemPrompt')) {
    let order = 950
    try {
      order = ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE')
    } catch {
      // A different prompt layout keeps the default order.
    }
    ctx.effect(() => ctx.systemPrompt.section({ name: 'omarchy-computer-use', order, text: GUIDANCE }), 'omarchy-computer-use.guidance')
  }

  ctx.effect(() => () => helper.dispose(), 'omarchy-computer-use.pointer')

  const commands = ctx.get('commands')
  if (commands) {
    ctx.effect(() => commands.register({
      name: 'cu',
      description: 'Inspect or stop Omarchy computer use for this session',
      input: { hint: 'status | stop | resume | revoke <app|all> | audit [count]' },
      handler: (invocation) => handleCommand(ctx, config, states, invocation),
    }), 'omarchy-computer-use.commands')
  }

  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.effect(() => () => states.delete(agent.id), 'omarchy-computer-use.session')
  })
}

async function handleCommand(ctx, config, states, invocation) {
  const agent = invocation.agent
  if (!agent) return { kind: 'error', text: 'Computer use commands need a live session.' }
  const state = states.get(agent.id)
  const [verb = 'status', ...rest] = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
  try {
    switch (verb.toLowerCase()) {
      case 'status': {
        const parts = [
          `Computer use is ${state.stopped ? 'stopped' : 'active'} for this session.`,
          `Consent mode: ${config.consentMode}.`,
          `Allowed: ${state.allowed.size > 0 ? [...state.allowed].join(', ') : 'nothing yet'}.`,
        ]
        if (state.lastAction) parts.push(`Last action: ${state.lastAction.action} at ${state.lastAction.time}.`)
        if (state.mapping) {
          parts.push(`Last screenshot mapping: ${state.mapping.screen.width}x${state.mapping.screen.height} at ${state.mapping.origin.x},${state.mapping.origin.y}${state.mapping.windowId ? ` for window ${state.mapping.windowId}` : ''}.`)
        }
        return { kind: 'success', text: parts.join(' ') }
      }
      case 'stop': {
        state.stopped = true
        await recordAudit({ session: state.sessionId, action: 'stop', source: 'command' })
        return { kind: 'success', text: 'Computer use is stopped for this session. Type /cu resume to allow it again.' }
      }
      case 'resume': {
        state.stopped = false
        await recordAudit({ session: state.sessionId, action: 'resume', source: 'command' })
        return { kind: 'success', text: 'Computer use is active again for this session.' }
      }
      case 'revoke': {
        const target = rest[0]?.toLowerCase()
        if (!target) return { kind: 'error', text: 'Usage: /cu revoke <application class|all>' }
        const before = state.allowed.size
        if (target === 'all') state.allowed.clear()
        else {
          for (const key of [...state.allowed]) {
            if (key === `app:${target}`) state.allowed.delete(key)
          }
          state.allowed.delete(`app:${target}`)
        }
        await recordAudit({ session: state.sessionId, action: 'revoke', target, removed: before - state.allowed.size, source: 'command' })
        if (before === state.allowed.size) {
          return {
            kind: 'success',
            text: target === 'all'
              ? 'No grants were recorded in this session.'
              : `No grant for "${target}" was recorded in this session.`,
          }
        }
        return { kind: 'success', text: `Revoked access for "${target}". The next request asks again.` }
      }
      case 'audit': {
        const limit = Math.max(1, Math.min(100, Number.parseInt(rest[0] ?? '10', 10) || 10))
        const records = await readAudit(limit)
        if (records.length === 0) return { kind: 'success', text: 'No computer-use audit records yet.' }
        const lines = records.map((record) => `${record.time} ${record.tool ?? 'consent'} ${record.action ?? ''} ${record.outcome ?? ''}`.trim())
        return { kind: 'success', text: `${lines.join('\n')}\n\nAudit file: ~/.dsh/omarchy-computer-use/audit.jsonl` }
      }
      case 'help':
      default:
        return {
          kind: 'success',
          text: 'Usage: /cu status | /cu stop | /cu resume | /cu revoke <app|all> | /cu audit [count]',
        }
    }
  } catch (error) {
    return { kind: 'error', text: `Computer use command failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}
