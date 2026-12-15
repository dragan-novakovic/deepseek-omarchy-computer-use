#!/usr/bin/env python3
"""Virtual pointer for DeepSeek Harness computer use on Hyprland.

Creates one uinput mouse/keyboard device and injects buttons, wheel, modifier
keys and drags. Absolute positioning prefers Hyprland's own cursor-move
dispatcher over a fast UNIX socket, falling back to a relative-motion feedback
loop. Speaks newline-delimited JSON on stdin/stdout so the Host plugin can keep
one device alive for a whole session.
"""
import contextlib
import fcntl
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import time

UINPUT = "/dev/uinput"
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502

EV_SYN = 0
EV_KEY = 1
EV_REL = 2

REL_X = 0
REL_Y = 1
REL_HWHEEL = 6
REL_WHEEL = 8

BUTTONS = {"left": 0x110, "right": 0x111, "middle": 0x112}
MODIFIER_KEYS = {"ctrl": 29, "shift": 42, "alt": 56, "super": 125, "altgr": 100}
LETTER_KEYS = {
    "a": 30, "b": 48, "c": 46, "d": 32, "e": 18, "f": 33, "g": 34, "h": 35,
    "i": 23, "j": 36, "k": 37, "l": 38, "m": 50, "n": 49, "o": 24, "p": 25,
    "q": 16, "r": 19, "s": 31, "t": 20, "u": 22, "v": 47, "w": 17, "x": 45,
    "y": 21, "z": 44,
}
NAMED_KEYS = {
    "return": 28, "enter": 28, "tab": 15, "escape": 1, "esc": 1, "space": 57,
    "backspace": 14, "delete": 111, "home": 102, "end": 107, "pageup": 104,
    "pagedown": 109, "up": 103, "down": 108, "left": 105, "right": 106,
}
TAP_KEYS = {**LETTER_KEYS, **NAMED_KEYS}

EVENT = struct.Struct("<qqHHi")
SYN = EVENT.pack(0, 0, EV_SYN, 0, 0)


class Device:
    def __init__(self):
        try:
            self.fd = os.open(UINPUT, os.O_WRONLY | os.O_NONBLOCK)
        except OSError as error:
            raise RuntimeError(
                f"cannot open {UINPUT}: {error}. Install a udev rule granting your user "
                "rw access to /dev/uinput, for example an omarchy-computer-use.rules file "
                "with KERNEL==\"uinput\", MODE=\"0660\", GROUP=\"input\" and add your user "
                "to the input group."
            ) from error
        self.alive = True
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_KEY)
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_REL)
        for code in BUTTONS.values():
            fcntl.ioctl(self.fd, UI_SET_KEYBIT, code)
        for code in set(MODIFIER_KEYS.values()) | set(TAP_KEYS.values()):
            fcntl.ioctl(self.fd, UI_SET_KEYBIT, code)
        for code in (REL_X, REL_Y, REL_WHEEL, REL_HWHEEL):
            fcntl.ioctl(self.fd, UI_SET_RELBIT, code)
        name = b"omarchy-computer-use virtual pointer"
        user_dev = struct.pack("80sHHHHI", name, 0x03, 0x1234, 0x5678, 1, 0) + struct.pack(
            "256i", *([0] * 256)
        )
        os.write(self.fd, user_dev)
        fcntl.ioctl(self.fd, UI_DEV_CREATE)
        time.sleep(0.15)

    def emit(self, type_, code, value):
        if not self.alive:
            raise RuntimeError("virtual pointer device is closed")
        try:
            os.write(self.fd, EVENT.pack(0, 0, type_, code, value))
        except OSError:
            self.alive = False
            raise

    def sync(self):
        os.write(self.fd, SYN)

    def move(self, dx, dy):
        if dx:
            self.emit(EV_REL, REL_X, int(dx))
        if dy:
            self.emit(EV_REL, REL_Y, int(dy))
        self.sync()

    def button(self, name, pressed):
        self.emit(EV_KEY, BUTTONS[name], 1 if pressed else 0)
        self.sync()

    def key(self, code, pressed):
        self.emit(EV_KEY, code, 1 if pressed else 0)
        self.sync()

    def wheel(self, clicks, horizontal):
        code = REL_HWHEEL if horizontal else REL_WHEEL
        self.emit(EV_REL, code, 1 if clicks > 0 else -1)
        self.sync()

    def close(self):
        if not self.alive:
            return
        self.alive = False
        try:
            fcntl.ioctl(self.fd, UI_DEV_DESTROY)
        except OSError:
            pass
        finally:
            try:
                os.close(self.fd)
            except OSError:
                pass


def hypr_socket_path():
    signature = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    if not signature:
        return None
    runtime = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    for base in (f"{runtime}/hypr/{signature}", f"/tmp/hypr/{signature}"):
        for name in (".socket.sock", ".hyprland.sock"):
            path = os.path.join(base, name)
            if os.path.exists(path):
                return path
    return None


def hypr_command(command, timeout=4.0):
    """Send one Hyprland IPC request; returns its text or None on failure."""
    path = hypr_socket_path()
    if path:
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(timeout)
                sock.connect(path)
                sock.sendall(command.encode())
                chunks = []
                while True:
                    data = sock.recv(4096)
                    if not data:
                        break
                    chunks.append(data)
            return b"".join(chunks).decode("utf-8", "replace")
        except OSError:
            pass
    parts = command.split(" ", 1)
    if parts[0] == "cursorpos":
        argv = ["hyprctl", "cursorpos"]
    elif parts[0] == "dispatch" and len(parts) == 2:
        argv = ["hyprctl", "dispatch", parts[1]]
    else:
        return None
    try:
        result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        return (result.stdout or "") + (result.stderr or "")
    except (OSError, subprocess.SubprocessError):
        return None


def cursor_pos():
    raw = hypr_command("cursorpos")
    if raw is None:
        return None
    match = re.match(r"\s*(-?\d+)\s*,\s*(-?\d+)", raw)
    return (int(match.group(1)), int(match.group(2))) if match else None


def warp_to(tx, ty):
    """Ask Hyprland to move the pointer directly. Returns whether the request was accepted."""
    response = hypr_command(f"dispatch hl.dsp.cursor.move({{ x = {int(tx)}, y = {int(ty)} }})")
    if response is None:
        return False
    text = response.strip()
    if not text or text.startswith("ok"):
        return True
    return False


def move_to(device, tx, ty, timeout=6.0):
    last = cursor_pos()
    if last is None:
        raise RuntimeError("Hyprland cursor position is unavailable; is this a Hyprland session?")
    if last[0] == tx and last[1] == ty:
        return {"ok": True, "x": last[0], "y": last[1], "iterations": 0, "method": "warp"}
    if warp_to(tx, ty):
        new = cursor_pos()
        if new is not None and abs(new[0] - tx) <= 2 and abs(new[1] - ty) <= 2:
            return {"ok": True, "x": new[0], "y": new[1], "iterations": 0, "method": "warp"}
        if new is not None:
            return {
                "ok": False, "x": new[0], "y": new[1], "iterations": 0, "method": "warp",
                "reason": "target is outside the monitor layout",
            }

    # Fallback for Hyprland dispatchers without cursor.move: relative motion
    # corrected against the real pointer position.
    deadline = time.monotonic() + timeout
    last = cursor_pos()
    if last is None:
        raise RuntimeError("Hyprland cursor position is unavailable; is this a Hyprland session?")
    step = 12
    stalls = 0
    iterations = 0
    while time.monotonic() < deadline and iterations < 500:
        dx = tx - last[0]
        dy = ty - last[1]
        if abs(dx) <= 2 and abs(dy) <= 2:
            return {"ok": True, "x": last[0], "y": last[1], "iterations": iterations, "method": "relative"}
        time.sleep(0.008)
        sx = max(-step, min(step, dx))
        sy = max(-step, min(step, dy))
        device.move(sx, sy)
        time.sleep(0.002)
        new = cursor_pos()
        iterations += 1
        if new is None:
            raise RuntimeError("Hyprland cursor position stopped responding")
        if new == last:
            stalls += 1
            if stalls >= 4:
                step = min(step * 2, 80)
            if stalls >= 12:
                return {
                    "ok": False,
                    "x": new[0],
                    "y": new[1],
                    "iterations": iterations,
                    "method": "relative",
                    "reason": "pointer did not move; the target is outside the monitor layout",
                }
        else:
            stalls = 0
            moved_x = new[0] - last[0]
            if dx != 0 and moved_x != 0 and (moved_x > 0) != (dx > 0):
                step = max(3, step // 2)
            elif abs(dx) > 400:
                step = min(24, step + 1)
            last = new
    position = cursor_pos() or last
    return {"ok": False, "x": position[0], "y": position[1], "iterations": iterations, "method": "relative", "reason": "timeout"}


def modifier_codes(modifiers):
    codes = []
    for name in modifiers or []:
        key = str(name).lower()
        if key not in MODIFIER_KEYS:
            raise RuntimeError(f"unknown modifier {name!r}")
        codes.append(MODIFIER_KEYS[key])
    return codes


@contextlib.contextmanager
def held(device, key_codes):
    pressed = []
    try:
        for code in key_codes:
            device.key(code, True)
            pressed.append(code)
            time.sleep(0.01)
        yield
    finally:
        for code in reversed(pressed):
            try:
                device.key(code, False)
            except Exception:  # noqa: BLE001 - best-effort release
                pass


def safe_release_button(device, button):
    try:
        device.button(button, False)
    except Exception:  # noqa: BLE001 - device may already be gone
        pass


def handle(device, request):
    op = request.get("op")
    if op == "ping":
        return {"ok": True, "pointer": cursor_pos()}
    if op == "moveTo":
        return move_to(device, int(request["x"]), int(request["y"]))
    if op == "moveBy":
        device.move(int(request["dx"]), int(request["dy"]))
        return {"ok": True}
    if op == "click":
        result = move_to(device, int(request["x"]), int(request["y"]))
        if not result["ok"]:
            return result
        button = request.get("button", "left")
        if button not in BUTTONS:
            raise RuntimeError(f"unknown mouse button {button!r}")
        count = max(1, min(3, int(request.get("count", 1))))
        hold_ms = int(request.get("holdMs", 0))
        mods = modifier_codes(request.get("modifiers"))
        with held(device, mods):
            for index in range(count):
                device.button(button, True)
                try:
                    if hold_ms > 0:
                        time.sleep(hold_ms / 1000)
                finally:
                    safe_release_button(device, button)
                if index + 1 < count:
                    time.sleep(0.08)
        time.sleep(0.05)
        return {"ok": True, "pointer": cursor_pos(), "count": count}
    if op == "scroll":
        result = move_to(device, int(request["x"]), int(request["y"]))
        if not result["ok"]:
            return result
        clicks = int(request.get("clicks", 3))
        horizontal = bool(request.get("horizontal", False))
        mods = modifier_codes(request.get("modifiers"))
        with held(device, mods):
            for _ in range(abs(clicks)):
                device.wheel(1 if clicks > 0 else -1, horizontal)
                time.sleep(0.015)
        return {"ok": True, "pointer": cursor_pos(), "clicks": abs(clicks)}
    if op == "drag":
        button = request.get("button", "left")
        if button not in BUTTONS:
            raise RuntimeError(f"unknown mouse button {button!r}")
        start = move_to(device, int(request["fromX"]), int(request["fromY"]))
        if not start["ok"]:
            return start
        duration = max(50, int(request.get("durationMs", 400)))
        steps = max(8, min(120, duration // 10))
        x1, y1 = int(request["toX"]), int(request["toY"])
        mods = modifier_codes(request.get("modifiers"))
        with held(device, mods):
            device.button(button, True)
            try:
                x0, y0 = start["x"], start["y"]
                for index in range(1, steps + 1):
                    px = round(x0 + (x1 - x0) * index / steps)
                    py = round(y0 + (y1 - y0) * index / steps)
                    current = cursor_pos()
                    if current is None:
                        raise RuntimeError("Hyprland cursor position stopped responding")
                    device.move(px - current[0], py - current[1])
                    time.sleep(duration / 1000 / steps)
                # Correct any residual acceleration error while the button is held.
                for _ in range(16):
                    current = cursor_pos()
                    if current is None:
                        break
                    dx, dy = x1 - current[0], y1 - current[1]
                    if abs(dx) <= 1 and abs(dy) <= 1:
                        break
                    device.move(max(-40, min(40, dx)), max(-40, min(40, dy)))
                    time.sleep(0.01)
            finally:
                safe_release_button(device, button)
        return {"ok": True, "pointer": cursor_pos()}
    if op == "tap":
        key_name = str(request.get("key", "")).lower()
        if key_name not in TAP_KEYS:
            raise RuntimeError(f"unknown key {request.get('key')!r}")
        mods = modifier_codes(request.get("modifiers"))
        with held(device, mods):
            device.key(TAP_KEYS[key_name], True)
            time.sleep(0.02)
            device.key(TAP_KEYS[key_name], False)
        return {"ok": True}
    raise RuntimeError(f"unknown operation {op!r}")


def main():
    try:
        device = Device()
    except Exception as error:  # noqa: BLE001 - report startup failure to the Host
        print(json.dumps({"ready": False, "error": str(error)}), flush=True)
        return 1
    print(json.dumps({"ready": True, "device": "omarchy-computer-use virtual pointer"}), flush=True)

    def shutdown(*_):
        device.close()
        sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    alive = True
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            request_id = None
            try:
                request = json.loads(line)
                request_id = request.get("id")
                if request.get("op") == "quit":
                    break
                result = handle(device, request)
                print(json.dumps({"id": request_id, "result": result}), flush=True)
            except Exception as error:  # noqa: BLE001 - per-request failure
                print(json.dumps({"id": request_id, "error": str(error)}), flush=True)
            if not device.alive:
                alive = False
                break
    finally:
        device.close()
    return 0 if alive else 1


if __name__ == "__main__":
    sys.exit(main())
