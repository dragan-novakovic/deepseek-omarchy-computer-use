# Omarchy computer use for DeepSeek Harness

Give a DeepSeek Harness agent eyes and hands on an Omarchy/Hyprland desktop: capture
windows, find and focus them, drive the pointer and keyboard, read and write the
clipboard, and keep every action in an audit log. The agent asks for consent per
application and can be stopped with a slash command.

This is a Host-only bundle: it adds tools to every session in the profile. No
dependencies, no build step, no native compilation; it uses the programs already on
an Omarchy installation (`hyprctl`, `grim`, `wtype`, `wl-clipboard`) plus one small
Python helper that creates a virtual pointer through `/dev/uinput`.

## Requirements

| Component | Why | Ship with Omarchy? |
| --- | --- | --- |
| Hyprland with `hyprctl` | Windows, monitors, focus, launch | yes |
| `grim` | Screenshots | yes |
| `wtype` | Text and key input | yes |
| `wl-copy` / `wl-paste` | Clipboard | install `wl-clipboard` |
| `python3` | Virtual pointer helper | yes |
| `/dev/uinput` write access | Pointer and buttons | needs a udev rule, see below |

The host process must run inside the Hyprland session (`HYPRLAND_INSTANCE_SIGNATURE`
and `WAYLAND_DISPLAY` set). Starting `dsh web` from a terminal in the session is enough.

### Pointer setup

Most Omarchy machines do not grant regular users access to `/dev/uinput`. Add a udev
rule and your user to the `input` group once:

```sh
sudo tee /etc/udev/rules.d/60-omarchy-computer-use.rules >/dev/null <<'EOF'
KERNEL=="uinput", MODE="0660", GROUP="input", OPTIONS+="static_node=uinput"
EOF
sudo usermod -aG input "$USER"
sudo modprobe uinput
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Log out and back in so the group membership applies, then check:

```sh
grep -q uinput /proc/misc && test -w /dev/uinput && echo "uinput ready"
```

Everything except pointer input keeps working without this step. `omarchy_status`
reports what is available.

## Install

From the Harness plugins page choose **Add plugin** and point it at this directory, or
install the directory from a shell:

```sh
dsh plugin --profile web add /path/to/deepseek-omarchy-computer-use
```

Restart DSH when the page asks for it. The plugin appears as *Omarchy computer use* in
the plugin list with an icon and a detail page.

## Tools

| Tool | Purpose |
| --- | --- |
| `omarchy_status` | Session, monitors, active window, pointer, backends, consent state |
| `omarchy_windows` | Visible windows with address, class, title, geometry, workspace |
| `omarchy_screenshot` | Capture active window, one window, monitor, screen or region |
| `omarchy_focus_window` | Focus a window by address, class, title or pid |
| `omarchy_close_window` | Focus and close a window |
| `omarchy_launch` | Start a command through Hyprland, optionally wait for its window |
| `omarchy_wait_for_window` | Wait for a window to appear |
| `omarchy_move` | Move the pointer |
| `omarchy_click` | Click, double click or hold a button at a point |
| `omarchy_scroll` | Scroll by wheel steps at a point |
| `omarchy_drag` | Drag from one point to another |
| `omarchy_type` | Type literal text, optionally pressing Return |
| `omarchy_keys` | Press a chord such as `CTRL+SHIFT+T` |
| `omarchy_clipboard` | Read or replace the clipboard |
| `omarchy_audit` | Recent consent decisions and actions |

Screenshots are returned as an image attachment when the active model accepts images,
together with a mapping that converts image pixels back into desktop coordinates. The
agent clicks with `space: "image"` using pixels from that screenshot, so the model never
has to reason about DPI scaling or where a window happens to be.

## Commands

| Command | Effect |
| --- | --- |
| `/cu status` | State, grants, last action, screenshot mapping |
| `/cu stop` | Stop computer use for this session immediately |
| `/cu resume` | Allow it again |
| `/cu revoke <class\|all>` | Withdraw consent for one application or everything |
| `/cu audit [count]` | Print recent audit records |

## Consent

By default (`consentMode: ask`) the first capture or input for an application asks in
chat through the Harness approval card. A grant lasts for the live session. Refusals
are remembered for that session and audited. `allowedApps` in the configuration
pre-grants application classes for every session.

`consentMode: allow` removes the prompt entirely. Use it only on a machine where the
agent is trusted and you understand that a session can then act on any application.

## Configuration

The bundle row in the profile patch accepts:

```yaml
- insert:
    - id: omarchy-computer-use
      name: deepseek-omarchy-computer-use
      config:
        consentMode: ask        # ask | allow
        captureBackend: grim
        pointerBackend: uinput  # uinput | none
        audit: true
        launchEnabled: true
        allowedApps: []
        maxClickHoldMs: 5000
        dragDurationMs: 400
```

`pointerBackend: none` keeps screenshots, windows, keyboard and clipboard working on
hosts without `/dev/uinput` access.

## Audit and privacy

Every consent decision and desktop action is appended to
`$DSH_HOME/omarchy-computer-use/audit.jsonl` (mode 0600). The audit records actions and
targets, never typed text or clipboard contents. Screenshots are kept temporarily under
`$DSH_HOME/omarchy-computer-use/shots` and pruned to the newest 40 files.

## Security notes

- The virtual pointer is an ordinary `uinput` device; any program running as your user
  could create one. The consent gate is a guardrail, not a sandbox.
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

The tool surface is built from `lib/tools.js`; `lib/hyprland.js` owns IPC, `lib/uinput.js`
owns the pointer helper lifecycle, and `lib/consent.js` owns approvals.

## License

MIT.
