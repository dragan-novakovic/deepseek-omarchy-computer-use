# Omarchy computer use

Gives the agent eyes and hands on your Omarchy/Hyprland desktop: it can list and focus
windows, capture them as images, move the pointer, click, drag, scroll, type text,
press key chords and use the clipboard. Consent is asked per application before the
first observation or input, and every decision and action is written to an audit log.

## What you get

- **Window discovery** — address, class, title, pid, geometry, workspace and monitor for
  every visible window, plus monitors and the current pointer position.
- **Screenshots with a mapping** — capture the focused window, a chosen window, a
  monitor, the whole layout or a region. Images can be PNG or JPEG, are downscaled to a
  configurable longest side, and come with the exact conversion from image pixels to
  desktop coordinates, so clicking a control is `omarchy_click` with `space: "image"`
  and the pixel you saw. Optional Tesseract OCR returns text with image-pixel line
  boxes for models without vision.
- **Input** — absolute pointer movement through Hyprland's cursor dispatcher (with a
  relative-motion fallback), left/right/middle clicks, wheel scrolling, drags, held
  modifiers (ctrl, shift, alt, super), literal text with clipboard-paste fallback and
  key chords. Desktop actions are serialized across sessions and focus is verified
  before input is sent.
- **Launch and close** — start a command through Hyprland and optionally wait for a
  new matching window; close a window after verifying it is focused.
- **Control and accountability** — `/cu status`, `/cu stop [all]`, `/cu resume [all]`,
  `/cu revoke`, `/cu audit`; `omarchy_audit` reads the same rotated, tail-read records
  from a tool. A composer-dock indicator shows active desktop control and offers a
  global Stop button.

## Workflow the agent follows

1. `omarchy_windows` to find the window, `omarchy_focus_window` to bring it forward.
2. `omarchy_screenshot` (target `active` or a window) to see it; optionally `ocr: true`.
3. `omarchy_click` / `omarchy_scroll` / `omarchy_drag` with image coordinates.
4. Another screenshot to verify the result.

## Consent

With the default `consentMode: ask`, the first capture or input for an application shows
an approval card in chat; a grant lasts for that live session. `omarchy_status` reports
what is granted. Refusals are audited and stop the request. `allowedApps` pre-grants
application classes for every session and `consentMode: allow` removes prompts entirely
for trusted automation.

## Requirements and limits

- Hyprland 0.5x with `hyprctl`, `grim`, `wtype` and `wl-clipboard`; the Host normally
  runs inside the Hyprland session. When its environment variables are missing, the
  running session is discovered from the compositor process or runtime directory.
- Pointer input needs a `uinput` udev rule, the module loaded at boot and membership in
  the `input` group; without it, observation, windows, keyboard and clipboard still
  work. `omarchy_status` reports detailed checks and setup commands.
- Optional OCR needs `tesseract`; typing fallback needs `wl-clipboard` and `/dev/uinput`.
- XWayland applications work the same way, but a native Wayland client can ignore
  synthetic input (for example when an application takes a keyboard grab).
- Input cannot be undone. The agent is instructed to confirm destructive or irreversible
  actions before doing them; the plugin is a guardrail, not a sandbox.
- Screenshots are kept temporarily under `$DSH_HOME/omarchy-computer-use/shots` with
  private permissions, pruned by count and TTL, and removed on session disposal; audit
  records live in the same directory, are rotated at `auditMaxBytes` and read tail-first.

## Configuration

`consentMode`, `captureBackend` (only `grim`), `pointerBackend` (`uinput` or `none`),
`audit`, `auditMaxBytes`, `launchEnabled`, `allowedApps`, `maxClickHoldMs`,
`dragDurationMs`, `screenshotFormat`, `maxScreenshotDimension`, `screenshotMaxFiles` and
`screenshotTtlMinutes` are read from the bundle row in the profile patch and validated
by the exported Config schema.
