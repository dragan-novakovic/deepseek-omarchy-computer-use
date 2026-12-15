/** Coordinate spaces and screenshot-to-screen mapping. @module coordinates */

/**
 * Describe how pixels in one displayed image map back to desktop coordinates.
 * @param {object} capture Logical capture rectangle.
 * @param {number} capture.width
 * @param {number} capture.height
 * @param {{x: number, y: number}} capture.origin
 * @param {{width: number, height: number}} image Displayed image size.
 * @param {string} [windowId] Window this image belongs to, when it is a window capture.
 * @param {readonly object[]} [monitors] Logical monitor rectangles for captures without a single window.
 */
export function buildMapping(capture, image, windowId, monitors) {
  if (!(image.width > 0) || !(image.height > 0)) throw new Error('screenshot has no usable image dimensions')
  if (!(capture.width > 0) || !(capture.height > 0)) throw new Error('screenshot capture rectangle is empty')
  const origin = capture.origin ?? { x: capture.x, y: capture.y }
  return {
    source: 'image',
    windowId,
    origin: { x: origin.x, y: origin.y },
    screen: { width: capture.width, height: capture.height },
    image: { width: image.width, height: image.height },
    screenPerPixelX: capture.width / image.width,
    screenPerPixelY: capture.height / image.height,
    monitors: Array.isArray(monitors)
      ? monitors.map((monitor) => ({
          name: monitor.name,
          x: monitor.x,
          y: monitor.y,
          width: monitor.width,
          height: monitor.height,
          scale: monitor.scale,
        }))
      : undefined,
  }
}

/**
 * Convert a request point into global logical screen coordinates.
 * @param {'screen' | 'window' | 'image' | 'relative'} space
 * @param {number} x
 * @param {number} y
 * @param {{window?: object, mapping?: object}} context
 * @returns {{x: number, y: number, space: string}}
 */
export function resolvePoint(space, x, y, { window, mapping } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('x and y must be finite numbers')
  if (space === 'screen') return { x, y, space }
  if (space === 'window') {
    requireWindow(window, 'window coordinates')
    if (x < 0 || y < 0 || x > window.width || y > window.height) {
      throw new Error(`(${x}, ${y}) is outside window ${window.id} (${window.width}x${window.height})`)
    }
    return { x: window.x + x, y: window.y + y, space }
  }
  if (space === 'relative') {
    requireWindow(window, 'relative coordinates')
    if (x < 0 || x > 999 || y < 0 || y > 999) throw new Error('relative coordinates must be integers from 0 to 999')
    return {
      x: window.x + Math.round((x / 1000) * window.width),
      y: window.y + Math.round((y / 1000) * window.height),
      space,
    }
  }
  if (space === 'image') {
    if (!mapping) throw new Error('image coordinates require a screenshot first; call omarchy_screenshot')
    if (mapping.windowId && window && mapping.windowId !== window.id) {
      throw new Error(`the last screenshot belongs to window ${mapping.windowId}, not ${window.id}; capture that window first`)
    }
    if (x < 0 || y < 0 || x > mapping.image.width || y > mapping.image.height) {
      throw new Error(`(${x}, ${y}) is outside the last screenshot (${mapping.image.width}x${mapping.image.height})`)
    }
    const point = {
      x: mapping.origin.x + x * mapping.screenPerPixelX,
      y: mapping.origin.y + y * mapping.screenPerPixelY,
      space,
    }
    if (Array.isArray(mapping.monitors) && mapping.monitors.length > 0
      && !mapping.monitors.some((monitor) => (
        point.x >= monitor.x && point.x < monitor.x + monitor.width
        && point.y >= monitor.y && point.y < monitor.y + monitor.height
      ))) {
      throw new Error(`image pixel (${x}, ${y}) maps to (${Math.round(point.x)}, ${Math.round(point.y)}), which is in a gap between monitors`)
    }
    return point
  }
  throw new Error(`unknown coordinate space "${space}"`)
}

function requireWindow(window, what) {
  if (!window) throw new Error(`${what} require a window; pass windowId or a window selector`)
}
