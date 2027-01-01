"""Golden ratio tiling for the one desktop. Sway owns the tree; this only arranges it."""
import json
import os
import socket
import struct

# A new tile takes the smaller golden part of the tile it splits.
MINOR = (3 - 5 ** .5) / 2
# Smaller tiles hide controls. Further windows share one tabbed tile instead.
MIN_WIDTH, MIN_HEIGHT = 300, 200
TABS = ("tabbed", "stacked")
MARK = "_turnpanel_tile"


def longer(box):
    return "splith" if box[2] >= box[3] else "splitv"


def minor(box):
    return round(max(box[2:]) * MINOR)


def fits(box):
    return minor(box) >= (MIN_WIDTH if longer(box) == "splith" else MIN_HEIGHT)


def walk(node):
    yield node
    for child in node["nodes"]:
        yield from walk(child)


def everything(workspace):
    return [*walk(workspace), *workspace["floating_nodes"]]


def focus_of(workspace):
    return next((n["id"] for n in everything(workspace) if n["focused"]), None)


def leaves(node):
    return [n["id"] for n in walk(node) if n["type"] == "con" and not n["nodes"]]


def windows(workspace):
    return {*leaves(workspace), *(n["id"] for n in workspace["floating_nodes"])}


class Layout:
    """Boxes the placed windows would have if windows still waiting for a tile were absent."""

    def __init__(self, workspace, placed, fresh):
        self.tiles, self.pairs, self.groups, self.lone = {}, [], [], []
        self.placed, self.fresh = placed, fresh
        rect = workspace["rect"]
        self.visit(workspace, (rect["x"], rect["y"], rect["width"], rect["height"]))
        self.current = self.recent(workspace)

    def has(self, node):
        return any(i in self.placed for i in leaves(node))

    def recent(self, node):
        """The placed window focused last, following Sway's own focus order."""
        if not node["nodes"]:
            return node["id"]
        children = {c["id"]: c for c in node["nodes"] if self.has(c)}
        for i in (*node["focus"], *children):
            if i in children:
                return self.recent(children[i])
        return None

    def visit(self, node, box):
        if not node["nodes"]:
            if node["id"] in self.placed:
                self.tiles[node["id"]] = box
            return
        if node["type"] == "con" and len(node["nodes"]) == 1:
            self.lone.append(node["nodes"][0]["id"])
        children = [c for c in node["nodes"] if self.has(c)]
        if node["layout"] in TABS and len(children) > 1:
            self.groups.append((node, box))
            return
        x, y, width, height = box
        wide = node["layout"] != "splitv"
        side = "width" if wide else "height"
        sizes = [c["rect"][side] + (0 if wide else c["deco_rect"]["height"]) for c in children]
        if len(children) == 2:
            first, second = (set(leaves(c)) for c in children)
            # Sway still shares space with waiting windows, so a new pair has no usable size yet.
            fresh = any(new in second and old in first for new, old in self.fresh.items())
            if fresh:
                sizes = [1 - MINOR, MINOR]
            self.pairs.append((node, box, children, fresh))
        start, total, done = (x if wide else y), (width if wide else height), 0
        for child, size in zip(children, sizes):
            # Cumulative rounding keeps neighbouring edges together.
            near = round(total * done / max(1, sum(sizes)))
            done += size
            far = round(total * done / max(1, sum(sizes)))
            self.visit(child, (start + near, y, far - near, height) if wide
                       else (x, start + near, width, far - near))


class Tiler:
    def __init__(self, tree, command):
        self.tree, self.command, self.placed = tree, command, set()
        # New pairs, as second window to first, that still need their golden sizes.
        self.fresh = {}
        self.seen = set()

    def look(self):
        """The one workspace, or None while a window fills the screen or nothing is open."""
        workspaces = [w for o in self.tree()["nodes"] if o["name"] != "__i3" for w in o["nodes"]]
        workspace = next((w for w in workspaces if w["nodes"]), None)
        if not workspace:
            self.placed.clear()
            return None
        # Rearranging behind a fullscreen window would use its size. Wait until it leaves.
        if any(n["fullscreen_mode"] for n in everything(workspace) if n["type"] != "workspace"):
            self.seen = windows(workspace)  # They opened behind it, without the keyboard.
            return None
        return workspace

    def layout(self, workspace):
        return Layout(workspace, self.placed, self.fresh)

    def on(self, node, *commands):
        self.command("; ".join(f"[con_id={node}] {c}" for c in commands))

    def arrange(self):
        """Give every new window a tile and let the rest use space that closed windows left."""
        workspace = self.look()
        if not workspace:
            return
        focused = self.keyboard(workspace, focus_of(workspace))
        if self.placed - set(leaves(workspace)):
            self.placed &= set(leaves(workspace))
            self.turn()
        # Every pass places a window, opens a tabbed tile that now has room or sizes new pairs.
        for _ in range(256):
            workspace = self.look()
            if not workspace:
                return
            layout = self.layout(workspace)
            boxes = [*layout.tiles.values(), *(box for _, box in layout.groups)]
            if layout.groups and any(map(fits, boxes)):
                self.untab(layout)
                continue
            waiting = self.waiting(workspace)
            if waiting:
                self.place(waiting[0], layout)
                continue
            self.flatten()
            if not self.fresh:
                break
            self.size()
        workspace = self.look()
        if workspace:
            focused = self.keyboard(workspace, focused)
            if focused and focus_of(workspace) != focused:
                self.on(focused, "focus")

    def keyboard(self, workspace, current):
        """Moving tiles can shift focus. It belongs to the newest window, or stays where it was."""
        new = windows(workspace) - self.seen
        self.seen = windows(workspace)
        return max(new, default=current)

    def waiting(self, workspace):
        return [i for i in leaves(workspace) if i not in self.placed]

    def place(self, window, layout):
        self.placed.add(window)
        if layout.current is None:
            return
        if layout.groups:
            self.join(window, layout.groups[0][0]["nodes"][-1]["id"])
            return
        target = layout.current
        if not fits(layout.tiles[target]):
            roomy = [i for i, box in layout.tiles.items() if fits(box)]
            if not roomy:
                self.on(target, "split horizontal", "layout tabbed")
                self.join(window, target)
                return
            target = max(roomy, key=lambda i: layout.tiles[i][2] * layout.tiles[i][3])
        box = layout.tiles[target]
        self.on(target, "split horizontal" if longer(box) == "splith" else "split vertical")
        self.join(window, target)
        self.fresh[window] = target

    def join(self, window, target):
        if window != target:
            self.command(f"[con_id={target}] mark --add {MARK}; "
                         f"[con_id={window}] move container to mark {MARK}; unmark {MARK}")

    def size(self):
        workspace = self.look()
        if not workspace:
            return
        # Outer pairs come first, so each size applies inside its final parent.
        for node, box, children, fresh in self.layout(workspace).pairs:
            if fresh:
                side = ("width", box[2]) if node["layout"] == "splith" else ("height", box[3])
                self.on(children[1]["id"], f"resize set {side[0]} {round(side[1] * MINOR)} px")
        # A window that opened meanwhile took space from a pair. Size again once it has a tile.
        workspace = self.look()
        if workspace and not self.waiting(workspace):
            self.fresh.clear()

    def untab(self, layout):
        """Keep the visible tab in its tile and give the others tiles of their own."""
        group, _ = layout.groups[0]
        keep = layout.recent(group)
        self.placed -= set(leaves(group)) - {keep}
        self.on(keep, "layout splith")

    def turn(self):
        """Split each remaining pair along its longer side again after a tile closed."""
        self.flatten()
        for _ in range(len(self.placed)):
            workspace = self.look()
            pairs = self.layout(workspace).pairs if workspace else []
            turned = next(((box, *children) for node, box, children, _ in pairs
                           if node["layout"] != longer(box)), None)
            if not turned:
                return
            box, first, second = turned
            self.on(first["id"], f"layout {longer(box)}")
            self.fresh[leaves(second)[0]] = leaves(first)[0]

    def flatten(self):
        """Drop split containers that hold a single child, so the tree never grows stale levels."""
        for _ in range(64):
            workspace = self.look()
            lone = self.layout(workspace).lone if workspace else []
            if not lone:
                return
            self.on(lone[0], "split none")


class Ipc:
    """Sway's socket protocol, without a dependency the desktop packages would need."""

    def __init__(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(os.environ["SWAYSOCK"])
        self.reader = self.sock.makefile("rb")

    def read(self):
        header = self.reader.read(14)
        if len(header) < 14:
            raise SystemExit(0)  # The desktop stopped.
        _, size, _ = struct.unpack("=6sII", header)
        return json.loads(self.reader.read(size))

    def ask(self, kind, text=""):
        body = text.encode()
        self.sock.sendall(struct.pack("=6sII", b"i3-ipc", len(body), kind) + body)
        return self.read()


def main():
    requests, events = Ipc(), Ipc()
    events.ask(2, '["window"]')
    # A window may close between reading the tree and a command. The next event corrects it.
    tiler = Tiler(lambda: requests.ask(4), lambda text: requests.ask(0, text))
    tiler.arrange()
    while True:
        if events.read()["change"] in ("new", "close", "floating", "fullscreen_mode", "move"):
            tiler.arrange()


if __name__ == "__main__":
    main()
