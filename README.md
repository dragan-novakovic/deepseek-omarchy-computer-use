# Omarchy computer use for DeepSeek Harness

Give a DeepSeek Harness agent eyes and hands on an Omarchy/Hyprland desktop: capture
windows, find and focus them, drive the pointer and keyboard, read and write the
clipboard, and keep every action in an audit log. The agent asks for consent per
application and can be stopped with a slash command or the composer indicator.

This is a Host bundle with a small Web Client indicator: it adds tools to every session
in the profile. No dependencies, no build step, no native compilation; it uses the
programs already on an Omarchy installation (`hyprctl`, `grim`, `wtype`,
`wl-clipboard`) plus one small Python helper that creates a virtual pointer through
`/dev/uinput`. Tesseract is optional and enables OCR.

## Requirements

| Component | Why | Ship with Omarchy? |
| --- | --- | --- |
| Hyprland with `hyprctl` | Windows, monitors, focus, launch, cursor warp | yes |
| `grim` | Screenshots | yes |
| `wtype` | Text and key input | yes |
| `wl-copy` / `wl-paste` | Clipboard and typing fallback | install `wl-clipboard` |
| `python3` | Virtual pointer helper | yes |
| `/dev/uinput` write access | Pointer buttons, scrolling, modifiers | needs a udev rule, see below |
| `tesseract` | Optional OCR on screenshots | optional |

The Host process normally needs `HYPRLAND_INSTANCE_SIGNATURE` and `WAYLAND_DISPLAY`.
When they are missing, the plugin discovers the running Hyprland session from the
compositor process or the runtime directory, so a Host started by a service manager
inside the graphical session can still work.

### Pointer setup

Most Omarchy machines do not grant regular users access to `/dev/uinput`. Add a udev
rule, make sure the module loads at boot, and add your user to the `input` group once:

```sh
sudo tee /etc/udev/rules.d/60-omarchy-computer-use.rules >/dev/null <<'EOF'
KERNEL=="uinput", MODE="0660", GROUP="input", OPTIONS+="static_node=uinput", TAG+="uaccess"
EOF
echo uinput | sudo tee /etc/modules-load.d/omarchy-computer-use.conf >/dev/null
sudo modprobe uinput
sudo usermod -aG input "$USER"
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Log out and back in so the group membership applies, then check:

```sh
grep -q uinput /proc/misc && test -w /dev/uinput && echo "uinput ready"
```

Everything except pointer input keeps working without this step. `omarchy_status`
reports what is available, including detailed uinput checks and setup commands when
something is missing.

## Install

From the Harness plugins page choose **Add plugin** and point it at this directory, or
install the directory from a shell:

```sh
dsh plugin --profile web add /path/to/deepseek-omarchy-computer-use
```

Restart DSH when the page asks for it. The plugin appears as *Omarchy computer use* in
the plugin list with an icon and a detail page. Reload the page once after updating so
the Client indicator picks up the new `client.js`.

## Tools

| Tool | Purpose |
| --- | --- |
| `omarchy_status` | Session, monitors, active window, pointer, backends (including OCR), consent state, audit path and uinput diagnostics |
| `omarchy_windows` | Visible windows with address, class, title, geometry, workspace, monitor; monitors and pointer |
| `omarchy_screenshot` | Capture active window, one window, monitor, screen or region; PNG/JPEG, automatic downscale, optional OCR, coordinate mapping |
| `omarchy_focus_window` | Focus a window by address, class, title or pid; verifies focus moved |
| `omarchy_close_window` | Focus, verify and close a window |
| `omarchy_launch` | Start a command through Hyprland, optionally wait for a **new** matching window |
| `omarchy_wait_for_window` | Wait for a window by id/class/title/pid; reports actual elapsed wait |
| `omarchy_move` | Move the pointer using Hyprland's cursor dispatcher or relative feedback |
| `omarchy_click` | Click, double click or hold a button at a point, with optional modifiers |
| `omarchy_scroll` | Scroll by wheel steps at a point, with optional modifiers |
| `omarchy_drag` | Drag from one point to another, with optional modifiers |
| `omarchy_type` | Type literal text, optionally pressing Return; clipboard-paste fallback when wtype fails |
| `omarchy_keys` | Press a chord such as `CTRL+SHIFT+T` |
| `omarchy_clipboard` | Read or replace the clipboard |
| `omarchy_audit` | Recent consent decisions, actions, read-only observations and errors |

Screenshots are returned as an image attachment when the active model accepts images,
together with a mapping that converts image pixels back into desktop coordinates. The
agent clicks with `space: "image"` using pixels from that screenshot, so the model never
has to reason about DPI scaling or where a window happens to be. Large captures are
downscaled by default to a 1920 px longest side; the mapping reflects the returned image.

Set `ocr: true` on `omarchy_screenshot` to run Tesseract and get extracted text plus
image-pixel line boxes. Combined with `space: "image"` this gives non-vision models a
usable fallback. Typing falls back to clipboard paste (through the virtual keyboard)
when `wtype` fails before typing any characters; the previous clipboard text is restored.

## Commands

| Command | Effect |
| --- | --- |
| `/cu status` | State, consent mode, grants, activity, last action, screenshot mapping and audit path |
| `/cu stop [all]` | Stop computer use for this session, or every session, cancelling in-flight input immediately |
| `/cu resume [all]` | Allow computer use again for this session or every live session |
| `/cu revoke <class\|all>` | Withdraw consent for one application or everything |
| `/cu audit [count]` | Print recent audit records |

When desktop grants exist or tools have run, the composer dock shows a **Desktop control
active** indicator with a **Stop** button. The button issues `/cu stop all`, stops every
session and interrupts any active pointer helper process so held buttons are released.

## Consent

By default (`consentMode: ask`) the first capture or input for an application asks in
chat through the Harness approval card. A grant lasts for the live session. Refusals
are remembered for that session and audited. `allowedApps` in the configuration
pre-grants application classes for every session.

`consentMode: allow` removes the prompt entirely. Use it only on a machine where the
agent is trusted and you understand that a session can then act on any application.

## Configuration

The bundle row in the profile patch accepts the following. The plugin exports a
validated `Config` schema, so unknown keys and invalid values are rejected at activation.

```yaml
- insert:
    - id: omarchy-computer-use
      name: deepseek-omarchy-computer-use
      config:
        consentMode: ask             # ask | allow
        captureBackend: grim         # only grim
        pointerBackend: uinput       # uinput | none
        audit: true
        auditMaxBytes: 5242880       # rotate audit.jsonl beyond ~5 MiB
        launchEnabled: true
        allowedApps: []
        maxClickHoldMs: 5000
        dragDurationMs: 400
        screenshotFormat: png        # png | jpeg
        maxScreenshotDimension: 1920 # 0 disables downscaling
        screenshotMaxFiles: 40
        screenshotTtlMinutes: 1440   # 0 disables TTL cleanup
```

`pointerBackend: none` keeps screenshots, windows, keyboard and clipboard working on
hosts without `/dev/uinput` access. `consentMode`, pointer and screenshot settings are
reported by `omarchy_status`.

## Audit and privacy

Every consent decision, desktop action, read-only observation and failed tool is
appended to `$DSH_HOME/omarchy-computer-use/audit.jsonl` (file mode 0600, directory
0700). The log is rotated to `audit.jsonl.1` when it exceeds `auditMaxBytes`, and
`/cu audit` / `omarchy_audit` read the tail without loading the whole file. The audit
records actions and targets, never typed text or clipboard contents. Setting
`audit: false` suppresses new audit records everywhere, including consent and command
records.

Screenshots are stored temporarily under `$DSH_HOME/omarchy-computer-use/shots`
(directory 0700, files 0600), pruned to the newest `screenshotMaxFiles` and to
`screenshotTtlMinutes`, and removed when their session is disposed. Captures spanning
monitors with gaps reject image coordinates in the gaps instead of clicking through.

## Security notes

- The virtual pointer is an ordinary `uinput` device; any program running as your user
  could create one. The consent gate is a guardrail, not a sandbox.
- Desktop actions are serialized across sessions with a global lock and focus is
  verified before typing, key chords, closing or pasting.
- Desktop input cannot be undone. Closing applications, sending messages, purchases and
  deletions are the agent's responsibility to confirm first; the bundled guidance tells
  it to ask.
- Remote browser sessions do not move your local pointer: this plugin acts on the
  machine that runs the Harness Host.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout, local installation into
a profile and pull request expectations. Run the checks from the repository root:

```sh
node --test tests/
python3 -m py_compile scripts/uinput-helper.py
```

The tool surface is built from `lib/tools.js`; `lib/hyprland.js` owns IPC and session
discovery, `lib/uinput.js` and `scripts/uinput-helper.py` own the pointer helper
lifecycle, `lib/ocr.js` owns optional OCR, `lib/capture.js` owns screenshots and
retention, and `lib/consent.js` owns approvals. `client.js` renders the Web indicator.

## License

MIT.
