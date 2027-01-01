"""Private desktop viewer. Commands and images stay on the member process pipes."""
import base64
import fcntl
import json
import os
from pathlib import Path
import select
import subprocess
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
from pointer import pointer_event, type_text, virtual_pointer


def run(*args, **kwargs):
    return subprocess.check_output(args, timeout=4, **kwargs)


def cursor(*args):
    run("swaymsg", "seat", "-", "cursor", *args)


def close_target(x, y):
    # A layer-shell menu can cover a window decoration without appearing in the tree.
    with (Path(os.environ["XDG_RUNTIME_DIR"]) / "apps.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return None
    # Decorations are relative to the parent. Window rectangles are absolute.
    # Check floating windows first and never click through their content.
    # A background tab shows its title and close mark but none of its content.
    def hit(node, origin, tab=False):
        rect = node["rect"]
        tabs = node["layout"] == "tabbed" and any(
            c.get("visible") and not c["fullscreen_mode"] for c in node["nodes"])
        for child in reversed(node["nodes"] + node["floating_nodes"]):
            result = hit(child, rect, tabs)
            if result is not None:
                return result
        if not node.get("app_id") or not (node.get("visible") or tab):
            return None
        if (node["visible"] and rect["x"] <= x < rect["x"] + rect["width"] and
                rect["y"] <= y < rect["y"] + rect["height"]):
            return False
        deco = node["deco_rect"]
        dx = x - origin["x"] - deco["x"]
        dy = y - origin["y"] - deco["y"]
        if 0 <= dx < deco["width"] and 0 <= dy < deco["height"]:
            # Tabs draw the mark for every window, including those with their own header.
            if (node["border"] == "normal" or tab) and not node["fullscreen_mode"] and dx >= deco["width"] - 34:
                return node["id"]
            return False
        return None

    tree = json.loads(run("swaymsg", "-r", "-t", "get_tree"))
    return hit(tree, tree["rect"])


def shortcut(key, shift=False):
    args = ["-M", "ctrl"]
    if shift:
        args += ["-M", "shift"]
    run("wtype", "-s", "25", *args, "-k", key, "-s", "25")


def clipboard(data):
    def terminal(node):
        if node.get("focused"):
            return node.get("app_id") in ("foot", "footclient")
        return any(terminal(child) for child in node["nodes"] + node["floating_nodes"])

    in_terminal = terminal(json.loads(run("swaymsg", "-rt", "get_tree")))
    action = data["action"]
    if action == "paste":
        # Let the Wayland owner serve the selection after this command exits.
        # Its output must never inherit the viewer's frame pipe.
        subprocess.run(["wl-copy", "--type", "text/plain;charset=utf-8"],
                       input=data["text"].encode(), stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=True, timeout=2)
        shortcut("v", in_terminal or data["plain"])
        return dict(status="pasted")
    if in_terminal and (action == "cut" or not data["terminalCopy"]):
        shortcut("x" if action == "cut" else "c")
        return dict(status="interrupt")

    # A one-shot watch distinguishes copying identical text from a shortcut
    # that did nothing. Ignore the existing selection, including an empty one.
    with subprocess.Popen(["wl-paste", "-n", "-t", "text", "-w", "printf", "."],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as watch:
        def changed():
            return select.select([watch.stdout], [], [], 0.8)[0] and os.read(watch.stdout.fileno(), 1) == b"."
        try:
            if not changed():
                return dict(status="failed")
            shortcut("x" if action == "cut" else "c", in_terminal)
            if not changed():
                return dict(status="empty")
        finally:
            watch.kill()

    limit = data["limit"]
    with subprocess.Popen(["wl-paste", "-n", "-t", "text"], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as paste:
        try:
            raw = run("head", "-c", str(limit + 1), stdin=paste.stdout)
        finally:
            paste.kill()
    if len(raw) > limit:
        return dict(status="tooLarge")
    if not raw or b"\0" in raw:
        return dict(status="empty")
    return dict(status="copied", text=raw.decode("utf-8"))


def main(send):
    held = set()
    closing = None
    print("browser" if Path("/usr/bin/chromium").is_file() else "ready", flush=True)
    try:
        for line in sys.stdin:
            data = json.loads(line)
            action = data["action"]
            if action == "frame":
                image = run("grim", "-t", "jpeg", "-q", "78", "-o", "HEADLESS-1", "-")
                print(base64.b64encode(image).decode("ascii"), flush=True)
            elif action in ("copy", "cut", "paste"):
                try:
                    reply = clipboard(data)
                except (OSError, subprocess.SubprocessError, ValueError):
                    reply = dict(status="failed")
                print(json.dumps(dict(id=data["id"], **reply)), flush=True)
            elif action == "browser":
                run("swaymsg", "exec", "turnpanel-desktop browser")
            elif action == "text":
                type_text(send, data["text"])
            elif action == "key":
                args = [arg for mod in data["mods"] for arg in ("-M", mod)]
                run("wtype", "-s", "25", *args, "-k", data["key"], "-s", "25")
            elif action in ("move", "scroll"):
                pointer_event(send, data)
            elif action == "release":
                for button in held:
                    cursor("release", button)
                held.clear()
                closing = None
            else:
                cursor("set", str(data["x"]), str(data["y"]))
                button = "button" + str(data["button"])
                if button == "button1" and action == "down":
                    closing = close_target(data["x"], data["y"])
                    if closing:
                        continue
                if button == "button1" and action == "up" and closing:
                    if closing == close_target(data["x"], data["y"]):
                        # The client may exit between the tree query and this request.
                        subprocess.run(["swaymsg", "-q", f"[con_id={closing}] kill"], timeout=4)
                    closing = None
                    continue
                if action == "down":
                    cursor("press", button)
                    held.add(button)
                if action == "up":
                    cursor("release", button)
                    held.discard(button)
    finally:
        for button in held:
            cursor("release", button)


pointer, send = virtual_pointer(with_keyboard=True)
with pointer:
    main(send)
