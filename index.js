/** DeepSeek Harness computer use for Omarchy/Hyprland desktops. @module deepseek-omarchy-computer-use */
import { SerialLock, SessionStates } from './lib/state.js'
import { PointerHelper } from './lib/uinput.js'
import { createTools } from './lib/tools.js'
import { auditFilePath, readAudit, recordAudit } from './lib/audit.js'
import { clearShots } from './lib/capture.js'

export const inject = ['tools', 'systemPrompt']

const DEFAULT_CONFIG = {
  consentMode: 'ask',
  captureBackend: 'grim',
  pointerBackend: 'uinput',
  audit: true,
  auditMaxBytes: 5 * 1024 * 1024,
  launchEnabled: true,
  allowedApps: [],
  maxClickHoldMs: 5000,
  dragDurationMs: 400,
  screenshotFormat: 'png',
  maxScreenshotDimension: 1920,
  screenshotMaxFiles: 40,
  screenshotTtlMinutes: 1440,
}

const GUIDANCE = `<omarchy-computer-use>
You can observe and control the user's Omarchy (Hyprland) desktop with the omarchy_* tools.

Workflow:
1. omarchy_windows to find a window; omarchy_focus_window to bring it forward.
2. omarchy_screenshot with target "active" or a windowId; the result includes the image and a mapping.
3. Click with space "image" and coordinates measured in that screenshot (omarchy_click, omarchy_scroll, omarchy_drag).
4. Take another screenshot to verify the result instead of assuming the click landed.

Coordinate spaces: "screen" is global logical pixels (monitors are reported with x, y, width and height), "window" is relative to the window origin, "relative" is 0-999 thousandths of the window size, and "image" uses pixels in the last screenshot.

Input: omarchy_click, omarchy_scroll and omarchy_drag accept modifiers (ctrl, shift, alt, super). For models without image input, omarchy_screenshot with ocr: true returns Tesseract text with image-pixel line boxes. If wtype cannot type, omarchy_type may transparently fall back to clipboard paste.

Consent: the first observation or input for an application asks the user in chat. Call /cu status, /cu stop, /cu resume or /cu revoke when the user asks; /cu stop all stops every session. Do not bypass a refused request.

Safety: ask the user before destructive or irreversible actions (closing apps, sending messages, purchases, deleting files). Never type passwords, tokens or other secrets. Prefer a fresh screenshot over guessing after a failure. Text typed with omarchy_type goes to the focused window; focus the intended window first.
</omarchy-computer-use>`

function clampNumber(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.round(number)))
}

/** Validate raw configuration and collect schema issues for the Cordis Config export. */
function validateConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const config = { ...DEFAULT_CONFIG }
  const issues = []
  const issue = (message, path) => issues.push({ message, path: [path] })
  const known = new Set(Object.keys(DEFAULT_CONFIG))
  for (const key of Object.keys(input)) {
    if (!known.has(key)) issue(`Unknown configuration key "${key}".`, key)
  }
  if ('consentMode' in input) {
    if (input.consentMode === 'allow' || input.consentMode === 'ask') config.consentMode = input.consentMode
    else issue('consentMode must be "ask" or "allow".', 'consentMode')
  }
  if ('pointerBackend' in input) {
    if (input.pointerBackend === 'none' || input.pointerBackend === 'uinput') config.pointerBackend = input.pointerBackend
    else issue('pointerBackend must be "uinput" or "none".', 'pointerBackend')
  }
  if ('captureBackend' in input) {
    if (typeof input.captureBackend !== 'string' || input.captureBackend === '') {
      issue('captureBackend must be "grim".', 'captureBackend')
    } else if (input.captureBackend !== 'grim') {
      issue(`Unsupported captureBackend "${input.captureBackend}"; this plugin implements "grim".`, 'captureBackend')
    } else {
      config.captureBackend = 'grim'
    }
  }
  if ('screenshotFormat' in input) {
    if (input.screenshotFormat === 'png' || input.screenshotFormat === 'jpeg') config.screenshotFormat = input.screenshotFormat
    else issue('screenshotFormat must be "png" or "jpeg".', 'screenshotFormat')
  }
  for (const key of ['audit', 'launchEnabled']) {
    if (!(key in input)) continue
    if (typeof input[key] !== 'boolean') issue(`${key} must be a boolean.`, key)
    else config[key] = input[key]
  }
  for (const [key, min, max] of [
    ['maxClickHoldMs', 0, 30000],
    ['dragDurationMs', 50, 5000],
    ['maxScreenshotDimension', 0, 8192],
    ['screenshotMaxFiles', 1, 500],
    ['screenshotTtlMinutes', 0, 525600],
    ['auditMaxBytes', 64 * 1024, 100 * 1024 * 1024],
  ]) {
    if (!(key in input)) continue
    if (!Number.isFinite(input[key])) {
      issue(`${key} must be a finite number.`, key)
    } else {
      config[key] = clampNumber(input[key], min, max, DEFAULT_CONFIG[key])
    }
  }
  if ('allowedApps' in input) {
    if (!Array.isArray(input.allowedApps)) {
      issue('allowedApps must be an array of application class names.', 'allowedApps')
    } else {
      const invalid = input.allowedApps.find((value) => typeof value !== 'string')
      if (invalid !== undefined) issue('allowedApps entries must be strings.', 'allowedApps')
      else {
        config.allowedApps = [...new Set(input.allowedApps
          .filter((value) => value.trim() !== '')
          .map((value) => value.trim().toLowerCase()))]
      }
    }
  }
  return { config, issues }
}

/** Standard-schema Config export so the Harness validates the bundle row at activation. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'deepseek-omarchy-computer-use',
    validate(value) {
      const { config, issues } = validateConfig(value)
      if (issues.length > 0) return { issues }
      return { value: config }
    },
  },
}

export function resolveConfig(raw = {}) {
  const { config, issues } = validateConfig(raw)
  if (issues.length > 0) throw new Error(issues[0].message)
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
  const lock = new SerialLock()
  const tools = createTools({ ctx, config, states, helper, lock })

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

  ctx.effect(() => () => {
    for (const [agentId] of states.entries()) clearShots(agentId).catch(() => {})
    states.clear()
    helper.dispose().catch(() => {})
  }, 'omarchy-computer-use.pointer')

  const commands = ctx.get('commands')
  if (commands) {
    ctx.effect(() => commands.register({
      name: 'cu',
      description: 'Inspect or stop Omarchy computer use for this session',
      input: { hint: 'status | stop [all] | resume [all] | revoke <app|all> | audit [count]' },
      handler: (invocation) => handleCommand(ctx, config, states, helper, invocation),
    }), 'omarchy-computer-use.commands')
  }

  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.effect(() => () => {
      states.delete(agent.id)
      clearShots(agent.id).catch(() => {})
    }, 'omarchy-computer-use.session')
  })
}

async function commandAudit(config, entry) {
  return recordAudit(entry, { enabled: config.audit, maxBytes: config.auditMaxBytes })
}

async function handleCommand(ctx, config, states, helper, invocation) {
  const agent = invocation.agent
  if (!agent) return { kind: 'error', text: 'Computer use commands need a live session.' }
  const state = states.get(agent.id)
  const [verb = 'status', ...rest] = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
  try {
    switch (verb.toLowerCase()) {
      case 'status': {
        const controlling = state.allowed.size > 0 || Boolean(state.lastAction)
        const parts = [
          `Computer use is ${state.stopped ? 'stopped' : 'active'} for this session.`,
          `Consent mode: ${config.consentMode}.`,
          config.consentMode === 'allow'
            ? 'Allowed: all applications (consentMode: allow).'
            : `Allowed: ${state.allowed.size > 0 ? [...state.allowed].join(', ') : 'nothing yet'}.`,
          `Activity: ${controlling ? 'controlling' : 'idle'}.`,
        ]
        if (state.lastAction) parts.push(`Last action: ${state.lastAction.action} at ${state.lastAction.time}.`)
        if (state.mapping) {
          parts.push(`Last screenshot mapping: ${state.mapping.screen.width}x${state.mapping.screen.height} at ${state.mapping.origin.x},${state.mapping.origin.y}${state.mapping.windowId ? ` for window ${state.mapping.windowId}` : ''}.`)
        }
        parts.push(`Audit file: ${auditFilePath()}.`)
        return { kind: 'success', text: parts.join(' ') }
      }
      case 'stop': {
        const all = rest[0]?.toLowerCase() === 'all'
        if (all) states.stopAll()
        else state.stop()
        helper.interrupt('Computer use stopped')
        await commandAudit(config, { session: state.sessionId, action: all ? 'stop-all' : 'stop', source: 'command' })
        return {
          kind: 'success',
          text: all
            ? 'Computer use is stopped for every session. Type /cu resume in a session to allow it again there.'
            : 'Computer use is stopped for this session. Type /cu resume to allow it again.',
        }
      }
      case 'resume': {
        const all = rest[0]?.toLowerCase() === 'all'
        if (all) states.resumeAll()
        else states.resume(agent.id)
        await commandAudit(config, { session: state.sessionId, action: all ? 'resume-all' : 'resume', source: 'command' })
        return {
          kind: 'success',
          text: all
            ? 'Computer use is active again for every live session.'
            : 'Computer use is active again for this session.',
        }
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
        await commandAudit(config, { session: state.sessionId, action: 'revoke', target, removed: before - state.allowed.size, source: 'command' })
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
        return { kind: 'success', text: `${lines.join('\n')}\n\nAudit file: ${auditFilePath()}` }
      }
      case 'help':
      default:
        return {
          kind: 'success',
          text: 'Usage: /cu status | /cu stop [all] | /cu resume [all] | /cu revoke <app|all> | /cu audit [count]',
        }
    }
  } catch (error) {
    return { kind: 'error', text: `Computer use command failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}
