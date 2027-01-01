"""Shared input for the private, single-output Sway seat."""
import os
import socket
import struct
import time


# Headless Sway has no physical mouse. Without a pointer on the seat, Wayland
# clients never receive the clicks injected by swaymsg. Keep a virtual pointer
# attached for the caller's lifetime, using the compositor's private socket.
def virtual_pointer(with_keyboard=False):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(3)
    sock.connect(os.path.join(os.environ["XDG_RUNTIME_DIR"], os.environ["WAYLAND_DISPLAY"]))

    def send(obj, opcode, payload):
        sock.sendall(struct.pack("=II", obj, ((len(payload) + 8) << 16) | opcode) + payload)

    # wl_display.get_registry and sync. Object IDs are local to this connection.
    send(1, 1, struct.pack("=I", 2))
    send(1, 0, struct.pack("=I", 3))
    interfaces = {}
    with sock.makefile("rb") as events:
        while True:
            obj, header = struct.unpack("=II", events.read(8))
            size, opcode = header >> 16, header & 0xffff
            if size < 8:
                raise RuntimeError("Invalid Wayland message")
            data = events.read(size - 8)
            if obj == 3:
                break
            if obj == 2 and opcode == 0:
                _, length = struct.unpack_from("=II", data)
                interfaces[data[8:7 + length]] = data[:-4]
    send(2, 0, interfaces[b"zwlr_virtual_pointer_manager_v1"] + struct.pack("=II", 1, 4))
    send(4, 0, struct.pack("=II", 0, 5))
    if with_keyboard:
        send(2, 0, interfaces[b"wl_seat"] + struct.pack("=II", 1, 6))
        send(2, 0, interfaces[b"zwp_virtual_keyboard_manager_v1"] + struct.pack("=II", 1, 7))
        keyboard(sock, send)
    time.sleep(.025)
    return sock, send


def pointer_event(send, data):
    # One virtual pointer frame avoids launching three swaymsg processes per
    # wheel event. Send absolute coordinates before the axis to target the app.
    now = int(time.monotonic() * 1000) & 0xffffffff
    send(5, 1, struct.pack("=IIIII", now, data["x"], data["y"], 1280, 800))
    if data["action"] == "scroll":
        send(5, 4, b"")  # commit focus before scrolling
        distance = data.get("distance", 100) * (1 if data["button"] == 5 else -1)
        send(5, 5, struct.pack("=I", 1))  # finger source
        # Chromium maps ten Wayland axis units to 120 CSS pixels.
        send(5, 3, struct.pack("=IIi", now, 0, round(distance * 256 / 12)))  # vertical, 24.8 fixed
    send(5, 4, b"")  # frame


# wtype assigns arbitrary physical keys, so Chromium can interpret punctuation
# as Backspace. Map printable ASCII to a US keyboard and use real Shift events.
KEYS = {}
for first, plain, shifted in [
    (2, "1234567890-=", "!@#$%^&*()_+"),
    (16, "qwertyuiop[]", "QWERTYUIOP{}"),
    (30, "asdfghjkl;'\x60", 'ASDFGHJKL:"~'),
    (43, "\\zxcvbnm,./", "|ZXCVBNM<>?"),
    (57, " ", ""),
]:
    for offset, char in enumerate(plain):
        KEYS[char] = (first + offset, 0)
    for offset, char in enumerate(shifted):
        KEYS[char] = (first + offset, 1)


def type_text(send, text):
    if any(c not in KEYS for c in text):
        # Keep literal non-ASCII text on stdin and out of process arguments.
        import subprocess
        import itertools
        for ascii_keys, chars in itertools.groupby(text, lambda c: c in KEYS):
            part = "".join(chars)
            if ascii_keys:
                type_text(send, part)
            else:
                subprocess.run(["wtype", "-s", "25", "-", "-s", "25"],
                               input=part.encode(), timeout=4, check=True)
        return
    for char in text:
        code, shift = KEYS[char]
        if shift:
            send(8, 2, struct.pack("=IIII", 1, 0, 0, 0))
        for pressed in (1, 0):
            now = int(time.monotonic() * 1000) & 0xffffffff
            send(8, 1, struct.pack("=III", now, code, pressed))
        if shift:
            send(8, 2, struct.pack("=IIII", 0, 0, 0, 0))
        time.sleep(.003)


def keyboard(sock, send):
    # Sway resolves these includes using the installed xkeyboard-config data.
    keymap = b'''xkb_keymap {
        xkb_keycodes { include "evdev+aliases(qwerty)" };
        xkb_types { include "complete" };
        xkb_compatibility { include "complete" };
        xkb_symbols { include "pc+us" };
    };\0'''
    send(7, 0, struct.pack("=II", 6, 8))
    fd = os.memfd_create("desktop-keymap")
    try:
        os.write(fd, keymap)
        socket.send_fds(sock, [struct.pack("=IIII", 8, 16 << 16, 1, len(keymap))], [fd])
    finally:
        os.close(fd)
