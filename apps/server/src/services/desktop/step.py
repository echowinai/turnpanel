"""One member-scoped observation or action. The job harness chooses each step."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pointer import pointer_event, virtual_pointer, type_text


def stop(reason):
    print(json.dumps({"error": reason}))
    raise SystemExit()


try:
    import gi
    gi.require_version("Atspi", "2.0")
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import Atspi, GdkPixbuf, GLib
except (ImportError, ValueError):
    stop("Run Prepare desktop in Runtime to update the desktop packages.")


def run(*args):
    return subprocess.check_output(args, timeout=3)


def windows():
    def visit(node):
        if node.get("app_id") and node.get("foreign_toplevel_identifier"):
            rect, client = node["rect"], node["window_rect"]
            yield dict(id=node["id"], app=node["app_id"], title=node["name"] or "",
                       focused=node["focused"] and node["visible"], pid=node["pid"],
                       handle=node["foreign_toplevel_identifier"],
                       x=rect["x"] + client["x"], y=rect["y"] + client["y"],
                       width=client["width"], height=client["height"])
        for child in node["nodes"] + node["floating_nodes"]:
            yield from visit(child)

    return sorted(visit(json.loads(run("swaymsg", "-rt", "get_tree"))),
                  key=lambda w: not w["focused"])[:64]


def focused(items):
    return next((w for w in items if w["focused"]), None)


def guard(window):
    if not window or focused(windows()) != window:
        stop("Focus or window geometry changed. Observe again.")


def controls(window):
    # Accessibility is best effort. Never read field values or return a frame
    # containing a detectable password field.
    Atspi.set_timeout(60, 60)
    deadline = time.monotonic() + .25
    found, masks = [], []
    try:
        desktop = Atspi.get_desktop(0)
        for i in range(min(64, desktop.get_child_count())):
            app = desktop.get_child_at_index(i)
            if not app or app.get_process_id() != window["pid"]:
                continue
            pending = [app]
            for _ in range(600):
                if not pending or time.monotonic() >= deadline:
                    break
                item = pending.pop()
                if not item:
                    continue
                states = item.get_state_set()
                role = item.get_role_name()
                if states.contains(Atspi.StateType.SHOWING) or states.contains(Atspi.StateType.FOCUSED):
                    if item.get_role() == Atspi.Role.PASSWORD_TEXT:
                        # Omit the entire subtree, including accessible names and text.
                        # If geometry is unavailable, obscure the image but keep
                        # keyboard navigation and window switching available.
                        try:
                            bounds = item.get_extents(Atspi.CoordType.WINDOW)
                        except (GLib.Error, AttributeError, TypeError):
                            bounds = None
                        masks.append(protected_box(window, bounds))
                        continue
                    if len(found) < 120 and role in {"push button", "button", "link", "entry", "text",
                            "combo box", "menu item", "toggle button", "page tab", "check box", "radio button"}:
                        bounds = item.get_extents(Atspi.CoordType.WINDOW)
                        if (bounds and 0 <= bounds.x < window["width"] and 0 <= bounds.y < window["height"]
                                and bounds.width > 0 and bounds.height > 0):
                            found.append(dict(role=role, name=(item.get_name() or "")[:180],
                                              box=[bounds.x, bounds.y, bounds.width, bounds.height]))
                pending.extend(item.get_child_at_index(j)
                               for j in reversed(range(min(item.get_child_count(), 128))))
    except (GLib.Error, AttributeError, TypeError):
        pass
    return found, masks


def protected_box(window, bounds):
    width, height = window["width"], window["height"]
    if bounds and bounds.width > 0 and bounds.height > 0:
        # Pad the field to cover rounding and clip to the visible client.
        left, top = max(0, bounds.x - 8), max(0, bounds.y - 8)
        right = min(width, bounds.x + bounds.width + 8)
        bottom = min(height, bounds.y + bounds.height + 8)
        if left < right and top < bottom:
            return left, top, right - left, bottom - top
    return 0, 0, width, height


def pixels(*target):
    raw = run("grim", *target, "-t", "ppm", "-")
    loader = GdkPixbuf.PixbufLoader.new_with_type("pnm")
    loader.write(raw)
    loader.close()
    return loader.get_pixbuf()


def capture(window, masks, *, observing=False):
    pix = pixels("-T", window["handle"])
    size = window["width"], window["height"]
    if (pix.get_width(), pix.get_height()) != size:
        # Chromium can include an invisible shadow and exceed a narrow tile's
        # minimum width. Use only the visible client area for pixel coordinates.
        x, y = window["x"], window["y"]
        width, height = size
        if x < 0 or y < 0 or x + width > 1280 or y + height > 800:
            stop("Window extends outside the desktop. Move it into view.")
        # A title can settle while the app processes a key. Retry only the
        # observation. Never replay an input when the window changes.
        if observing and focused(windows()) != window:
            return None
        if not observing:
            guard(window)
        pix = pixels("-g", f"{x},{y} {width}x{height}")
        if (pix.get_width(), pix.get_height()) != size:
            stop("Window resized. Observe again.")
    # Mask before producing either the model image or the verification thumbnail.
    for box in masks:
        pix.new_subpixbuf(*box).fill(0x242936ff)
    small = pix.scale_simple(128, 80, GdkPixbuf.InterpType.BILINEAR)
    return pix, small.get_pixels()


def verify(window, old, now, request):
    # Ignore tiny changes like a blinking caret. Reject a changed layout
    # anywhere, or a smaller change at the proposed click target.
    if len(old) != len(now):
        stop("Observe the window again.")
    changed = {i // 3 for i, (a, b) in enumerate(zip(old, now)) if abs(a - b) > 24}
    if len(changed) > 128 * 80 * .06:
        stop("Window content changed. Observe again.")
    if "x" in request:
        x, y = request["x"], request["y"]
        if not (0 <= x < window["width"] and 0 <= y < window["height"]):
            stop("Choose a point inside the window.")
        tx, ty = x * 128 // window["width"], y * 80 // window["height"]
        if sum(abs(p % 128 - tx) <= 4 and abs(p // 128 - ty) <= 4 for p in changed) >= 5:
            stop("Click target changed. Observe again.")


def act(request, previous, send):
    action = request["action"]
    if action == "launch":
        if request["app"] == "browser" and not Path("/usr/bin/chromium").is_file():
            stop("Install the optional browser set first.")
        command = {"files": "thunar /work", "terminal": "foot", "browser": "turnpanel-desktop browser"}
        run("swaymsg", "exec", command[request["app"]])
        time.sleep(.55)
        return
    items = windows()
    if action == "focus":
        target = next((w for w in items if w["id"] == request["window"]), None)
        if not target or previous["handles"].get(str(target["id"])) != target["handle"]:
            stop("Window unavailable. Observe again.")
        run("swaymsg", f'[con_id={target["id"]}] focus')
        return
    window = focused(items)
    if not window or window != previous.get("window"):
        stop("Window changed. Observe again.")
    _, masks = controls(window)
    verify(window, base64.b64decode(previous["thumb"]), capture(window, masks)[1], request)
    guard(window)
    if action == "type":
        type_text(send, request["text"])
    elif action == "key":
        *mods, key = request["key"].split("+")
        run("wtype", "-s", "25", *(["-M", mods[0]] if mods else []), "-k", key, "-s", "25")
    elif action in ("click", "right", "double", "scroll"):
        x = window["x"] + request.get("x", window["width"] // 2)
        y = window["y"] + request.get("y", window["height"] // 2)
        if not (0 <= x < 1280 and 0 <= y < 800):
            stop("Point outside the desktop. Observe again.")
        run("swaymsg", "seat", "-", "cursor", "set", str(x), str(y))
        guard(window)
        if action == "scroll":
            pointer_event(send, dict(action="scroll", x=x, y=y, distance=window["height"] * .65,
                                     button=4 if request["direction"] == "up" else 5))
        else:
            button = "button3" if action == "right" else "button1"
            for _ in range(2 if action == "double" else 1):
                guard(window)
                run("swaymsg", "seat", "-", "cursor", "press", button,
                    ";", "seat", "-", "cursor", "release", button)
    else:
        stop("Unsupported input.")


def main():
    session = json.loads(Path(os.environ["SWAYSOCK"]).with_name("session.json").read_text())
    if session["wayland_display"] != os.environ["WAYLAND_DISPLAY"] or session["swaysock"] != os.environ["SWAYSOCK"]:
        stop("Desktop changed. Observe again.")
    request = json.loads(sys.stdin.readline())
    if request["action"] != "observe":
        previous = request["previous"]
        if previous["session"] != session["started_at"]:
            stop("Desktop restarted. Observe again.")
        pointer, send = virtual_pointer(request["action"] == "type")
        with pointer:
            act(request, previous, send)
            time.sleep(.30 if request["action"] == "scroll" else .18)
    for _ in range(3):
        if observe(session):
            return
    stop("Window is still changing. Observe again.")


def observe(session):
    items = windows()
    state = dict(session=session["started_at"], handles={w["id"]: w["handle"] for w in items})
    result = dict(state=state, controls=[], windows=[
        dict(id=w["id"], app=w["app"][:120], title=w["title"][:180], focused=w["focused"]) for w in items])
    current = focused(items)
    if current:
        result["controls"], masks = controls(current)
        frame = capture(current, masks, observing=True)
        if frame is None:
            return False
        image, thumb = frame
        if focused(windows()) != current:
            return False
        state.update(window=current, thumb=base64.b64encode(thumb).decode())
        _, encoded = image.save_to_bufferv("jpeg", ["quality"], ["84"])
        result.update(jpeg=base64.b64encode(encoded).decode(), width=current["width"], height=current["height"])
    print(json.dumps(result))
    return True


try:
    main()
except Exception:
    stop("Desktop input or capture interrupted. Check the desktop and observe before retrying.")
