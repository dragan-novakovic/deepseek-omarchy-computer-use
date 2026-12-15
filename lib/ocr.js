/** Optional OCR fallback through Tesseract. @module ocr */
import { commandExists, runChecked, CommandError, messageOf, isAbortError } from './exec.js'

/** Whether the tesseract executable is installed. */
export async function ocrAvailable() {
  try {
    return await commandExists('tesseract')
  } catch {
    return false
  }
}

/**
 * Parse Tesseract's TSV output into lines with image-space bounding boxes.
 * @param {string} tsv
 */
export function parseOcrTsv(tsv) {
  const lines = new Map()
  for (const rawLine of String(tsv).split('\n')) {
    if (!rawLine.trim()) continue
    const columns = rawLine.split('\t')
    if (columns.length < 12) continue
    if (columns[0] === 'level') continue
    const text = columns.slice(11).join('\t').trim()
    if (!text) continue
    const confidence = Number(columns[10])
    if (Number.isFinite(confidence) && confidence < 0) continue
    const left = Number(columns[6])
    const top = Number(columns[7])
    const width = Number(columns[8])
    const height = Number(columns[9])
    if (![left, top, width, height].every(Number.isFinite)) continue
    const key = `${columns[2]}-${columns[3]}-${columns[4]}`
    const order = Number(columns[5])
    let line = lines.get(key)
    if (!line) {
      line = { words: [], text: '', left, top, right: left + width, bottom: top + height }
      lines.set(key, line)
    }
    line.words.push({ text, order, left, top, width, height })
    line.left = Math.min(line.left, left)
    line.top = Math.min(line.top, top)
    line.right = Math.max(line.right, left + width)
    line.bottom = Math.max(line.bottom, top + height)
  }
  const result = []
  for (const line of lines.values()) {
    line.words.sort((a, b) => a.order - b.order)
    result.push({
      text: line.words.map((word) => word.text).join(' '),
      box: {
        x: line.left,
        y: line.top,
        width: line.right - line.left,
        height: line.bottom - line.top,
      },
      words: line.words.map((word) => ({
        text: word.text,
        x: word.left,
        y: word.top,
        width: word.width,
        height: word.height,
      })),
    })
  }
  return {
    text: result.map((line) => line.text).join('\n'),
    lines: result.map(({ text, box }) => ({ text, box })),
  }
}

/**
 * OCR one PNG and return text plus image-pixel line boxes.
 * @param {string} path PNG path.
 * @param {{language?: string, signal?: AbortSignal}} [options]
 */
export async function ocrImage(path, { language = 'eng', signal } = {}) {
  if (!(await ocrAvailable())) {
    throw new Error('OCR requires tesseract, which is not installed or not on PATH.')
  }
  try {
    const args = [path, 'stdout', '-l', language, '--psm', '6', 'tsv']
    const result = await runChecked('tesseract', args, { timeoutMs: 30000, signal })
    return parseOcrTsv(result.stdout.toString('utf8'))
  } catch (error) {
    if (isAbortError(error)) throw error
    if (error instanceof CommandError) {
      throw new Error(`OCR failed: ${error.stderr?.split('\n')[0] || error.message}`)
    }
    throw new Error(`OCR failed: ${messageOf(error)}`)
  }
}
