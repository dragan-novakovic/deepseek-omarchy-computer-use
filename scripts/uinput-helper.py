#!/usr/bin/env python3
"""Virtual pointer for DeepSeek Harness computer use on Hyprland.

Creates one uinput mouse and injects relative motion, buttons, wheel and drag
events, positioning the pointer absolutely through a feedback loop against
`hyprctl cursorpos`. Speaks newline-delimited JSON on stdin/stdout so the Host
plugin can keep one device alive for a whole session.
"""
import fcntl
import json
import os
import re
import signal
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
        os.write(self.fd, EVENT.pack(0, 0, type_, code, value))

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
        finally:
            os.close(self.fd)


def cursor_pos():
    try:
        out = subprocess.run(
            ["hyprctl", "cursorpos"], capture_output=True, text=True, timeout=4
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.match(r"(-?\d+)\s*,\s*(-?\d+)", out.strip())
    return (int(match.group(1)), int(match.group(2))) if match else None


def move_to(device, tx, ty, timeout=6.0):
    deadline = time.monotonic() + timeout
    last = cursor_pos()
    if last is None:
        raise RuntimeError("hyprctl cursorpos is unavailable; is this a Hyprland session?")
    step = 12
    stalls = 0
    iterations = 0
    while time.monotonic() < deadline and iterations < 500:
        dx = tx - last[0]
        dy = ty - last[1]
        if abs(dx) <= 2 and abs(dy) <= 2:
            return {"ok": True, "x": last[0], "y": last[1], "iterations": iterations}
        # Let the pointer velocity decay so libinput applies no acceleration to
        # the next small step; this keeps absolute positioning within a pixel.
        time.sleep(0.012)
        sx = max(-step, min(step, dx))
        sy = max(-step, min(step, dy))
        device.move(sx, sy)
        time.sleep(0.002)
        new = cursor_pos()
        iterations += 1
        if new is None:
            raise RuntimeError("hyprctl cursorpos stopped responding")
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
    return {"ok": False, "x": position[0], "y": position[1], "iterations": iterations, "reason": "timeout"}


def handle(device, request):
    op = request.get("op")
    if op == "ping":
        position = cursor_pos()
        return {"ok": True, "pointer": position}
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
        count = int(request.get("count", 1))
        hold_ms = int(request.get("holdMs", 0))
        for index in range(count):
            device.button(button, True)
            if hold_ms > 0:
                time.sleep(hold_ms / 1000)
            device.button(button, False)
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
        device.button(button, True)
        try:
            x0, y0 = start["x"], start["y"]
            x1, y1 = int(request["toX"]), int(request["toY"])
            for index in range(1, steps + 1):
                px = round(x0 + (x1 - x0) * index / steps)
                py = round(y0 + (y1 - y0) * index / steps)
                current = cursor_pos()
                if current is None:
                    break
                device.move(px - current[0], py - current[1])
                time.sleep(duration / 1000 / steps)
        finally:
            device.button(button, False)
        return {"ok": True, "pointer": cursor_pos()}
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
    finally:
        device.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
