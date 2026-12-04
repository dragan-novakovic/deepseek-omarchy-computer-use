# Omarchy computer use

Gives the agent eyes and hands on your Omarchy/Hyprland desktop: it can list and focus
windows, capture them as images, move the pointer, click, drag, scroll, type text,
press key chords and use the clipboard. Consent is asked per application before the
first observation or input, and every decision and action is written to an audit log.

## What you get

- **Window discovery** — address, class, title, pid, geometry, workspace and monitor for
  every visible window, plus monitors and the current pointer position.
- **Screenshots with a mapping** — capture the focused window, a chosen window, a
  monitor, the whole layout or a region. The image arrives in the conversation with the
  exact conversion from image pixels to desktop coordinates, so clicking a control is
  `omarchy_click` with `space: "image"` and the pixel you saw.
- **Input** — absolute pointer movement through a small `uinput` helper, left/right/middle
  clicks (single, double, held), wheel scrolling, drags, literal text and key chords.
- **Launch and close** — start a command through Hyprland and optionally wait for its
  window; close a window on request.
- **Control and accountability** — `/cu status`, `/cu stop`, `/cu resume`,
  `/cu revoke`, `/cu audit`; `omarchy_audit` reads the same records from a tool.

## Workflow the agent follows

1. `omarchy_windows` to find the window, `omarchy_focus_window` to bring it forward.
2. `omarchy_screenshot` (target `active` or a window) to see it.
3. `omarchy_click` / `omarchy_scroll` / `omarchy_drag` with image coordinates.
4. Another screenshot to verify the result.

## Consent

With the default `consentMode: ask`, the first capture or input for an application shows
an approval card in chat; a grant lasts for that live session. `omarchy_status` reports
what is granted. Refusals are audited and stop the request. `allowedApps` pre-grants
application classes for every session and `consentMode: allow` removes prompts entirely
for trusted automation.

## Requirements and limits

- Hyprland 0.5x with `hyprctl`, `grim`, `wtype` and `wl-clipboard`; the Host must run
  inside the Hyprland session.
- Pointer input needs a `uinput` udev rule and membership in the `input` group; without
  it, observation, windows, keyboard and clipboard still work. `omarchy_status` reports
  which pieces are ready.
- XWayland applications work the same way, but a native Wayland client can ignore
  synthetic input (for example when an application takes a keyboard grab).
- Input cannot be undone. The agent is instructed to confirm destructive or irreversible
  actions before doing them; the plugin is a guardrail, not a sandbox.
- Screenshots are kept temporarily under `$DSH_HOME/omarchy-computer-use/shots` and
  pruned to the newest 40 files; audit records live in the same directory.

## Configuration

`consentMode`, `captureBackend` (only `grim`), `pointerBackend` (`uinput` or `none`),
`audit`, `launchEnabled`, `allowedApps`, `maxClickHoldMs` and `dragDurationMs` are read
from the bundle row in the profile patch.
