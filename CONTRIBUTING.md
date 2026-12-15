# Contributing

The plugin runs from source: no dependencies and no build step. [README.md](README.md)
explains what it does and how to set it up; [docs/DETAIL.md](docs/DETAIL.md) is the
detail page shown in the DSH plugin list.

## Repository layout

| Path | Purpose |
| --- | --- |
| `index.js` | DSH bundle entry point: registers the `omarchy_*` tools, the prompt guidance, the `/cu` command and per-session state. |
| `lib/` | Implementation behind the tools: `tools.js` is the tool surface, `hyprland.js` owns Hyprland IPC, `uinput.js` the pointer-helper lifecycle, `consent.js` approvals and `audit.js` the audit log, with capture, coordinates, keyboard, clipboard, image and exec helpers alongside. |
| `scripts/uinput-helper.py` | Python helper that creates the virtual pointer and injects pointer, button, wheel and drag events. |
| `tests/` | `node:test` suites: `unit.test.js` for the pure helpers and config, `commands.test.js` for the `/cu` command. |
| `docs/DETAIL.md` | Long-form detail page for the plugin, referenced by `locale/en.json`. |

`locale/en.json`, `icon.svg` and `cordis.patch.yml` carry the plugin metadata, icon and
bundled configuration.

## Checks

Node.js 22 or newer (`engines` in `package.json`) and Python 3 are required. Run both
checks from the repository root before opening a pull request:

```sh
node --test tests/
python3 -m py_compile scripts/uinput-helper.py
```

The Node suite runs without a Hyprland session. The Python check only compiles the
helper, so it needs neither `/dev/uinput` access nor a running desktop.

## Try it in a profile

Install this checkout into a profile as a linked package, so edits are picked up without
reinstalling:

```sh
dsh plugin --profile web add link:$PWD
```

Run it from the repository root and replace `web` with the profile you use. Restart DSH
when the profile asks for it; the plugin then appears as *Omarchy computer use*. Manual
testing needs a Hyprland session, as described in the README.

## Pull requests

- Keep a change focused.
- A behavior change needs a test under `tests/`; a documentation-only change does not.
- Describe the user-visible outcome and the checks you ran in the pull request.
- A person merges every pull request.
