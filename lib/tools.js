/** Tool definitions for Omarchy computer use. @module tools */
import { captureScreen } from './capture.js'
import { prepareImage } from './image.js'
import { buildMapping, resolvePoint } from './coordinates.js'
import { authorize, appKey, SCREEN_KEY, CLIPBOARD_KEY, LAUNCH_KEY } from './consent.js'
import { readAudit, recordAudit } from './audit.js'
import {
  activeWindow, closeWindow, containsPoint, cursorPosition, describeWindow, ensureHyprlandSession,
  focusWindow, launchCommand, listClients, listMonitors, matchWindow, waitForWindow,
} from './hyprland.js'
import { commandExists, messageOf } from './exec.js'
import { pointerAvailability } from './uinput.js'
import { keyboardAvailability, pressKeys, typeText } from './keyboard.js'
import { readClipboard, writeClipboard } from './clipboard.js'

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
  name: { type: 'string', description: 'Optional attachment name.' },
}

/**
 * Build every tool the plugin registers.
 * @param {object} deps
 * @param {object} deps.ctx Plugin context.
 * @param {ReturnType<typeof import('./config.js')>} deps.config Resolved configuration.
 * @param {import('./state.js').SessionStates} deps.states Session state.
 * @param {object} deps.helper Shared PointerHelper instance.
 */
export function createTools({ ctx, config, states, helper }) {
  const mode = config.consentMode

  function sessionFor(execution) {
    const id = execution.agent?.id
    if (!id) throw new Error('omarchy-computer-use tools require an agent-owned session')
    const state = states.get(id)
    for (const app of config.allowedApps) state.allowed.add(`app:${app.toLowerCase()}`)
    return state
  }

  async function desktop() {
    ensureHyprlandSession()
    const [monitors, windows, active, cursor] = await Promise.all([
      listMonitors(),
      listClients(),
      activeWindow(),
      cursorPosition(),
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
    const { window, matches } = matchWindow(windows, selector)
    if (!window) {
      const available = windows.slice(0, 12).map((entry) => `${entry.id} ${entry.class} — ${entry.title}`).join('\n')
      throw new Error(`No window matches that selector. Available windows:\n${available || '(none)'}`)
    }
    return window
  }

  async function requirePointer() {
    if (config.pointerBackend === 'none') throw new Error('Pointer input is disabled (pointerBackend: "none").')
    const availability = await pointerAvailability()
    if (!availability.available) throw new Error(availability.reason)
  }

  function audit(entry) {
    if (!config.audit) return Promise.resolve()
    return recordAudit(entry)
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
    })
  }

  const tools = []

  tools.push({
    name: 'omarchy_status',
    description: 'Report Omarchy computer-use readiness: desktop session, monitors, active window, pointer position, input and capture backends, consent state and audit path. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(_args, execution) {
      const state = sessionFor(execution)
      const backends = {
        hyprland: Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE),
        grim: await commandExists('grim'),
        wtype: await keyboardAvailability(),
        wlClipboard: (await commandExists('wl-copy')) && (await commandExists('wl-paste')),
        python3: await commandExists(process.env.DSH_PYTHON || 'python3'),
        uinput: await pointerAvailability(),
      }
      let desktopView = { available: false }
      if (backends.hyprland) {
        try {
          const { monitors, active, cursor, windows } = await desktop()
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
          desktopView = { available: false, error: messageOf(error) }
        }
      }
      return {
        session: {
          sessionId: state.sessionId,
          stopped: state.stopped,
          allowed: [...state.allowed],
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
        },
      }
    },
  })

  tools.push({
    name: 'omarchy_windows',
    description: 'List visible windows with their address, class, title, geometry, workspace and monitor, plus the active window, monitors and pointer position. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(_args, execution) {
      sessionFor(execution)
      const { monitors, windows, active, cursor } = await desktop()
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
    description: 'Capture the focused window, one window, a monitor, the whole screen or a region, and return the image with a mapping from image pixels to desktop coordinates. The image is attached to the conversation when the model accepts images.',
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
      const target = args.target ?? 'active'
      const { monitors, windows, active, cursor } = await desktop()
      let captureRequest
      let window
      if (target === 'active') {
        window = active
        if (!window) throw new Error('No focused window to capture; use omarchy_windows to pick a window.')
        await consentForWindow(execution, state, window, 'omarchy_screenshot', 'capture')
        captureRequest = { target: 'window', geometry: window }
      } else if (target === 'window') {
        window = selectWindow(windows, args)
        await consentForWindow(execution, state, window, 'omarchy_screenshot', 'capture')
        captureRequest = { target: 'window', geometry: window }
      } else if (target === 'monitor') {
        await consentForScreen(execution, state, 'omarchy_screenshot')
        const monitor = args.monitor
          ? monitors.find((entry) => entry.name === args.monitor)
          : monitors.find((entry) => entry.focused)
        if (!monitor) throw new Error(`No monitor named ${args.monitor}. Available: ${monitors.map((entry) => entry.name).join(', ')}`)
        captureRequest = { target: 'monitor', monitorName: monitor.name, geometry: monitor }
      } else if (target === 'region') {
        await consentForScreen(execution, state, 'omarchy_screenshot')
        const region = args.region
        if (!region) throw new Error('target "region" requires a region rectangle')
        captureRequest = { target: 'region', geometry: region }
      } else if (target === 'screen') {
        await consentForScreen(execution, state, 'omarchy_screenshot')
        const union = unionOf(monitors)
        captureRequest = { target: 'screen', geometry: union }
      } else {
        throw new Error(`Unknown screenshot target "${target}"`)
      }
      const geometry = captureRequest.geometry
      const capture = await captureScreen({
        target: captureRequest.target,
        monitorName: captureRequest.monitorName,
        geometry,
        sessionId: state.sessionId,
      })
      const name = args.name ?? `omarchy-${target}-${Date.now()}.png`
      const prepared = await prepareImage(ctx, execution, capture.buffer, name)
      const imageSize = prepared.kind === 'image'
        ? { width: prepared.image.width, height: prepared.image.height }
        : { width: capture.pixelWidth, height: capture.pixelHeight }
      const mapping = buildMapping(
        { x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height },
        imageSize,
        window?.id,
      )
      state.mapping = mapping
      state.screenshots += 1
      state.note('screenshot')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_screenshot',
        action: 'capture',
        target,
        window: window ? { id: window.id, class: window.class, title: window.title } : undefined,
        region: { x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height },
        image: imageSize,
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
        attachment: prepared.kind === 'image' ? prepared.ref : undefined,
        imageNote: prepared.kind === 'path'
          ? `The image is not attached to this conversation: ${prepared.reason}. It remains at ${capture.path}.`
          : undefined,
      }
    },
  })

  tools.push({
    name: 'omarchy_focus_window',
    description: 'Focus a window by address, class, title or pid and return its geometry. Focusing may switch workspace.',
    parameters: { type: 'object', properties: { ...WINDOW_SELECTOR }, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const { windows } = await desktop()
      const window = selectWindow(windows, args)
      await consentForWindow(execution, state, window, 'omarchy_focus_window', 'focus')
      await focusWindow(window)
      state.note('focus')
      await audit({ session: state.sessionId, tool: 'omarchy_focus_window', action: 'focus', window: { id: window.id, class: window.class, title: window.title } })
      const active = await activeWindow()
      return { focused: describeWindow(window), activeWindow: active ? describeWindow(active) : null }
    },
  })

  tools.push({
    name: 'omarchy_close_window',
    description: 'Focus and close one window. Prefer asking the user before closing an application.',
    parameters: { type: 'object', properties: { ...WINDOW_SELECTOR }, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      const { windows } = await desktop()
      const window = selectWindow(windows, args)
      await consentForWindow(execution, state, window, 'omarchy_close_window', 'close')
      await closeWindow(window)
      state.note('close')
      await audit({ session: state.sessionId, tool: 'omarchy_close_window', action: 'close', window: { id: window.id, class: window.class, title: window.title } })
      return { closed: describeWindow(window) }
    },
  })

  tools.push({
    name: 'omarchy_launch',
    description: 'Start a desktop command through Hyprland and optionally wait for its window. Returns the launched command and the matching window when requested.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to start, for example "foot" or "chromium --app=http://localhost:5173".' },
        waitForWindow: {
          type: 'object',
          description: 'Wait until a window matching these fields appears.',
          properties: {
            class: { type: 'string' },
            title: { type: 'string' },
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
      if (!config.launchEnabled) throw new Error('Launching applications is disabled (launchEnabled: false).')
      const command = String(args.command ?? '').trim()
      if (!command) throw new Error('command must be a non-empty string')
      await authorize(ctx, {
        execution,
        state,
        toolName: 'omarchy_launch',
        keys: [LAUNCH_KEY],
        reason: `Allow this session to start applications on your desktop (${truncate(command, 80)})?`,
        mode,
      })
      await launchCommand(command)
      let window
      let waitNote
      if (args.waitForWindow) {
        const timeoutMs = clampInt(args.waitForWindow.timeoutMs ?? 15000, 500, 120000)
        window = await waitForWindow({
          class: args.waitForWindow.class,
          title: args.waitForWindow.title,
        }, { timeoutMs })
        if (!window) waitNote = `No matching window appeared within ${timeoutMs} ms.`
      }
      state.note('launch')
      await audit({ session: state.sessionId, tool: 'omarchy_launch', action: 'launch', command: truncate(command, 200), window: window ? { id: window.id, class: window.class } : undefined })
      return {
        command,
        window: window ? describeWindow(window) : null,
        note: waitNote,
      }
    },
  })

  tools.push({
    name: 'omarchy_wait_for_window',
    description: 'Wait until a window matching class or title appears, then return it. Read-only; useful after starting an application.',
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
      sessionFor(execution)
      if (!args.class && !args.title && !args.pid) {
        throw new Error('Provide class, title or pid so the wait can identify the window.')
      }
      const timeoutMs = clampInt(args.timeoutMs ?? 15000, 100, 120000)
      const window = await waitForWindow({ class: args.class, title: args.title, pid: args.pid }, { timeoutMs })
      return window ? { window: describeWindow(window), waitedMs: timeoutMs, found: true } : { found: false, waitedMs: timeoutMs }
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
      await requirePointer()
      const { monitors, windows, active } = await desktop()
      const window = windowForInput(args, state, windows, active)
      if (args.windowId || window) await consentForWindow(execution, state, window, 'omarchy_move', 'control')
      else await consentForScreen(execution, state, 'omarchy_move')
      const point = screenPoint(state, args, window, monitors)
      const result = await helper.request('moveTo', { x: Math.round(point.x), y: Math.round(point.y) })
      state.note('move')
      await audit({ session: state.sessionId, tool: 'omarchy_move', action: 'move', point: { x: Math.round(point.x), y: Math.round(point.y) }, ok: result.ok === true })
      return { requested: { x: Math.round(point.x), y: Math.round(point.y) }, pointer: { x: result.x, y: result.y }, reached: result.ok === true }
    },
  })

  tools.push({
    name: 'omarchy_click',
    description: 'Move the pointer to a point and click, optionally holding the button. Use image coordinates after omarchy_screenshot to click a visible control, then take another screenshot to verify the result.',
    parameters: {
      type: 'object',
      properties: {
        ...POINT_PROPERTIES,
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
      await requirePointer()
      const { monitors, windows, active } = await desktop()
      const window = windowForInput(args, state, windows, active)
      if (args.windowId || window) await consentForWindow(execution, state, window, 'omarchy_click', 'control')
      else await consentForScreen(execution, state, 'omarchy_click')
      const point = screenPoint(state, args, window, monitors)
      const count = clampInt(args.count ?? 1, 1, 3)
      const holdMs = clampInt(args.holdMs ?? 0, 0, config.maxClickHoldMs)
      const button = args.button ?? 'left'
      const result = await helper.request('click', {
        x: Math.round(point.x),
        y: Math.round(point.y),
        button,
        count,
        holdMs,
      })
      const after = await activeWindow()
      state.note('click')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_click',
        action: 'click',
        point: { x: Math.round(point.x), y: Math.round(point.y) },
        button,
        count,
        ok: result.ok === true,
        activeAfter: after ? { id: after.id, class: after.class } : null,
      })
      return {
        clicked: { x: Math.round(point.x), y: Math.round(point.y), button, count, holdMs },
        pointer: result.pointer ?? { x: result.x, y: result.y },
        activeWindow: after ? describeWindow(after) : null,
        reached: result.ok === true,
      }
    },
  })

  tools.push({
    name: 'omarchy_scroll',
    description: 'Move the pointer to a point and scroll by a number of wheel steps.',
    parameters: {
      type: 'object',
      properties: {
        ...POINT_PROPERTIES,
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
        amount: { type: 'integer', minimum: 1, maximum: 50, description: 'Wheel steps. Default 3.' },
      },
      required: ['x', 'y', 'direction'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      await requirePointer()
      const direction = args.direction
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('direction must be up, down, left or right')
      const { monitors, windows, active } = await desktop()
      const window = windowForInput(args, state, windows, active)
      if (args.windowId || window) await consentForWindow(execution, state, window, 'omarchy_scroll', 'control')
      else await consentForScreen(execution, state, 'omarchy_scroll')
      const point = screenPoint(state, args, window, monitors)
      const amount = clampInt(args.amount ?? 3, 1, 50)
      const horizontal = direction === 'left' || direction === 'right'
      const clicks = (direction === 'down' || direction === 'left' ? -1 : 1) * amount
      const result = await helper.request('scroll', {
        x: Math.round(point.x),
        y: Math.round(point.y),
        clicks,
        horizontal,
      })
      state.note('scroll')
      await audit({ session: state.sessionId, tool: 'omarchy_scroll', action: 'scroll', point: { x: Math.round(point.x), y: Math.round(point.y) }, direction, amount, ok: result.ok === true })
      return { scrolled: { direction, amount }, pointer: result.pointer ?? { x: result.x, y: result.y }, reached: result.ok === true }
    },
  })

  tools.push({
    name: 'omarchy_drag',
    description: 'Drag with the pointer from one point to another, holding the button for the duration. Useful for selecting text or moving window content.',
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
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default left.' },
        durationMs: { type: 'integer', minimum: 50, maximum: 5000, description: 'Default 400.' },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }] },
    async execute(args, execution) {
      const state = sessionFor(execution)
      await requirePointer()
      const { monitors, windows, active } = await desktop()
      const window = windowForInput(args, state, windows, active)
      if (args.windowId || window) await consentForWindow(execution, state, window, 'omarchy_drag', 'control')
      else await consentForScreen(execution, state, 'omarchy_drag')
      const space = args.space ?? 'screen'
      const from = screenPoint(state, { ...args, space, x: args.fromX, y: args.fromY }, window, monitors)
      const to = screenPoint(state, { ...args, space, x: args.toX, y: args.toY }, window, monitors)
      const durationMs = clampInt(args.durationMs ?? config.dragDurationMs, 50, 5000)
      const result = await helper.request('drag', {
        fromX: Math.round(from.x),
        fromY: Math.round(from.y),
        toX: Math.round(to.x),
        toY: Math.round(to.y),
        button: args.button ?? 'left',
        durationMs,
      })
      state.note('drag')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_drag',
        action: 'drag',
        from: { x: Math.round(from.x), y: Math.round(from.y) },
        to: { x: Math.round(to.x), y: Math.round(to.y) },
        ok: result.ok === true,
      })
      return {
        dragged: {
          from: { x: Math.round(from.x), y: Math.round(from.y) },
          to: { x: Math.round(to.x), y: Math.round(to.y) },
        },
        pointer: result.pointer,
        reached: result.ok === true,
      }
    },
  })

  tools.push({
    name: 'omarchy_type',
    description: 'Type literal text into the focused window, optionally focusing a window first. Newlines become Return presses.',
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
      const text = String(args.text ?? '')
      if (text.length === 0) throw new Error('text must not be empty')
      const { windows, active } = await desktop()
      const hasSelector = Boolean(args.windowId || args.class || args.title || args.pid)
      const window = hasSelector ? selectWindow(windows, args) : active
      if (!window) throw new Error('No focused window to type into; focus one first with omarchy_focus_window.')
      await consentForWindow(execution, state, window, 'omarchy_type', 'control')
      const activeNow = await activeWindow()
      if (!activeNow || activeNow.id !== window.id) await focusWindow(window)
      const delayMs = clampInt(args.delayMs ?? 0, 0, 500)
      const result = await typeText(text, { delayMs })
      if (args.enter === true) await pressKeys('Return')
      state.note('type')
      await audit({
        session: state.sessionId,
        tool: 'omarchy_type',
        action: 'type',
        window: { id: window.id, class: window.class },
        characters: result.characters,
        enter: args.enter === true,
      })
      return { typed: result.characters, window: describeWindow(window), enterPressed: args.enter === true }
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
      const { windows, active } = await desktop()
      const hasSelector = Boolean(args.windowId || args.class || args.title || args.pid)
      const window = hasSelector ? selectWindow(windows, args) : active
      if (!window) throw new Error('No focused window; focus one first with omarchy_focus_window.')
      await consentForWindow(execution, state, window, 'omarchy_keys', 'control')
      const activeNow = await activeWindow()
      if (!activeNow || activeNow.id !== window.id) await focusWindow(window)
      const result = await pressKeys(String(args.chord))
      state.note('keys')
      await audit({ session: state.sessionId, tool: 'omarchy_keys', action: 'keys', window: { id: window.id, class: window.class }, keys: result.keys })
      return { pressed: result.keys, window: describeWindow(window) }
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
      await authorize(ctx, {
        execution,
        state,
        toolName: 'omarchy_clipboard',
        keys: [CLIPBOARD_KEY],
        reason: 'Allow this session to read and write your clipboard?',
        mode,
      })
      if (args.action === 'read') {
        const result = await readClipboard()
        state.note('clipboard-read')
        await audit({ session: state.sessionId, tool: 'omarchy_clipboard', action: 'read', characters: result.text.length })
        return result
      }
      if (args.action === 'write') {
        if (typeof args.text !== 'string') throw new Error('text is required when action is write')
        const result = await writeClipboard(args.text)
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
      const value = await tool.execute(args, execution)
      return jsonSafe(value)
    },
  }))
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
