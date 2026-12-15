/** Keyboard and text input through wtype. @module keyboard */
import { commandExists, runChecked, CommandError, messageOf, isAbortError } from './exec.js'

const MODIFIERS = new Map(Object.entries({
  ctrl: 'ctrl',
  control: 'ctrl',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  super: 'logo',
  logo: 'logo',
  win: 'logo',
  meta: 'logo',
  cmd: 'logo',
  command: 'logo',
  altgr: 'altgr',
}))

const KEY_NAMES = new Map(Object.entries({
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  space: 'space',
  spacebar: 'space',
  backspace: 'BackSpace',
  bksp: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  pgup: 'Prior',
  pagedown: 'Next',
  pgdn: 'Next',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  print: 'Print',
  printscreen: 'Print',
  menu: 'Menu',
  capslock: 'Caps_Lock',
  pause: 'Pause',
  scrolllock: 'Scroll_Lock',
  minus: 'minus',
  equal: 'equal',
  plus: 'plus',
  comma: 'comma',
  period: 'period',
  slash: 'slash',
  backslash: 'backslash',
  semicolon: 'semicolon',
  apostrophe: 'apostrophe',
  grave: 'grave',
  bracketleft: 'bracketleft',
  bracketright: 'bracketright',
  f1: 'F1', f2: 'F2', f3: 'F3', f4: 'F4', f5: 'F5', f6: 'F6',
  f7: 'F7', f8: 'F8', f9: 'F9', f10: 'F10', f11: 'F11', f12: 'F12',
}))

const MAX_WTYPE_CHUNK = 2048

/**
 * Parse a key chord such as `CTRL+SHIFT+T`.
 * @param {string} chord Modifier names joined with `+` and one final key.
 * @returns {{modifiers: string[], key: string}}
 */
export function parseChord(chord) {
  if (typeof chord !== 'string' || chord.trim() === '') throw new Error('A key chord such as "CTRL+T" is required')
  const parts = chord.split('+').map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) throw new Error('A key chord such as "CTRL+T" is required')
  const keyPart = parts.at(-1)
  const modifiers = []
  for (const part of parts.slice(0, -1)) {
    const modifier = MODIFIERS.get(part.toLowerCase())
    if (!modifier) throw new Error(`Unknown modifier "${part}". Use ctrl, shift, alt, super, altgr.`)
    modifiers.push(modifier)
  }
  const lower = keyPart.toLowerCase()
  const key = KEY_NAMES.get(lower)
    ?? (keyPart.length === 1 ? keyPart.toLowerCase() : normalizeKeyName(keyPart))
  return { modifiers, key }
}

function normalizeKeyName(value) {
  if (/^[A-Za-z]$/.test(value)) return value
  if (/^F\d{1,2}$/i.test(value)) return value.toUpperCase()
  // Single Latin-1 punctuation and letters keep their literal keysym name.
  return value
}

/** Build wtype arguments for one chord. */
export function chordArgs(chord) {
  const { modifiers, key } = parseChord(chord)
  const args = []
  for (const modifier of modifiers) args.push('-M', modifier)
  args.push('-k', key)
  for (const modifier of [...modifiers].reverse()) args.push('-m', modifier)
  return args
}

async function wtype(args, { timeoutMs = 8000, signal } = {}) {
  try {
    await runChecked('wtype', args, { timeoutMs, signal })
  } catch (error) {
    if (isAbortError(error)) throw error
    if (error instanceof CommandError) {
      const detail = error.stderr.split('\n')[0] || error.message
      throw new Error(`Keyboard input failed: ${detail}`)
    }
    throw new Error(`Keyboard input failed: ${messageOf(error)}. wtype must be installed and the target window focused.`)
  }
}

/** Split a long line so one wtype argv stays comfortably below ARG_MAX. */
export function chunkText(text, size = MAX_WTYPE_CHUNK) {
  if (typeof text !== 'string' || text.length <= size) return text === '' ? [] : [text]
  const chunks = []
  let index = 0
  while (index < text.length) {
    let end = Math.min(text.length, index + size)
    if (end < text.length) {
      // Do not split a UTF-16 surrogate pair.
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
      if (end <= index) end = Math.min(text.length, index + 1)
    }
    chunks.push(text.slice(index, end))
    index = end
  }
  return chunks
}

/**
 * Type literal text; newlines become Return presses.
 * @param {string} text
 * @param {{delayMs?: number, signal?: AbortSignal, beforeInput?: (lineIndex: number) => Promise<void>}} [options]
 */
export async function typeText(text, { delayMs = 0, signal, beforeInput } = {}) {
  if (typeof text !== 'string') throw new Error('text must be a string')
  if (text.length === 0) return { characters: 0, lines: 0, method: 'wtype' }
  const lines = text.split('\n')
  let characters = 0
  let lineIndex = 0
  try {
    for (const [index, line] of lines.entries()) {
      lineIndex = index
      await beforeInput?.(index)
      const clean = line.replace(/\r/g, '')
      for (const chunk of chunkText(clean)) {
        signal?.throwIfAborted?.()
        const args = delayMs > 0 ? ['-d', String(delayMs), '--', chunk] : ['--', chunk]
        await wtype(args, { signal })
        characters += chunk.length
      }
      if (index < lines.length - 1) {
        await beforeInput?.(index)
        await wtype(['-k', 'Return'], { signal })
      }
    }
  } catch (error) {
    if (error && typeof error === 'object') error.typedCharacters = characters
    throw error
  }
  return { characters, lines: lines.length, method: 'wtype' }
}

/** Press and release one chord. */
export async function pressKeys(chord, { signal } = {}) {
  const args = chordArgs(chord)
  await wtype(args, { signal })
  return { keys: chord }
}

/** Whether wtype is available on PATH. */
export async function keyboardAvailability() {
  try {
    return await commandExists('wtype')
  } catch {
    return false
  }
}
