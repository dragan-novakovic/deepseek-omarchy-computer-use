/** Hyprland IPC: windows, monitors, focus and dispatch. @module hyprland */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runChecked, CommandError, isAbortError } from './exec.js'

/** Hyprland reported an unexpected or failing IPC result. */
export class HyprlandError extends Error {
  constructor(message, code = 'HYPRLAND_ERROR') {
    super(message)
    this.name = 'HyprlandError'
    this.code = code
  }
}

const HYPRCTL_TIMEOUT_MS = 4000

function runtimeDirFor(env = process.env) {
  if (env.XDG_RUNTIME_DIR) return env.XDG_RUNTIME_DIR
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined) return `/run/user/${uid}`
  } catch {
    // Fall through to a home-based guess.
  }
  return join(homedir(), '.run')
}

function readProcEnviron(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, 'utf8')
    const values = {}
    for (const entry of raw.split('\0')) {
      const equal = entry.indexOf('=')
      if (equal > 0) values[entry.slice(0, equal)] = entry.slice(equal + 1)
    }
    return values
  } catch {
    return undefined
  }
}

/**
 * Discover the running Hyprland session from the compositor process or the
 * runtime directory. Useful when the Host itself was started outside the
 * graphical session (for example by a service manager).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{signature?: string, waylandDisplay?: string, runtimeDir: string}}
 */
export function detectHyprlandSession(env = process.env) {
  const runtimeDir = runtimeDirFor(env)
  let signature = env.HYPRLAND_INSTANCE_SIGNATURE
  let waylandDisplay = env.WAYLAND_DISPLAY
  let envRuntimeDir

  // The compositor process carries the authoritative environment.
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    for (const entry of readdirSync('/proc', { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
      let comm
      try {
        comm = readFileSync(`/proc/${entry.name}/comm`, 'utf8').trim()
      } catch {
        continue
      }
      if (comm !== 'Hyprland') continue
      if (uid !== undefined) {
        try {
          if (statSync(`/proc/${entry.name}`).uid !== uid) continue
        } catch {
          continue
        }
      }
      const procEnv = readProcEnviron(entry.name)
      if (!procEnv) continue
      signature ??= procEnv.HYPRLAND_INSTANCE_SIGNATURE
      waylandDisplay ??= procEnv.WAYLAND_DISPLAY
      envRuntimeDir ??= procEnv.XDG_RUNTIME_DIR
      break
    }
  } catch {
    // /proc is unavailable or unreadable; fall back to the runtime directory.
  }

  const socketsRoot = envRuntimeDir || runtimeDir
  if (!signature) {
    const roots = [join(socketsRoot, 'hypr'), '/tmp/hypr']
    let best
    for (const root of roots) {
      let names
      try {
        names = readdirSync(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of names) {
        if (!entry.isDirectory()) continue
        const dir = join(root, entry.name)
        const socket = ['.socket.sock', '.hyprland.sock'].map((name) => join(dir, name)).find((path) => existsSync(path))
        if (!socket) continue
        let mtime = 0
        try {
          mtime = statSync(socket).mtimeMs
        } catch {
          // Keep zero.
        }
        if (!best || mtime > best.mtime) best = { signature: entry.name, mtime }
      }
    }
    signature = best?.signature
  }

  if (!waylandDisplay) {
    let best
    try {
      for (const entry of readdirSync(socketsRoot, { withFileTypes: true })) {
        if (!(entry.isFile() || entry.isSocket()) || !entry.name.startsWith('wayland-')) continue
        let mtime = 0
        try {
          mtime = statSync(join(socketsRoot, entry.name)).mtimeMs
        } catch {
          // Keep zero.
        }
        if (!best || mtime > best.mtime) best = { name: entry.name, mtime }
      }
    } catch {
      // Fall back to common names below.
    }
    if (best) waylandDisplay = best.name
    else if (existsSync(join(socketsRoot, 'wayland-1'))) waylandDisplay = 'wayland-1'
    else if (existsSync(join(socketsRoot, 'wayland-0'))) waylandDisplay = 'wayland-0'
  }

  return { signature, waylandDisplay, runtimeDir: socketsRoot }
}

/** Refuse early with an actionable message when this host is not on a Hyprland Wayland session. */
export function ensureHyprlandSession(env = process.env) {
  if (!env.HYPRLAND_INSTANCE_SIGNATURE || !env.WAYLAND_DISPLAY) {
    const detected = detectHyprlandSession(env)
    if (!env.HYPRLAND_INSTANCE_SIGNATURE && detected.signature) env.HYPRLAND_INSTANCE_SIGNATURE = detected.signature
    if (!env.WAYLAND_DISPLAY && detected.waylandDisplay) env.WAYLAND_DISPLAY = detected.waylandDisplay
    if (!env.XDG_RUNTIME_DIR && detected.runtimeDir) env.XDG_RUNTIME_DIR = detected.runtimeDir
  }
  if (env.HYPRLAND_INSTANCE_SIGNATURE) return
  throw new HyprlandError(
    'No Hyprland session detected (HYPRLAND_INSTANCE_SIGNATURE is unset and no running Hyprland instance was found). '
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

async function hyprctl(args, { timeoutMs = HYPRCTL_TIMEOUT_MS, signal } = {}) {
  ensureHyprlandSession()
  try {
    return await runChecked('hyprctl', args, { timeoutMs, signal })
  } catch (error) {
    if (isAbortError(error)) throw error
    if (error instanceof CommandError) {
      throw new HyprlandError(error.message, 'HYPRCTL_FAILED')
    }
    throw error
  }
}

/** Read one JSON query such as `clients` or `monitors`. */
export async function hyprJson(kind, { signal } = {}) {
  const result = await hyprctl(['-j', kind], { signal })
  const text = result.stdout.toString('utf8').trim()
  if (!text) return []
  try {
    return JSON.parse(text)
  } catch {
    throw new HyprlandError(`hyprctl -j ${kind} returned invalid JSON`, 'HYPRCTL_BAD_JSON')
  }
}

/** Issue a Lua dispatch expression such as `hl.dsp.window.close()`. */
export async function dispatch(expression, { signal } = {}) {
  const result = await hyprctl(['dispatch', expression], { signal })
  const text = result.stdout.toString('utf8').trim()
  const stderr = result.stderr.toString('utf8').trim()
  const combined = [text, stderr].filter(Boolean).join('\n')
  if (/^(error:|invalid|unknown request)/im.test(combined)) {
    throw new HyprlandError(combined.split('\n')[0], 'DISPATCH_FAILED')
  }
  return text
}

/** Current pointer position in global logical layout coordinates. */
export async function cursorPosition({ signal } = {}) {
  const result = await hyprctl(['cursorpos'], { signal })
  const match = /(-?\d+)\s*,\s*(-?\d+)/.exec(result.stdout.toString('utf8'))
  if (!match) throw new HyprlandError('hyprctl cursorpos returned an unexpected value', 'CURSOR_UNREACHABLE')
  return { x: Number(match[1]), y: Number(match[2]) }
}

/** Normalized monitor records. */
export async function listMonitors({ signal } = {}) {
  const raw = await hyprJson('monitors', { signal })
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
export async function listClients({ signal } = {}) {
  const raw = await hyprJson('clients', { signal })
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
export async function activeWindow({ signal } = {}) {
  const raw = await hyprJson('activewindow', { signal })
  if (!raw || !raw.address || raw.address === '0x0') return undefined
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
export async function listWorkspaces({ signal } = {}) {
  const raw = await hyprJson('workspaces', { signal })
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
export async function focusWindow(window, { signal } = {}) {
  await dispatch(`hl.dsp.focus({ window = "address:${window.address}" })`, { signal })
}

/** Focus and close one window, verifying the intended window is focused first. */
export async function closeWindow(window, { signal } = {}) {
  await focusWindow(window, { signal })
  const active = await activeWindow({ signal })
  if (!active || active.id !== window.id) {
    throw new HyprlandError(
      `Refusing to close: window ${window.id} could not be focused (active is ${active ? active.id : 'none'}).`,
      'FOCUS_MISMATCH',
    )
  }
  await dispatch('hl.dsp.window.close()', { signal })
}

/** Ask Hyprland to start a command inside the running session. */
export async function launchCommand(command, { signal } = {}) {
  await dispatch(`hl.dsp.exec_cmd(${luaString(command)})`, { signal })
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

/**
 * Poll for a window that matches the selector.
 * @param {{windowId?: string, class?: string, title?: string, pid?: number}} selector
 * @param {{timeoutMs?: number, intervalMs?: number, signal?: AbortSignal, excludeIds?: ReadonlySet<string>}} [options]
 */
export async function waitForWindow(selector, { timeoutMs = 15000, intervalMs = 250, signal, excludeIds } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    signal?.throwIfAborted?.()
    try {
      const windows = await listClients({ signal })
      const candidates = excludeIds && excludeIds.size > 0
        ? windows.filter((window) => !excludeIds.has(window.id))
        : windows
      const { window } = matchWindow(candidates, selector)
      if (window) return window
    } catch (error) {
      if (isAbortError(error)) throw error
      if (error?.code === 'NO_HYPRLAND_SESSION') throw error
      if (error?.code === 'HYPRCTL_FAILED' || error?.code === 'HYPRCTL_BAD_JSON') {
        // A broken hyprctl will not heal by waiting; fail with its message.
        throw error
      }
      // Transient errors are retried until the deadline.
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return undefined
    await sleep(Math.min(intervalMs, remaining), signal)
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
