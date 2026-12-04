/** Hyprland IPC: windows, monitors, focus and dispatch. @module hyprland */
import { runChecked, run, CommandError } from './exec.js'

/** Hyprland reported an unexpected or failing IPC result. */
export class HyprlandError extends Error {
  constructor(message, code = 'HYPRLAND_ERROR') {
    super(message)
    this.name = 'HyprlandError'
    this.code = code
  }
}

const HYPRCTL_TIMEOUT_MS = 4000

/** Refuse early with an actionable message when this host is not on a Hyprland Wayland session. */
export function ensureHyprlandSession(env = process.env) {
  if (env.HYPRLAND_INSTANCE_SIGNATURE) return
  throw new HyprlandError(
    'No Hyprland session detected (HYPRLAND_INSTANCE_SIGNATURE is unset). '
    + 'Start DeepSeek Harness from a terminal inside your Hyprland session, or export the variable of a running Hyprland instance.',
    'NO_HYPRLAND_SESSION',
  )
}

/** Escape a JavaScript string as a double-quoted Lua string. */
export function luaString(value) {
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u0000/g, '')}"`
}

async function hyprctl(args, { timeoutMs = HYPRCTL_TIMEOUT_MS } = {}) {
  ensureHyprlandSession()
  try {
    return await runChecked('hyprctl', args, { timeoutMs })
  } catch (error) {
    if (error instanceof CommandError) {
      throw new HyprlandError(error.message, 'HYPRCTL_FAILED')
    }
    throw error
  }
}

/** Read one JSON query such as `clients` or `monitors`. */
export async function hyprJson(kind) {
  const result = await hyprctl(['-j', kind])
  const text = result.stdout.toString('utf8').trim()
  if (!text) return []
  try {
    return JSON.parse(text)
  } catch {
    throw new HyprlandError(`hyprctl -j ${kind} returned invalid JSON`, 'HYPRCTL_BAD_JSON')
  }
}

/** Issue a Lua dispatch expression such as `hl.dsp.window.close()`. */
export async function dispatch(expression) {
  const result = await hyprctl(['dispatch', expression])
  const text = result.stdout.toString('utf8').trim()
  if (/^error:/m.test(text)) throw new HyprlandError(text.split('\n')[0], 'DISPATCH_FAILED')
  return text
}

/** Current pointer position in global logical layout coordinates. */
export async function cursorPosition() {
  const result = await hyprctl(['cursorpos'])
  const match = /(-?\d+)\s*,\s*(-?\d+)/.exec(result.stdout.toString('utf8'))
  if (!match) throw new HyprlandError('hyprctl cursorpos returned an unexpected value', 'CURSOR_UNREACHABLE')
  return { x: Number(match[1]), y: Number(match[2]) }
}

/** Normalized monitor records. */
export async function listMonitors() {
  const raw = await hyprJson('monitors')
  return raw.map((monitor) => {
    const scale = monitor.scale ?? 1
    // Hyprland reports monitor width and height in physical pixels while window
    // and pointer coordinates are logical, so divide by the monitor scale.
    return {
      id: monitor.id,
      name: monitor.name,
      description: monitor.description ?? '',
      x: monitor.x,
      y: monitor.y,
      width: Math.round(monitor.width / scale),
      height: Math.round(monitor.height / scale),
      physicalWidth: monitor.width,
      physicalHeight: monitor.height,
      scale,
      transform: monitor.transform ?? 0,
      focused: monitor.focused === true,
      workspace: monitor.activeWorkspace
        ? { id: monitor.activeWorkspace.id, name: monitor.activeWorkspace.name }
        : undefined,
    }
  })
}

/** Normalized window records for mapped, visible clients. */
export async function listClients() {
  const raw = await hyprJson('clients')
  return raw
    .filter((client) => client.mapped !== false && client.hidden !== true)
    .map((client) => ({
      id: client.address,
      address: client.address,
      class: client.class || client.initialClass || 'unknown',
      initialClass: client.initialClass ?? '',
      title: client.title ?? '',
      pid: client.pid,
      x: client.at?.[0] ?? 0,
      y: client.at?.[1] ?? 0,
      width: client.size?.[0] ?? 0,
      height: client.size?.[1] ?? 0,
      monitor: client.monitor,
      workspace: client.workspace ? { id: client.workspace.id, name: client.workspace.name } : undefined,
      floating: client.floating === true,
      fullscreen: (client.fullscreen ?? 0) !== 0,
      xwayland: client.xwayland === true,
    }))
}

/** The focused window, or undefined when the desktop has none. */
export async function activeWindow() {
  const raw = await hyprJson('activewindow')
  if (!raw || !raw.address) return undefined
  return {
    id: raw.address,
    address: raw.address,
    class: raw.class || raw.initialClass || 'unknown',
    initialClass: raw.initialClass ?? '',
    title: raw.title ?? '',
    pid: raw.pid,
    x: raw.at?.[0] ?? 0,
    y: raw.at?.[1] ?? 0,
    width: raw.size?.[0] ?? 0,
    height: raw.size?.[1] ?? 0,
    monitor: raw.monitor,
    workspace: raw.workspace ? { id: raw.workspace.id, name: raw.workspace.name } : undefined,
    floating: raw.floating === true,
    fullscreen: (raw.fullscreen ?? 0) !== 0,
    xwayland: raw.xwayland === true,
  }
}

/** Normalized workspace records. */
export async function listWorkspaces() {
  const raw = await hyprJson('workspaces')
  return raw.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    monitor: workspace.monitor,
    windows: workspace.windows,
  }))
}

/** Whether any monitor layout rectangle contains the point. */
export function containsPoint(monitors, x, y) {
  return monitors.some((monitor) => (
    x >= monitor.x && x < monitor.x + monitor.width
    && y >= monitor.y && y < monitor.y + monitor.height
  ))
}

/** Monitor whose rectangle contains the point, if any. */
export function monitorAt(monitors, x, y) {
  return monitors.find((monitor) => (
    x >= monitor.x && x < monitor.x + monitor.width
    && y >= monitor.y && y < monitor.y + monitor.height
  ))
}

/** The monitor a window is placed on, falling back to the first monitor. */
export function monitorOfWindow(monitors, window) {
  return monitors.find((monitor) => monitor.id === window.monitor)
    ?? monitors.find((monitor) => (
      window.x >= monitor.x && window.x < monitor.x + monitor.width
      && window.y >= monitor.y && window.y < monitor.y + monitor.height
    ))
    ?? monitors[0]
}

/** Visible window under a point, preferring the smallest matching surface. */
export function windowAtPoint(windows, x, y) {
  const hits = windows.filter((window) => (
    x >= window.x && x < window.x + window.width
    && y >= window.y && y < window.y + window.height
  ))
  hits.sort((a, b) => a.width * a.height - b.width * b.height)
  return hits[0]
}

/**
 * Match a window from a structured selector.
 * @param {readonly object[]} windows Normalized windows.
 * @param {{windowId?: string, class?: string, title?: string, pid?: number}} selector
 * @returns {{window?: object, matches: object[]}}
 */
export function matchWindow(windows, selector) {
  let matches = windows
  if (selector.windowId) {
    const wanted = selector.windowId.toLowerCase()
    matches = matches.filter((window) => window.address.toLowerCase() === wanted)
  }
  if (selector.class) {
    const needle = selector.class.toLowerCase()
    matches = matches.filter((window) => window.class.toLowerCase().includes(needle)
      || window.initialClass.toLowerCase().includes(needle))
  }
  if (selector.title) {
    const needle = selector.title.toLowerCase()
    matches = matches.filter((window) => window.title.toLowerCase().includes(needle))
  }
  if (selector.pid !== undefined) {
    matches = matches.filter((window) => window.pid === selector.pid)
  }
  return { window: matches[0], matches }
}

/** Focus one window by its Hyprland address. */
export async function focusWindow(window) {
  await dispatch(`hl.dsp.focus({ window = "address:${window.address}" })`)
}

/** Focus and close one window. */
export async function closeWindow(window) {
  await focusWindow(window)
  await dispatch('hl.dsp.window.close()')
}

/** Ask Hyprland to start a command inside the running session. */
export async function launchCommand(command) {
  await dispatch(`hl.dsp.exec_cmd(${luaString(command)})`)
}

/** Poll for a window that matches the selector. */
export async function waitForWindow(selector, { timeoutMs = 15000, intervalMs = 250, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    signal?.throwIfAborted?.()
    try {
      const windows = await listClients()
      const { window } = matchWindow(windows, selector)
      if (window) return window
    } catch (error) {
      lastError = error
    }
    if (Date.now() >= deadline) {
      if (lastError && lastError.code === 'NO_HYPRLAND_SESSION') throw lastError
      return undefined
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** Compact, model-facing window shape. */
export function describeWindow(window) {
  return {
    id: window.id,
    class: window.class,
    title: window.title,
    pid: window.pid,
    x: window.x,
    y: window.y,
    width: window.width,
    height: window.height,
    workspace: window.workspace?.name,
    monitor: window.monitor,
    floating: window.floating,
    fullscreen: window.fullscreen,
    xwayland: window.xwayland,
  }
}
