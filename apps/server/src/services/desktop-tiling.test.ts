import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Runs the shipped profile in its own headless Sway, with a private runtime folder and no live desktop.
const profile = fileURLToPath(new URL("./desktop", import.meta.url));
const available = ["sway", "swaymsg", "foot", "python3"].every(
  (name) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0,
);

interface Node {
  id: number;
  app_id?: string;
  type: string;
  layout: string;
  focused: boolean;
  visible?: boolean;
  fullscreen_mode?: number;
  rect: { x: number; y: number; width: number; height: number };
  deco_rect: { x: number; y: number; width: number; height: number };
  nodes: Node[];
  floating_nodes: Node[];
}

class Desktop {
  readonly dir = mkdtempSync(join(tmpdir(), "tp-tiling-"));
  readonly children: ChildProcess[] = [];
  env: NodeJS.ProcessEnv = {
    HOME: this.dir,
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    XDG_RUNTIME_DIR: this.dir,
    SWAYSOCK: join(this.dir, "sway.sock"),
    WLR_BACKENDS: "headless",
    WLR_RENDERER: "pixman",
    WLR_LIBINPUT_NO_DEVICES: "1",
  };
  spawn(command: string, args: string[]) {
    const child = spawn(command, args, { env: this.env, stdio: ["pipe", "pipe", "ignore"] });
    this.children.push(child);
    return child;
  }
  async start() {
    // A bar would need the desktop's bus. An exclusive zone has the same effect on tiles.
    const config = readFileSync(join(profile, "sway.conf"), "utf8")
      .replace(/^exec waybar.*$/m, "")
      .replaceAll("@profile@", profile);
    writeFileSync(join(this.dir, "sway.conf"), `${config}\ngaps bottom 38\n`);
    this.spawn("sway", ["-c", join(this.dir, "sway.conf")]);
    await until(() => readdirSync(this.dir).some((f) => /^wayland-\d+$/.test(f)) && this.tree().nodes.length);
    const display = readdirSync(this.dir).find((f) => /^wayland-\d+$/.test(f));
    this.env = { ...this.env, WAYLAND_DISPLAY: display };
  }
  msg(...args: string[]) {
    return execFileSync("swaymsg", args, { env: this.env, encoding: "utf8" });
  }
  tree(): Node {
    try {
      return JSON.parse(this.msg("-rt", "get_tree"));
    } catch {
      return { nodes: [], floating_nodes: [] } as unknown as Node;
    }
  }
  windows(node = this.tree()): Node[] {
    return [
      ...(node.app_id ? [node] : []),
      ...[...node.nodes, ...node.floating_nodes].flatMap((n) => this.windows(n)),
    ];
  }
  window(app: string) {
    const found = this.windows().find((n) => n.app_id === app);
    if (!found) throw new Error(`No window ${app}`);
    return found;
  }
  launch(...apps: string[]) {
    for (const app of apps) this.spawn("foot", ["-a", app, "sleep", "600"]);
  }
  async open(...apps: string[]) {
    for (const app of apps) {
      this.launch(app);
      await until(() => this.windows().some((n) => n.app_id === app));
      await this.settle();
    }
  }
  async close(app: string) {
    this.msg(`[app_id="^${app}$"] kill`);
    await until(() => !this.windows().some((n) => n.app_id === app));
    await this.settle();
  }
  /** Waits until the layout stays the same for a few reads. */
  async settle() {
    let before = "";
    let same = 0;
    await until(() => {
      const now = JSON.stringify(this.windows().map((n) => [n.id, n.rect, n.deco_rect, n.focused]));
      same = now === before ? same + 1 : 0;
      before = now;
      return same >= 4;
    });
  }
  /** Each tile as x, y, width and height, title bar included. Tabs share one tile. */
  tiles(): Record<string, number[]> {
    return Object.fromEntries(
      this.windows()
        .filter((n) => n.type === "con")
        .map(({ app_id, rect, deco_rect: deco }) => [
          app_id ?? "",
          [rect.x, rect.y - deco.height, rect.width, rect.height + deco.height],
        ]),
    );
  }
  focused() {
    return this.windows().find((n) => n.focused)?.app_id;
  }
  stop() {
    for (const child of this.children.reverse()) child.kill("SIGKILL");
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function until(check: () => unknown, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for the desktop");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

describe("one desktop profile", () => {
  it("offers no workspace indicator, binding or scrolling", () => {
    for (const file of ["sway.conf", "bar.json", "bar.css"]) {
      const code = readFileSync(join(profile, file), "utf8").replace(/^#.*$/gm, "");
      expect(code, file).not.toMatch(/workspace|scratchpad/i);
    }
    const bar = JSON.parse(readFileSync(join(profile, "bar.json"), "utf8"));
    expect(bar["modules-right"]).toEqual(["clock"]);
  });

  it("installs every profile file that Sway starts from", () => {
    const installer = readFileSync(new URL("../compose/services.ts", import.meta.url), "utf8");
    const config = readFileSync(join(profile, "sway.conf"), "utf8");
    const used = [...config.matchAll(/@profile@\/([\w.-]+)/g)].map((m) => m[1]);
    expect(used).toContain("tiling.py");
    for (const file of used) expect(installer).toContain(`"${file}"`);
  });
});

describe.skipIf(!available)("golden ratio tiling", { timeout: 60_000 }, () => {
  let desktop: Desktop;
  const start = async () => {
    desktop = new Desktop();
    await desktop.start();
    return desktop;
  };
  afterEach(() => desktop.stop());

  it("splits along the longer side, keeps later windows usable and reflows on close", async () => {
    const d = await start();
    await d.open("a");
    expect(d.tiles()).toEqual({ a: [0, 0, 1280, 762] });
    await d.open("b");
    expect(d.tiles()).toEqual({ a: [0, 0, 791, 762], b: [791, 0, 489, 762] });
    await d.open("c");
    expect(d.tiles()).toEqual({ a: [0, 0, 791, 762], b: [791, 0, 489, 471], c: [791, 471, 489, 291] });
    expect(d.focused()).toBe("c");

    // The focused tile is too small to split again, so the largest one makes room.
    await d.open("d");
    expect(d.tiles()).toMatchObject({ a: [0, 0, 489, 762], d: [489, 0, 302, 762] });
    await d.open("e", "f", "g", "h");
    const tiles = d.tiles();
    for (const [, , width = 0, height = 0] of Object.values(tiles)) {
      expect(width).toBeGreaterThanOrEqual(300);
      expect(height).toBeGreaterThanOrEqual(200);
    }
    // Six tiles fit. The rest share one of them as tabs, with the new window in front.
    expect(new Set(Object.values(tiles).map(String)).size).toBe(6);
    expect(tiles.g).toEqual(tiles.h);
    expect(d.windows().filter((n) => n.visible)).toHaveLength(6);
    expect(d.focused()).toBe("h");

    // A closed tile makes room for the tabs without moving the keyboard.
    d.msg('[app_id="^a$"] focus');
    await d.close("b");
    await d.close("c");
    expect(d.windows().every((n) => n.visible)).toBe(true);
    expect(d.focused()).toBe("a");
    for (const app of ["d", "e", "f", "g"]) await d.close(app);
    expect(
      Object.values(d.tiles())
        .map((t) => t[2])
        .sort(),
    ).toEqual([489, 791]);
    await d.close("a");
    expect(d.tiles()).toEqual({ h: [0, 0, 1280, 762] });
  });

  it("turns a stacked pair sideways when it inherits a wide space", async () => {
    const d = await start();
    await d.open("a", "b", "c");
    await d.close("a");
    expect(d.tiles()).toEqual({ b: [0, 0, 791, 762], c: [791, 0, 489, 762] });
  });

  it("gives windows that open together exact golden tiles", async () => {
    const d = await start();
    d.launch("a", "b", "c", "d", "e", "f");
    await until(() => d.windows().length === 6);
    await d.settle();
    // Sway numbers windows as they open, so the newest one has the keyboard.
    const windows = d.windows();
    expect(windows.find((n) => n.focused)?.id).toBe(Math.max(...windows.map((n) => n.id)));
    const sides = [1280, 791, 489, 302, 762, 471, 291];
    const tiles = Object.values(d.tiles());
    for (const [, , width = 0, height = 0] of tiles) {
      expect(sides).toContain(width);
      expect(sides).toContain(height);
    }
    expect(tiles.reduce((sum, [, , w = 0, h = 0]) => sum + w * h, 0)).toBe(1280 * 762);
  });

  it("keeps a manual size, floating dialogs and fullscreen out of the arrangement", async () => {
    const d = await start();
    await d.open("a", "b", "c");
    d.msg('[app_id="^a$"] resize set width 900 px');
    await d.close("c");
    expect(d.tiles()).toEqual({ a: [0, 0, 900, 762], b: [900, 0, 380, 762] });

    d.msg('for_window [app_id="^dialog$"] floating enable');
    await d.open("dialog");
    expect(d.window("dialog").type).toBe("floating_con");
    expect(d.tiles()).toEqual({ a: [0, 0, 900, 762], b: [900, 0, 380, 762] });
    expect(d.focused()).toBe("dialog");
    await d.close("b");
    expect(d.focused()).toBe("dialog");
    await d.close("dialog");
    expect(d.tiles()).toEqual({ a: [0, 0, 1280, 762] });
    expect(d.focused()).toBe("a");

    d.msg('[app_id="^a$"] fullscreen enable');
    await d.open("b", "c");
    expect(d.window("a")).toMatchObject({ focused: true, rect: { x: 0, y: 0, width: 1280, height: 800 } });
    d.msg('[app_id="^a$"] fullscreen disable');
    await d.settle();
    const tiles = d.tiles();
    expect(tiles.a).toEqual([0, 0, 489, 762]);
    expect(Object.values(tiles).reduce((sum, [, , w = 0, h = 0]) => sum + w * h, 0)).toBe(1280 * 762);
    expect(d.focused()).toBe("a");
  });

  it("closes a tile or a background tab from its own close mark only", async () => {
    const d = await start();
    // This app ID draws its own header, but a tab still needs the shared mark.
    await d.open("a", "b", "c", "d", "e", "f", "org.gnome.Calculator", "h");
    const viewer = d.spawn("python3", ["-I", "-B", join(profile, "view.py")]);
    await new Promise((resolve) => viewer.stdout?.once("data", resolve));
    const click = (x: number, y: number) => {
      for (const action of ["down", "up"])
        viewer.stdin?.write(`${JSON.stringify({ action, x, y, button: 1 })}\n`);
    };
    const mark = (app: string) => {
      const { rect, deco_rect: deco } = d.window(app);
      const tab = d.windows().filter((n) => String(n.rect.x) + n.rect.y === String(rect.x) + rect.y);
      // A tab's offset is relative to the shared tile. A tile's is relative to its parent.
      return [(tab.length > 1 ? rect.x + deco.x : rect.x) + deco.width - 17, rect.y - 15] as const;
    };
    const tab = d.window("org.gnome.Calculator");
    expect(tab.visible).toBe(false);
    const [x, y] = mark("org.gnome.Calculator");
    click(x - 40, y);
    await until(() => d.window("org.gnome.Calculator").visible);
    expect(d.windows()).toHaveLength(8);
    d.msg('[app_id="^h$"] focus');
    await d.settle();
    click(x, y);
    await until(() => !d.windows().some((n) => n.app_id === "org.gnome.Calculator"));
    await d.settle();
    click(...mark("a"));
    await until(() => !d.windows().some((n) => n.app_id === "a"));
    await d.settle();
    expect(
      d
        .windows()
        .map((n) => n.app_id)
        .sort(),
    ).toEqual(["b", "c", "d", "e", "f", "h"]);
    expect(d.windows().every((n) => n.visible)).toBe(true);
  });
});
