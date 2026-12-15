/** Tool definitions for Omarchy computer use. @module tools */
import { captureScreen } from './capture.js'
import { prepareImage } from './image.js'
import { buildMapping, resolvePoint } from './coordinates.js'
import { authorize, appKey, SCREEN_KEY, CLIPBOARD_KEY, LAUNCH_KEY } from './consent.js'
import { auditFilePath, readAudit, recordAudit } from './audit.js'
import {
  activeWindow, closeWindow, containsPoint, cursorPosition, describeWindow, ensureHyprlandSession,
  focusWindow, launchCommand, listClients, listMonitors, matchWindow, waitForWindow,
} from './hyprland.js'
import { commandExists, messageOf, isAbortError } from './exec.js'
import { pointerAvailability } from './uinput.js'
import { keyboardAvailability, pressKeys, typeText } from './keyboard.js'
import { readClipboard, writeClipboard } from './clipboard.js'
import { ocrAvailable, ocrImage } from './ocr.js'

const WINDOW_SELECTOR = {
  windowId: { type: 'string', description: 'Hyprland window address, as returned by omarchy_windows.' },
  class: { type: 'string', description: 'Case-insensitive substring of the window class.' },
  title: { type: 'string', description: 'Case-insensitive substring of the window title.' },
  pid: { type: 'integer', description: 'Process id that owns the window.' },
}

const POINT_PROPERTIES = {
  x: { type: 'number', description: 'X coordinate in the selected space.' },
  y: { type: 'number', description: 'Y coordinate in the selected space.' },
  space: {
    type: 'string',
    enum: ['screen', 'window', 'image', 'relative'],
    description: 'screen = global logical pixels; window = pixels from the window origin; image = pixels in the last screenshot; relative = 0-999 thousandths of the window size. Defaults to screen.',
  },
  windowId: { type: 'string', description: 'Window for window/image/relative coordinates.' },
}

const MODIFIER_NAMES = ['ctrl', 'shift', 'alt', 'super']
const MODIFIER_PROPERTY = {
  modifiers: {
    type: 'array',
    items: { type: 'string', enum: MODIFIER_NAMES },
    description: 'Modifier keys held during the action (ctrl, shift, alt, super).',
  },
}

const SCREENSHOT_PROPERTIES = {
  target: {
    type: 'string',
    enum: ['active', 'window', 'monitor', 'screen', 'region'],
    description: 'active = focused window (default); screen = all monitors; region = explicit rectangle.',
  },
  windowId: { type: 'string', description: 'Window address for target "window".' },
  monitor: { type: 'string', description: 'Monitor name for target "monitor"; defaults to the focused monitor.' },
  region: {
    type: 'object',
    description: 'Logical screen rectangle for target "region".',
    properties: {
      x: { type: 'number' },
      y: { type: 'number' },
      width: { type: 'number' },
      height: { type: 'number' },
    },
    required: ['x', 'y', 'width', 'height'],
    additionalProperties: false,
  },
  format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format; defaults to the configured screenshotFormat (png).' },
  ocr: { type: 'boolean', description: 'Also run Tesseract OCR and return text with image-pixel line boxes. Requires tesseract.' },
  name: { type: 'string', description: 'Optional attachment name.' },
}

/**
 * Build every tool the plugin registers.
 * @param {object} deps
 * @param {object} deps.ctx Plugin context.
 * @param {object} deps.config Resolved configuration.
 * @param {import('./state.js').SessionStates} deps.states Session state.
 * @param {object} deps.helper Shared PointerHelper instance.
 * @param {import('./state.js').SerialLock} deps.lock Global desktop action lock.
 */
export function createTools({ ctx, config, states, helper, lock }) {
  const mode = config.consentMode
  const withDesktopLock = (task) => lock.run(task)

  function sessionFor(execution) {
    const id = execution.agent?.id
    if (!id) throw new Error('omarchy-computer-use tools require an agent-owned session')
    const state = states.get(id)
    for (const app of config.allowedApps) state.allowed.add(`app:${app.toLowerCase()}`)
    return state
  }

  async function desktop(signal) {
    ensureHyprlandSession()
    const [monitors, windows, active, cursor] = await Promise.all([
      listMonitors({ signal }),
      listClients({ signal }),
      activeWindow({ signal }),
      cursorPosition({ signal }),
    ])
    return { monitors, windows, active, cursor }
  }

  function selectWindow(windows, args, { required = true } = {}) {
    const selector = { windowId: args.windowId, class: args.class, title: args.title, pid: args.pid }
    const hasSelector = Object.values(selector).some((value) => value !== undefined)
    if (!hasSelector) {
      if (!required) return undefined
      throw new Error('Provide windowId, class, title or pid to select a window. Call omarchy_windows to list them.')
    }
    const { window } = matchWindow(windows, selector)
    if (!window) {
      const available = windows.slice(0, 12).map((entry) => `${entry.id} ${entry.class} — ${entry.title}`).join('\n')
      throw new Error(`No window matches that selector. Available windows:\n${available || '(none)'}`)
    }
    return window
  }

  function freshWindow(windows, id, what = 'Window') {
    const window = windows.find((entry) => entry.id === id)
    if (!window) throw new Error(`${what} ${id} no longer exists; it may have been closed while waiting for approval.`)
    return window
  }

  async function requirePointer() {
    if (config.pointerBackend === 'none') throw new Error('Pointer input is disabled (pointerBackend: "none").')
    const availability = await pointerAvailability()
    if (!availability.available) {
      const setup = availability.setup?.length ? ` Setup: ${availability.setup.join('; ')}` : ''
      throw new Error(`${availability.reason}${setup}`)
    }
  }

  function audit(entry) {
    if (!config.audit) return Promise.resolve()
    return recordAudit(entry, { maxBytes: config.auditMaxBytes })
  }

  function normalizeModifiers(value) {
    if (value === undefined) return []
    if (!Array.isArray(value)) throw new Error('modifiers must be an array')
    const result = []
    for (const entry of value) {
      const name = String(entry).toLowerCase()
      if (!MODIFIER_NAMES.includes(name)) {
        throw new Error(`Unknown modifier "${entry}". Use ${MODIFIER_NAMES.join(', ')}.`)
      }
      if (!result.includes(name)) result.push(name)
    }
    return result
  }

  function windowForInput(args, state, windows, active) {
    if (args.windowId) return selectWindow(windows, args)
    if (args.space === 'window' || args.space === 'relative') return active
    if (args.space === 'image' && state.mapping?.windowId) {
      return windows.find((window) => window.id === state.mapping.windowId) ?? active
    }
    return undefined
  }

  function screenPoint(state, args, window, monitors) {
    const point = resolvePoint(args.space ?? 'screen', args.x, args.y, { window, mapping: state.mapping })
    if (!containsPoint(monitors, point.x, point.y)) {
      const layout = monitors.map((monitor) => `${monitor.name}: ${monitor.x},${monitor.y} ${monitor.width}x${monitor.height}`).join('; ')
      throw new Error(`(${Math.round(point.x)}, ${Math.round(point.y)}) is outside the monitor layout (${layout}).`)
    }
    return point
  }

  async function consentForWindow(execution, state, window, toolName, action) {
    const reason = `Allow this session to ${action} ${window?.class ?? 'this application'}? `
      + 'The agent will be able to see its window and send input to it.'
    await authorize(ctx, {
      execution,
      state,
      toolName,
      keys: [appKey(window)],
      reason,
      mode,
      audit: config.audit,
    })
  }

  async function consentForScreen(execution, state, toolName) {
    await authorize(ctx, {
      execution,
      state,
      toolName,
      keys: [SCREEN_KEY],
      reason: 'Allow this session to see and control your Omarchy desktop? '
        + 'The agent can capture the screen and send pointer and keyboard input.',
      mode,
      audit: config.audit,
    })
  }

  async function ensureTargetFocused(window, signal) {
    const current = await activeWindow({ signal })
    if (!current || current.id !== window.id) await focusWindow(window, { signal })
    const verified = await activeWindow({ signal })
    if (!verified || verified.id !== window.id) {
      throw new Error(`Could not focus window ${window.id} (${window.class}); refusing to send input to another window.`)
    }
  }

  async function failureAudit(toolName, execution, error) {
    if (!config.audit) return
    if (toolName === 'omarchy_audit') return
    await recordAudit({
      session: execution.agent?.id,
      tool: toolName,
      action: 'error',
      error: truncate(messageOf(error), 300),
    }, { maxBytes: config.auditMaxBytes })
  }

  const tools = []

  tools.push({
    name: 'omarchy_status',
    description: 'Report Omarchy computer-use readiness: desktop session, monitors, active window, pointer position, input and capture backends, consent state and audit path. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(_args, execution) {
      const state = sessionFor(execution)
      let hyprland = false
      try {
        ensureHyprlandSession()
        hyprland = Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE)
      } catch {
        hyprland = false
      }
      const backends = {
        hyprland,
        grim: await commandExists('grim'),
        wtype: await keyboardAvailability(),
        wlClipboard: (await commandExists('wl-copy')) && (await commandExists('wl-paste')),
        python3: await commandExists(process.env.DSH_PYTHON || 'python3'),
        uinput: await pointerAvailability(),
        tesseract: await ocrAvailable(),
      }
      let desktopView = { available: false }
      if (backends.hyprland) {
        try {
          const { monitors, active, cursor, windows } = await desktop(execution.signal)
          desktopView = {
            available: true,
            monitors: monitors.map((monitor) => ({
              name: monitor.name, x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height, scale: monitor.scale,
            })),
            activeWindow: active ? describeWindow(active) : null,
            pointer: cursor,
            windowCount: windows.length,
          }
        } catch (error) {
          if (isAbortError(error)) throw error
          desktopView = { available: false, error: messageOf(error) }
        }
      }
      await audit({ session: state.sessionId, tool: 'omarchy_status', action: 'status' })
      return {
        session: {
          sessionId: state.sessionId,
          stopped: state.stopped,
          allowed: [...state.allowed],
          activity: state.allowed.size > 0 || state.lastAction ? 'controlling' : 'idle',
          lastAction: state.lastAction,
        },
        desktop: desktopView,
        backends,
        config: {
          consentMode: mode,
          pointerBackend: config.pointerBackend,
          captureBackend: config.captureBackend,
          allowedApps: config.allowedApps,
          audit: config.audit,
          screenshotFormat: config.screenshotFormat,
          maxScreenshotDimension: config.maxScreenshotDimension,
          screenshotTtlMinutes: config.screenshotTtlMinutes,
        },
        auditPath: auditFilePath(),
      }
    },
  })

  tools.push({
    name: 'omarchy_windows',
    description: 'List visible windows with their address, class, title, geometry, workspace and monitor, plus the active window, monitors and pointer position. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(_args, execution) {
      const state = sessionFor(execution)
      const { monitors, windows, active, cursor } = await desktop(execution.signal)
      await audit({ session: state.sessionId, tool: 'omarchy_windows', action: 'list', windows: windows.length })
      return {
        activeWindow: active ? describeWindow(active) : null,
        pointer: cursor,
        monitors: monitors.map((monitor) => ({
          name: monitor.name,
          x: monitor.x,
          y: monitor.y,
          width: monitor.width,
          height: monitor.height,
          scale: monitor.scale,
          focused: monitor.focused,
          workspace: monitor.workspace?.name,
        })),
        windows: windows.map(describeWindow),
      }
    },
  })

  tools.push({
    name: 'omarchy_screenshot',
    description: 'Capture the focused window, one window, a monitor, the whole screen or a region, and return the image with a mapping from image pixels to desktop coordinates. The image is attached to the conversation when the model accepts images. Large captures are downscaled; set ocr: true to also get Tesseract text with image-pixel line boxes.',
    parameters: {
      type: 'object',
      properties: SCREENSHOT_PROPERTIES,
      additionalProperties: false,
    },
    output: {
      schema: {},
      render(_args, value) {
        const { attachment, ...metadata } = value
        const text = JSON.stringify({ ...metadata, imageAttached: Boolean(attachment) }, null, 1)
        return attachment
          ? [{ type: 'text', text }, { type: 'image', attachment }]
          : [{ type: 'text', text }]
      },
    },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      const target = args.target ?? 'active'
      if (args.ocr === true && !(await ocrAvailable())) {
        throw new Error('OCR was requested, but tesseract is not installed or not on PATH.')
      }
      if (target === 'region') {
        const region = args.region
        if (!region || ![region.x, region.y, region.width, region.height].every(Number.isFinite)
          || region.width <= 0 || region.height <= 0) {
          throw new Error('target "region" requires a rectangle with finite x, y and positive width, height')
        }
      }
      const initial = await desktop(signal)
      let initialWindow
      let initialMonitorName
      if (target === 'active') {
        initialWindow = initial.active
        if (!initialWindow) throw new Error('No focused window to capture; use omarchy_windows to pick a window.')
        await consentForWindow(execution, state, initialWindow, 'omarchy_screenshot', 'capture')
      } else if (target === 'window') {
        initialWindow = selectWindow(initial.windows, args)
        await consentForWindow(execution, state, initialWindow, 'omarchy_screenshot', 'capture')
      } else if (target === 'monitor') {
        const monitor = args.monitor
          ? initial.monitors.find((entry) => entry.name === args.monitor)
          : initial.monitors.find((entry) => entry.focused)
        if (!monitor) throw new Error(`No monitor named ${args.monitor}. Available: ${initial.monitors.map((entry) => entry.name).join(', ')}`)
        initialMonitorName = monitor.name
        await consentForScreen(execution, state, 'omarchy_screenshot')
      } else if (target === 'region' || target === 'screen') {
        await consentForScreen(execution, state, 'omarchy_screenshot')
      } else {
        throw new Error(`Unknown screenshot target "${target}"`)
      }

      const result = await withDesktopLock(async () => {
        const { monitors, windows, active, cursor } = await desktop(signal)
        let window
        let geometry
        let captureTarget = target
        let monitorName
        if (target === 'active' || target === 'window') {
          window = freshWindow(windows, initialWindow.id, 'Window')
          geometry = { x: window.x, y: window.y, width: window.width, height: window.height }
          captureTarget = 'window'
        } else if (target === 'monitor') {
          const monitor = monitors.find((entry) => entry.name === initialMonitorName)
          if (!monitor) throw new Error(`Monitor ${initialMonitorName} is no longer available.`)
          geometry = { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height }
          monitorName = monitor.name
        } else if (target === 'region') {
          geometry = args.region
        } else {
          geometry = unionOf(monitors)
        }
        const format = args.format ?? config.screenshotFormat
        const capture = await captureScreen({
          target: captureTarget,
          monitorName,
          geometry,
          sessionId: state.sessionId,
          signal,
          maxDimension: config.maxScreenshotDimension,
          maxShots: config.screenshotMaxFiles,
          ttlMs: config.screenshotTtlMinutes * 60_000,
          format,
        })
        const name = args.name ?? `omarchy-${target}-${Date.now()}.${format === 'jpeg' ? 'jpg' : 'png'}`
        const prepared = await prepareImage(ctx, execution, capture.buffer, name, capture.mediaType)
        const imageSize = prepared.kind === 'image'
          ? { width: prepared.image.width, height: prepared.image.height }
          : { width: capture.pixelWidth, height: capture.pixelHeight }
        const mapping = buildMapping(
          { x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height },
          imageSize,
          window?.id,
          window ? undefined : monitors,
        )
        state.mapping = mapping
        state.screenshots += 1
        let ocr
        if (args.ocr === true) {
          const parsed = await ocrImage(capture.path, { signal })
          ocr = {
            ...parsed,
            mapping: {
              origin: mapping.origin,
              screenPerPixelX: mapping.screenPerPixelX,
              screenPerPixelY: mapping.screenPerPixelY,
            },
          }
        }
        state.note('screenshot')
        await audit({
          session: state.sessionId,
          tool: 'omarchy_screenshot',
          action: 'capture',
          target,
          window: window ? { id: window.id, class: window.class, title: window.title } : undefined,
          region: { x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height },
          image: imageSize,
          format,
          ocr: args.ocr === true,
        })
        return {
          path: capture.path,
          target: window ? 'window' : target,
          window: window ? describeWindow(window) : null,
          capture: { x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height },
          image: imageSize,
          mapping: {
            origin: mapping.origin,
            screenPerPixelX: mapping.screenPerPixelX,
            screenPerPixelY: mapping.screenPerPixelY,
          },
          pointer: cursor,
          activeWindow: active ? describeWindow(active) : null,
          ocr,
          attachment: prepared.kind === 'image' ? prepared.ref : undefined,
          imageNote: prepared.kind === 'path'
            ? `The image is not attached to this conversation: ${prepared.reason}. It remains at ${capture.path}.`
            : undefined,
        }
      })
      return result
    },
  })

  tools.push({
    name: 'omarchy_focus_window',
    description: 'Focus a window by address, class, title or pid and return its geometry. Focusing may switch workspace.',
    parameters: { type: 'object', properties: { ...WINDOW_SELECTOR }, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const initial = await desktop(execution.signal)
      const target = selectWindow(initial.windows, args)
      await consentForWindow(execution, state, target, 'omarchy_focus_window', 'focus')
      const result = await withDesktopLock(async () => {
        const { windows } = await desktop(execution.signal)
        const window = freshWindow(windows, target.id, 'Window')
        await focusWindow(window, { signal: execution.signal })
        const active = await activeWindow({ signal: execution.signal })
        if (!active || active.id !== window.id) {
          throw new Error(`Focus did not move to window ${window.id} (${window.class}).`)
        }
        return { focused: describeWindow(window), activeWindow: describeWindow(active) }
      })
      state.note('focus')
      await audit({ session: state.sessionId, tool: 'omarchy_focus_window', action: 'focus', window: { id: target.id, class: target.class, title: target.title } })
      return result
    },
  })

  tools.push({
    name: 'omarchy_close_window',
    description: 'Focus and close one window. Prefer asking the user before closing an application.',
    parameters: { type: 'object', properties: { ...WINDOW_SELECTOR }, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const initial = await desktop(execution.signal)
      const target = selectWindow(initial.windows, args)
      await consentForWindow(execution, state, target, 'omarchy_close_window', 'close')
      const closed = await withDesktopLock(async () => {
        const { windows } = await desktop(execution.signal)
        const window = freshWindow(windows, target.id, 'Window')
        await closeWindow(window, { signal: execution.signal })
        return window
      })
      state.note('close')
      await audit({ session: state.sessionId, tool: 'omarchy_close_window', action: 'close', window: { id: closed.id, class: closed.class, title: closed.title } })
      return { closed: describeWindow(closed) }
    },
  })

  tools.push({
    name: 'omarchy_launch',
    description: 'Start a desktop command through Hyprland and optionally wait for a new matching window. Returns the launched command and the matching window when requested.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to start, for example "foot" or "chromium --app=http://localhost:5173".' },
        waitForWindow: {
          type: 'object',
          description: 'Wait until a new window matching these fields appears.',
          properties: {
            class: { type: 'string' },
            title: { type: 'string' },
            pid: { type: 'integer' },
            timeoutMs: { type: 'integer', minimum: 500, maximum: 120000, description: 'Default 15000.' },
          },
          additionalProperties: false,
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      if (!config.launchEnabled) throw new Error('Launching applications is disabled (launchEnabled: false).')
      const command = String(args.command ?? '').trim()
      if (!command) throw new Error('command must be a non-empty string')
      const waitSelector = args.waitForWindow
      if (waitSelector && !waitSelector.class && !waitSelector.title && waitSelector.pid === undefined) {
        throw new Error('waitForWindow requires class, title or pid so it can identify the new window.')
      }
      await authorize(ctx, {
        execution,
        state,
        toolName: 'omarchy_launch',
        keys: [LAUNCH_KEY],
        reason: `Allow this session to start applications on your desktop (${truncate(command, 80)})?`,
        mode,
        audit: config.audit,
      })
      const existingIds = waitSelector
        ? new Set((await listClients({ signal })).map((window) => window.id))
        : undefined
      await withDesktopLock(() => launchCommand(command, { signal }))
      let window
      let waitNote
      let waitedMs
      if (waitSelector) {
        const started = Date.now()
        const timeoutMs = clampInt(waitSelector.timeoutMs ?? 15000, 500, 120000)
        window = await waitForWindow({
          class: waitSelector.class,
          title: waitSelector.title,
          pid: waitSelector.pid,
        }, { timeoutMs, signal, excludeIds: existingIds })
        waitedMs = Date.now() - started
        if (!window) {
          waitNote = `No new matching window appeared within ${timeoutMs} ms (pre-existing matching windows were ignored).`
        }
      }
      state.note('launch')
      await audit({ session: state.sessionId, tool: 'omarchy_launch', action: 'launch', command: truncate(command, 200), window: window ? { id: window.id, class: window.class } : undefined })
      return {
        command,
        window: window ? describeWindow(window) : null,
        waitedMs,
        note: waitNote,
      }
    },
  })

  tools.push({
    name: 'omarchy_wait_for_window',
    description: 'Wait until a window matching windowId, class, title or pid appears, then return it with the actual wait time. Read-only; useful after starting an application.',
    parameters: {
      type: 'object',
      properties: {
        ...WINDOW_SELECTOR,
        timeoutMs: { type: 'integer', minimum: 100, maximum: 120000, description: 'Default 15000.' },
      },
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      if (!args.windowId && !args.class && !args.title && args.pid === undefined) {
        throw new Error('Provide windowId, class, title or pid so the wait can identify the window.')
      }
      const timeoutMs = clampInt(args.timeoutMs ?? 15000, 100, 120000)
      const started = Date.now()
      const window = await waitForWindow({
        windowId: args.windowId,
        class: args.class,
        title: args.title,
        pid: args.pid,
      }, { timeoutMs, signal: execution.signal })
      const waitedMs = Date.now() - started
      await audit({
        session: state.sessionId,
        tool: 'omarchy_wait_for_window',
        action: 'wait',
        found: Boolean(window),
        waitedMs,
      })
      return window ? { window: describeWindow(window), waitedMs, found: true } : { found: false, waitedMs }
    },
  })

  tools.push({
    name: 'omarchy_move',
    description: 'Move the pointer to a point. The pointer is positioned through the virtual pointer device and the new position is returned.',
    parameters: {
      type: 'object',
      properties: { ...POINT_PROPERTIES },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      await requirePointer()
      const initial = await desktop(signal)
      const target = windowForInput(args, state, initial.windows, initial.active)
      if (args.windowId || target) await consentForWindow(execution, state, target, 'omarchy_move', 'control')
      else await consentForScreen(execution, state, 'omarchy_move')
      const outcome = await withDesktopLock(async () => {
        const { monitors, windows } = await desktop(signal)
        const window = target ? freshWindow(windows, target.id, 'Window') : undefined
        const point = screenPoint(state, args, window, monitors)
        const result = await helper.request('moveTo', { x: Math.round(point.x), y: Math.round(point.y) }, { signal })
        return { point, result }
      })
      state.note('move')
      await audit({ session: state.sessionId, tool: 'omarchy_move', action: 'move', point: { x: Math.round(outcome.point.x), y: Math.round(outcome.point.y) }, ok: outcome.result.ok === true })
      return {
        requested: { x: Math.round(outcome.point.x), y: Math.round(outcome.point.y) },
        pointer: { x: outcome.result.x, y: outcome.result.y },
        reached: outcome.result.ok === true,
        method: outcome.result.method,
      }
    },
  })

  tools.push({
    name: 'omarchy_click',
    description: 'Move the pointer to a point and click, optionally holding the button or modifier keys. Use image coordinates after omarchy_screenshot to click a visible control, then take another screenshot to verify the result.',
    parameters: {
      type: 'object',
      properties: {
        ...POINT_PROPERTIES,
        ...MODIFIER_PROPERTY,
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default left.' },
        count: { type: 'integer', minimum: 1, maximum: 3, description: 'Number of clicks; 2 is a double click. Default 1.' },
        holdMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'Milliseconds between press and release. Default 0.' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      await requirePointer()
      const modifiers = normalizeModifiers(args.modifiers)
      const button = args.button ?? 'left'
      if (!['left', 'right', 'middle'].includes(button)) throw new Error('button must be left, right or middle')
      const count = clampInt(args.count ?? 1, 1, 3)
      const holdMs = clampInt(args.holdMs ?? 0, 0, config.maxClickHoldMs)
      const initial = await desktop(signal)
      const target = windowForInput(args, state, initial.windows, initial.active)
      if (args.windowId || target) await consentForWindow(execution, state, target, 'omarchy_click', 'control')
      else await consentForScreen(execution, state, 'omarchy_click')
      const outcome = await withDesktopLock(async () => {
        const { monitors, windows } = await desktop(signal)
        const window = target ? freshWindow(windows, target.id, 'Window') : undefined
        const point = screenPoint(state, args, window, monitors)
        const result = await helper.request('click', {
          x: Math.round(point.x),
          y: Math.round(point.y),
          button,
          count,
          holdMs,
          modifiers,
        }, { signal })
        return { point, result }
      })
      const after = await activeWindow({ signal }).catch(() => undefined)
      state.note('click')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_click',
        action: 'click',
        point: { x: Math.round(outcome.point.x), y: Math.round(outcome.point.y) },
        button,
        modifiers,
        count,
        ok: outcome.result.ok === true,
        activeAfter: after ? { id: after.id, class: after.class } : null,
      })
      return {
        clicked: {
          x: Math.round(outcome.point.x),
          y: Math.round(outcome.point.y),
          button,
          count,
          holdMs,
          modifiers,
        },
        pointer: outcome.result.pointer ?? { x: outcome.result.x, y: outcome.result.y },
        activeWindow: after ? describeWindow(after) : null,
        reached: outcome.result.ok === true,
      }
    },
  })

  tools.push({
    name: 'omarchy_scroll',
    description: 'Move the pointer to a point and scroll by a number of wheel steps, optionally holding modifier keys.',
    parameters: {
      type: 'object',
      properties: {
        ...POINT_PROPERTIES,
        ...MODIFIER_PROPERTY,
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
        amount: { type: 'integer', minimum: 1, maximum: 50, description: 'Wheel steps. Default 3.' },
      },
      required: ['x', 'y', 'direction'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      await requirePointer()
      const direction = args.direction
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('direction must be up, down, left or right')
      const modifiers = normalizeModifiers(args.modifiers)
      const amount = clampInt(args.amount ?? 3, 1, 50)
      const initial = await desktop(signal)
      const target = windowForInput(args, state, initial.windows, initial.active)
      if (args.windowId || target) await consentForWindow(execution, state, target, 'omarchy_scroll', 'control')
      else await consentForScreen(execution, state, 'omarchy_scroll')
      const outcome = await withDesktopLock(async () => {
        const { monitors, windows } = await desktop(signal)
        const window = target ? freshWindow(windows, target.id, 'Window') : undefined
        const point = screenPoint(state, args, window, monitors)
        const horizontal = direction === 'left' || direction === 'right'
        const clicks = (direction === 'down' || direction === 'left' ? -1 : 1) * amount
        const result = await helper.request('scroll', {
          x: Math.round(point.x),
          y: Math.round(point.y),
          clicks,
          horizontal,
          modifiers,
        }, { signal })
        return { point, result }
      })
      state.note('scroll')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_scroll',
        action: 'scroll',
        point: { x: Math.round(outcome.point.x), y: Math.round(outcome.point.y) },
        direction,
        amount,
        modifiers,
        ok: outcome.result.ok === true,
      })
      return {
        scrolled: { direction, amount, modifiers },
        pointer: outcome.result.pointer ?? { x: outcome.result.x, y: outcome.result.y },
        reached: outcome.result.ok === true,
      }
    },
  })

  tools.push({
    name: 'omarchy_drag',
    description: 'Drag with the pointer from one point to another, holding the button (and optional modifiers) for the duration. Useful for selecting text, moving window content or shift-dragging.',
    parameters: {
      type: 'object',
      properties: {
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        space: {
          type: 'string',
          enum: ['screen', 'window', 'image', 'relative'],
          description: 'Coordinate space for all four values. Defaults to screen.',
        },
        windowId: { type: 'string', description: 'Window for window/image/relative coordinates.' },
        ...MODIFIER_PROPERTY,
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default left.' },
        durationMs: { type: 'integer', minimum: 50, maximum: 5000, description: 'Default 400.' },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      await requirePointer()
      const modifiers = normalizeModifiers(args.modifiers)
      const button = args.button ?? 'left'
      if (!['left', 'right', 'middle'].includes(button)) throw new Error('button must be left, right or middle')
      const durationMs = clampInt(args.durationMs ?? config.dragDurationMs, 50, 5000)
      const initial = await desktop(signal)
      const target = windowForInput(args, state, initial.windows, initial.active)
      if (args.windowId || target) await consentForWindow(execution, state, target, 'omarchy_drag', 'control')
      else await consentForScreen(execution, state, 'omarchy_drag')
      const outcome = await withDesktopLock(async () => {
        const { monitors, windows } = await desktop(signal)
        const window = target ? freshWindow(windows, target.id, 'Window') : undefined
        const space = args.space ?? 'screen'
        const from = screenPoint(state, { ...args, space, x: args.fromX, y: args.fromY }, window, monitors)
        const to = screenPoint(state, { ...args, space, x: args.toX, y: args.toY }, window, monitors)
        const result = await helper.request('drag', {
          fromX: Math.round(from.x),
          fromY: Math.round(from.y),
          toX: Math.round(to.x),
          toY: Math.round(to.y),
          button,
          durationMs,
          modifiers,
        }, { signal })
        return { from, to, result }
      })
      state.note('drag')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_drag',
        action: 'drag',
        from: { x: Math.round(outcome.from.x), y: Math.round(outcome.from.y) },
        to: { x: Math.round(outcome.to.x), y: Math.round(outcome.to.y) },
        button,
        modifiers,
        ok: outcome.result.ok === true,
      })
      return {
        dragged: {
          from: { x: Math.round(outcome.from.x), y: Math.round(outcome.from.y) },
          to: { x: Math.round(outcome.to.x), y: Math.round(outcome.to.y) },
          button,
          modifiers,
        },
        pointer: outcome.result.pointer,
        reached: outcome.result.ok === true,
      }
    },
  })

  tools.push({
    name: 'omarchy_type',
    description: 'Type literal text into the focused window, optionally focusing a window first. Newlines become Return presses. If wtype fails before typing anything, falls back to clipboard paste when the pointer backend is available.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type.' },
        ...WINDOW_SELECTOR,
        enter: { type: 'boolean', description: 'Press Return after typing. Default false.' },
        delayMs: { type: 'integer', minimum: 0, maximum: 500, description: 'Delay between keystrokes. Default 0.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      const text = String(args.text ?? '')
      if (text.length === 0) throw new Error('text must not be empty')
      const initial = await desktop(signal)
      const hasSelector = Boolean(args.windowId || args.class || args.title || args.pid !== undefined)
      const target = hasSelector ? selectWindow(initial.windows, args) : initial.active
      if (!target) throw new Error('No focused window to type into; focus one first with omarchy_focus_window.')
      await consentForWindow(execution, state, target, 'omarchy_type', 'control')
      const delayMs = clampInt(args.delayMs ?? 0, 0, 500)
      const outcome = await withDesktopLock(async () => {
        const { windows } = await desktop(signal)
        const window = freshWindow(windows, target.id, 'Window')
        await ensureTargetFocused(window, signal)
        let typed
        let viaClipboard = false
        try {
          typed = await typeText(text, {
            delayMs,
            signal,
            beforeInput: async () => { await ensureTargetFocused(window, signal) },
          })
        } catch (error) {
          if (isAbortError(error)) throw error
          if (error && error.typedCharacters > 0) throw error
          if (config.pointerBackend === 'none') throw error
          const availability = await pointerAvailability()
          if (!availability.available) throw error
          const fallbackReason = messageOf(error)
          let previous
          try {
            previous = await readClipboard({ signal })
          } catch {
            previous = undefined
          }
          await writeClipboard(text, { signal })
          try {
            await ensureTargetFocused(window, signal)
            await helper.request('tap', { key: 'v', modifiers: ['ctrl'] }, { signal })
            await sleep(250, signal)
          } finally {
            if (previous !== undefined) {
              await writeClipboard(previous.text, { signal }).catch(() => {})
            }
          }
          typed = {
            characters: text.length,
            lines: text.split('\n').length,
            method: 'clipboard',
            fallbackReason,
          }
          viaClipboard = true
        }
        if (args.enter === true) {
          await ensureTargetFocused(window, signal)
          if (viaClipboard) await helper.request('tap', { key: 'Return' }, { signal })
          else await pressKeys('Return', { signal })
        }
        return { typed, window: describeWindow(window) }
      })
      state.note('type')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_type',
        action: 'type',
        window: { id: outcome.window.id, class: outcome.window.class },
        characters: outcome.typed.characters,
        method: outcome.typed.method,
        enter: args.enter === true,
      })
      return {
        typed: outcome.typed.characters,
        method: outcome.typed.method,
        fallbackReason: outcome.typed.fallbackReason,
        window: outcome.window,
        enterPressed: args.enter === true,
      }
    },
  })

  tools.push({
    name: 'omarchy_keys',
    description: 'Press a key chord in the focused window, for example "CTRL+SHIFT+T" or "ALT+Tab". Modifiers: ctrl, shift, alt, super, altgr.',
    parameters: {
      type: 'object',
      properties: {
        chord: { type: 'string', description: 'Key chord such as "CTRL+T", "ALT+F4" or "Return".' },
        ...WINDOW_SELECTOR,
      },
      required: ['chord'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      const initial = await desktop(signal)
      const hasSelector = Boolean(args.windowId || args.class || args.title || args.pid !== undefined)
      const target = hasSelector ? selectWindow(initial.windows, args) : initial.active
      if (!target) throw new Error('No focused window; focus one first with omarchy_focus_window.')
      await consentForWindow(execution, state, target, 'omarchy_keys', 'control')
      const outcome = await withDesktopLock(async () => {
        const { windows } = await desktop(signal)
        const window = freshWindow(windows, target.id, 'Window')
        await ensureTargetFocused(window, signal)
        const result = await pressKeys(String(args.chord), { signal })
        return { result, window: describeWindow(window) }
      })
      state.note('keys')
      await audit({ session: state.sessionId, tool: 'omarchy_keys', action: 'keys', window: { id: outcome.window.id, class: outcome.window.class }, keys: outcome.result.keys })
      return { pressed: outcome.result.keys, window: outcome.window }
    },
  })

  tools.push({
    name: 'omarchy_clipboard',
    description: 'Read the Wayland clipboard as text or replace it with text.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write'], description: 'Read or write the clipboard.' },
        text: { type: 'string', description: 'Text to copy when action is write.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const signal = execution.signal
      await authorize(ctx, {
        execution,
        state,
        toolName: 'omarchy_clipboard',
        keys: [CLIPBOARD_KEY],
        reason: 'Allow this session to read and write your clipboard?',
        mode,
        audit: config.audit,
      })
      if (args.action === 'read') {
        const result = await withDesktopLock(() => readClipboard({ signal }))
        state.note('clipboard-read')
        await audit({ session: state.sessionId, tool: 'omarchy_clipboard', action: 'read', characters: result.text.length, truncated: result.truncated === true })
        return result
      }
      if (args.action === 'write') {
        if (typeof args.text !== 'string') throw new Error('text is required when action is write')
        const result = await withDesktopLock(() => writeClipboard(args.text, { signal }))
        state.note('clipboard-write')
        await audit({ session: state.sessionId, tool: 'omarchy_clipboard', action: 'write', bytes: result.bytes })
        return { writtenBytes: result.bytes }
      }
      throw new Error('action must be read or write')
    },
  })

  tools.push({
    name: 'omarchy_audit',
    description: 'Read the most recent computer-use audit records for this host: consent decisions and desktop actions with timestamps.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Number of records, newest last. Default 20.' },
      },
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      sessionFor(execution)
      const limit = clampInt(args.limit ?? 20, 1, 200)
      return { records: await readAudit(limit) }
    },
  })

  // Tool values cross the session log and wire, so drop undefined members that a
  // JSON round-trip would lose: the Harness rejects non-lossless values.
  return tools.map((tool) => ({
    ...tool,
    async execute(args, execution) {
      const state = execution.agent?.id ? states.get(execution.agent.id) : undefined
      if (state?.stopped) {
        const error = new Error('Computer use is stopped for this session. The user can run /cu resume to allow it again.')
        await failureAudit(tool.name, execution, error)
        throw error
      }
      let effectiveExecution = execution
      if (state) {
        const signals = [execution.signal, state.abort?.signal].filter(Boolean)
        const signal = signals.length <= 1 ? signals[0] : AbortSignal.any(signals)
        if (signal && signal !== execution.signal) effectiveExecution = { ...execution, signal }
        else if (signal) effectiveExecution = { ...execution, signal }
      }
      try {
        const value = await tool.execute(args, effectiveExecution)
        return jsonSafe(value)
      } catch (error) {
        await failureAudit(tool.name, execution, error)
        throw error
      }
    },
  }))
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function jsonSafe(value) {
  if (value === undefined) return null
  return JSON.parse(JSON.stringify(value))
}

function clampInt(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.max(min, Math.min(max, Math.round(number)))
}

function truncate(value, length) {
  const text = String(value)
  return text.length > length ? `${text.slice(0, length)}…` : text
}

function unionOf(monitors) {
  if (monitors.length === 0) throw new Error('No monitors reported by Hyprland')
  const left = Math.min(...monitors.map((monitor) => monitor.x))
  const top = Math.min(...monitors.map((monitor) => monitor.y))
  const right = Math.max(...monitors.map((monitor) => monitor.x + monitor.width))
  const bottom = Math.max(...monitors.map((monitor) => monitor.y + monitor.height))
  return { x: left, y: top, width: right - left, height: bottom - top }
}
