// Opt-in integration test on Linux. Run in a delegated cgroup with a disposable data directory.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeLiveFrame } from "@turnpanel/api/browser-live";
import { loadServerConfig } from "@turnpanel/config";
import { WebSocket } from "ws";
import { FakeHarness } from "../dist/testing/fake-harness.js";
import { startOwnerServer, waitFor } from "../dist/testing/owner-server.js";

const [image, helper, gvproxy, mode] = process.argv.slice(2);
assert(
  image &&
    helper &&
    gvproxy &&
    ["open", "offline", "benchmark", "agents", "desktop", "folders"].includes(mode),
  "expected rootfs.tar.gz sandbox gvproxy open|offline|benchmark|agents|desktop|folders",
);
assert(process.platform === "linux" && process.getuid() !== 0, "use an unprivileged Linux account");
const dir = mkdtempSync("/var/tmp/tp-check-");
console.log("Disposable data:", dir);
const env = {
  TURNPANEL_DATA_DIR: dir,
  TURNPANEL_SANDBOX_BINARY: resolve(helper),
  TURNPANEL_GVPROXY_BINARY: resolve(gvproxy),
  TURNPANEL_BASE_IMAGE: resolve(image),
  TURNPANEL_CLUSTER_LISTEN: "127.0.0.1:0",
  TURNPANEL_BROWSER_DOWNLOAD: "off",
};
const config = loadServerConfig({ env, platform: "linux", home: dir });
const fake = new FakeHarness("pi");
const owner = await startOwnerServer({
  dataDir: dir,
  server: { config, ...(mode === "desktop" ? { adapters: () => new Map([["pi", fake]]) } : {}) },
});
let id;
const tool = async (name, input = {}) => {
  const result = await owner.tool(name, input, id);
  assert.equal(result.status, 200, `${name} ${JSON.stringify(result.body).slice(0, 300)}`);
  return result.body;
};
async function benchmark() {
  const ids = [];
  const read = (file) => readFileSync(file, "utf8").trim();
  const group = join("/sys/fs/cgroup", read("/proc/self/cgroup").split("::")[1], "..");
  const sample = () => {
    const rss = Number(read(join(group, "memory.current")));
    const file = Number(/^file (\d+)/m.exec(read(join(group, "memory.stat")))[1]);
    const disk = Number(
      execFileSync(resolve(helper), ["userns", "--", "du", "-sx", "-B1", dir], { encoding: "utf8" }).split(
        "\t",
      )[0],
    );
    return { memoryBytes: rss, fileCacheBytes: file, diskBytes: disk };
  };
  try {
    console.log(JSON.stringify({ spaces: 0, ...sample() }));
    for (const count of [1, 5, 20]) {
      const times = [];
      while (ids.length < count) {
        id = undefined;
        const start = performance.now();
        const space = await tool("spaces.create", {
          name: `Lab ${ids.length + 1}`,
          networkPolicy: { mode: "offline" },
        });
        id = space.id;
        ids.push(id);
        assert.equal(space.sandbox, "container");
        assert.equal((await tool("terminal.run", { command: "printf ready" })).output, "ready");
        times.push(Math.round(performance.now() - start));
      }
      for (id of ids) assert.equal((await tool("terminal.run", { command: "printf ready" })).output, "ready");
      console.log(JSON.stringify({ spaces: count, createAndExecMs: times, ...sample() }));
    }
  } finally {
    await Promise.allSettled(ids.map((space) => owner.tool("space.stop", {}, space)));
  }
}
try {
  if (mode === "folders") {
    id = (await tool("spaces.create", { name: "Folders", networkPolicy: { mode: "offline" } })).id;
    for (const [mountName, mode] of [
      ["source", "ro"],
      ["result", "rw"],
    ]) {
      await tool("space.folders.add", { hostPath: `/mnt/turnpanel/${mountName}`, mountName, mode });
    }
    const probe = await tool("terminal.run", {
      command:
        "set -eC; test ! -w /mnt/source/proof; test ! -e /mnt/source/../result/proof; cat /mnt/source/proof > /mnt/result/" +
        id +
        "; cat /mnt/result/" +
        id,
    });
    assert.equal(probe.exitCode, 0, probe.output);
    assert.equal(probe.output.trim(), "mac-source");
    console.log("Verified read-only input and writable output", id);
  } else if (mode === "desktop") {
    id = (await tool("spaces.create", { name: "Display", networkPolicy: { mode: "open" } })).id;
    const command = async (command) => {
      const r = await tool("terminal.run", {
        command: `export PATH="$HOME/.local/share/turnpanel/desktop:$PATH"; ${command}`,
      });
      assert.equal(r.exitCode, 0, r.output);
      return r.output.trim();
    };
    await command(
      "! command -v sway && ! command -v chromium && test ! -e /usr/local/bin/turnpanel-desktop && test ! -e ~/.local/share/turnpanel/desktop",
    );
    const profile = join(dir, "spaces", id, "disks", "data", "browser");
    mkdirSync(join(profile, "Default"), { recursive: true });
    writeFileSync(join(profile, "Local State"), "{}");
    writeFileSync(join(profile, "Default", "Bookmarks"), '{"roots":{}}');
    const prep = await tool("desktop.prepare", { importProfile: true });
    assert.equal(prep.profile, "imported");
    await command('test -r "$HOME/.config/chromium/Default/Bookmarks"');
    assert.equal((await tool("desktop.prepare", { importProfile: true })).profile, "claimed");
    console.log(prep);
    assert.equal(prep.status, "approval_required");
    const ref = { id: prep.serviceId };
    const service = async () => (await tool("services.get", ref)).service;
    const draft = await service();
    assert.equal(draft.authorization.state, "pending");
    assert.equal(draft.definition.startOnBoot, false);
    assert.equal((await tool("desktop.prepare")).serviceId, ref.id);
    await tool("services.consent", { ...ref, grant: true, revision: draft.authorization.revision });
    try {
      if ((await service()).desired === "stopped") await tool("services.start", ref);
      for (let i = 0; i < 35; i++) {
        const row = await service();
        if (row.health === "healthy" || row.status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      assert.equal((await service()).health, "healthy");
      await command("! command -v chromium && turnpanel-desktop exec grim /work/preview.png");
      const frame = await tool("files.read", { path: "/work/preview.png" });
      const png = Buffer.from(frame.content, "base64");
      assert.equal(png.readUInt32BE(16), 1280);
      assert.equal(png.readUInt32BE(20), 800);
      writeFileSync(join(dir, "preview.png"), png);
      const optional = await tool("space.env.add", { sets: ["browser"] });
      assert(optional.installed.chromium, optional.error);
      const socket = new WebSocket(`${owner.server.url.replace("http", "ws")}/api/v1/stream`, {
        headers: { cookie: owner.cookie(), origin: owner.server.url },
      });
      try {
        await new Promise((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        });
        const clipboard = new Map();
        let frames = 0,
          videoFrames = 0,
          keys = 0,
          control = false,
          error;
        socket.on("message", (data, binary) => {
          if (binary) {
            const frame = decodeLiveFrame(data);
            if (frame?.sub === "view" && frame.codec === "h264") {
              videoFrames++;
              if (frame.keyframe) keys++;
              send({ action: "ack", seq: frame.seq });
            }
            if (frame?.sub === "view" && frame.codec === "jpeg" && frame.payload[0] === 255) {
              frames++;
            }
          } else {
            const msg = JSON.parse(data.toString());
            if (msg.op === "error") error = msg.message;
            if (msg.op === "event" && msg.event.clipboard) {
              clipboard.set(msg.event.clipboard.id, msg.event.clipboard);
            } else if (msg.op === "event") control = msg.event.control;
          }
        });
        const send = (input) => socket.send(JSON.stringify({ op: "input", sub: "view", input }));
        socket.send(JSON.stringify({ op: "sub", id: "view", topic: `desktop:${id}` }));
        await waitFor(() => error || frames >= 2);
        assert(!error, error);
        send({ action: "video", codec: "h264" });
        await waitFor(() => error || (videoFrames >= 20 && keys >= 2), 8000, "H.264 keyframes");
        assert(!error, error);
        const before = frames;
        send({ action: "video", codec: "jpeg" });
        await waitFor(() => frames >= before + 2, 5000, "JPEG fallback");
        console.log("Desktop H.264 streaming and JPEG fallback passed");
        send({ action: "take" });
        await waitFor(() => control);
        // The panel occupies the bottom 38 pixels of the 1280 × 800 desktop.
        const panelY = 800 - 19;
        // The launcher must stay open for a click.
        send({ action: "down", x: 40, y: panelY, button: 1 });
        send({ action: "up", x: 40, y: panelY, button: 1 });
        const menuOpen = async () => (await command("ps -o comm | grep -x wofi || true")) === "wofi";
        await waitFor(menuOpen);
        const menuFrame = frames;
        await waitFor(() => frames >= menuFrame + 5);
        assert(await menuOpen());
        send({ action: "key", key: "Escape", mods: [] });
        await waitFor(async () => !(await menuOpen()));
        // Launch Foot by clicking Terminal on the desktop bar. A headless seat without
        // a pointer accepts swaymsg commands but the application receives no clicks.
        send({ action: "down", x: 210, y: panelY, button: 1 });
        send({ action: "up", x: 210, y: panelY, button: 1 });
        const terminals = async () => {
          const tree = JSON.parse(await command("turnpanel-desktop exec swaymsg -r -t get_tree"));
          const ids = (node) => (node.app_id === "foot" ? [node.id] : node.nodes.flatMap(ids));
          return ids(tree);
        };
        await waitFor(async () => (await terminals()).length === 1);
        const [first] = await terminals();
        send({ action: "down", x: 210, y: panelY, button: 1 });
        send({ action: "up", x: 210, y: panelY, button: 1 });
        await waitFor(async () => (await terminals()).length === 2);
        // The old left target and a drag off the right target must leave both windows open.
        const clickBar = (down, up) => {
          send({ action: "down", x: down, y: 14, button: 1 });
          send({ action: "up", x: up, y: 14, button: 1 });
        };
        clickBar(14, 14);
        clickBar(773, 830);
        const beforeClose = frames;
        await waitFor(() => frames >= beforeClose + 2);
        assert.equal((await terminals()).length, 2);
        // The first window keeps the golden 791 of 1280 pixels. Focus its neighbor, then close
        // the left tile by its top-right corner.
        await command("turnpanel-desktop exec swaymsg focus right");
        clickBar(773, 773);
        await waitFor(async () => (await terminals()).length === 1);
        assert.notEqual((await terminals())[0], first);
        send({ action: "move", x: 300, y: 240, button: 1 });
        send({ action: "down", x: 300, y: 240, button: 1 });
        send({ action: "up", x: 300, y: 240, button: 1 });
        send({ action: "text", text: "touch /work/desktop-key" });
        send({ action: "key", key: "Return", mods: [] });
        await waitFor(
          async () =>
            error || (await tool("terminal.run", { command: "test -f /work/desktop-key" })).exitCode === 0,
        );
        assert(!error, error);
        send({ action: "down", x: 285, y: panelY, button: 1 });
        send({ action: "up", x: 285, y: panelY, button: 1 });
        await waitFor(
          async () => /chromium/i.test(await command("turnpanel-desktop exec swaymsg -t get_tree")),
          15000,
          "Chromium window",
        );
        const all = (node) => [node, ...node.nodes.flatMap(all)];
        const chromium = all(JSON.parse(await command("turnpanel-desktop exec swaymsg -rt get_tree"))).find(
          (node) => node.app_id === "chromium",
        );
        assert.equal(chromium?.deco_rect.height, 0, "Chromium keeps only its own title bar");
        console.log("Chromium running inside Desktop with its own controls");
        const clip = async (input) => {
          send(input);
          await waitFor(() => error || clipboard.has(input.id), 6000, "desktop clipboard reply");
          assert(!error, error);
          return clipboard.get(input.id);
        };
        const sample = "Fixture café • こんにちは 👋";
        send({ action: "key", key: "l", mods: ["ctrl"] });
        assert.equal((await clip({ action: "paste", id: 1, text: sample, plain: false })).status, "pasted");
        send({ action: "key", key: "a", mods: ["ctrl"] });
        assert.equal((await clip({ action: "copy", id: 2, terminalCopy: true })).text, sample);
        assert.equal((await clip({ action: "cut", id: 3, terminalCopy: false })).text, sample);
        assert.equal((await clip({ action: "copy", id: 4, terminalCopy: true })).status, "empty");
        console.log("Clipboard round trip, cut and empty selection passed");
        send({ action: "release" });
        await waitFor(() => !control);
        console.log("Live desktop, control and keyboard input passed");
      } finally {
        socket.close();
      }
      {
        await command("turnpanel-desktop exec swaymsg '[app_id=foot] focus'");
        const job = await tool("jobs.start", { message: { text: "Check the sandbox desktop." } });
        const jobId = job.id;
        await waitFor(() => fake.sessions.some((s) => s.launch.jobId === jobId && s.sent.length));
        const call = (input, callerId = jobId) =>
          owner.server.registry.call({
            principal: {
              caller: "job",
              origin: "internal",
              personId: job.ownerId,
              jobId: callerId,
              spaces: [id],
            },
            space: id,
            tool: "desktop.step",
            input,
          });
        // Use the same guest network, job credential and MCP route as an installed harness.
        const firstSession = fake.last;
        const launch = firstSession.launch;
        const observe = async () => {
          const probe = await launch.launcher.start({
            user: launch.user,
            cwd: launch.workdir,
            jobId,
            env: { ...launch.env, MCP_URL: launch.mcp.url },
            label: "Desktop test",
            argv: [
              "node",
              "-e",
              "--input-type=module",
              readFileSync(new URL("../../../scripts/desktop-guest-probe.mjs", import.meta.url), "utf8"),
            ],
          });
          const read = async (source) => {
            const bytes = [];
            for await (const b of source) bytes.push(b);
            return Buffer.concat(bytes).toString();
          };
          const [stdout, stderr, exit] = await Promise.all([
            read(probe.stdout),
            read(probe.stderr),
            probe.exited,
          ]);
          assert.equal(exit.code, 0, stderr.slice(-300));
          return JSON.parse(stdout);
        };
        const first = observe();
        first.catch((e) => console.log(e.message));
        let pending;
        await waitFor(
          async () => {
            pending = (await tool("jobs.get", { jobId })).events.find(
              (e) => e.kind === "elicitation.requested" && e.data.server === "desktop",
            );
            return !!pending;
          },
          5000,
          "desktop approval",
        );
        await tool("jobs.respond", {
          jobId,
          requestId: pending.data.elicitationId,
          action: "accept",
          content: { allow: true, rememberForJob: true },
        });
        const seen = await first;
        assert(seen.jpeg && seen.width && seen.height);
        const other = await tool("jobs.start", { message: { text: "Check desktop contention." } });
        await waitFor(() => fake.sessions.some((s) => s.launch.jobId === other.id && s.sent.length));
        await assert.rejects(call({ action: "observe" }, other.id), { code: "conflict" });
        await assert.rejects(call({ action: "release" }, other.id), { code: "conflict" });
        fake.last.reply("Done");
        console.log("A second active job cannot observe or release the first job's desktop");
        const typed = await call({ action: "type", frame: seen.frame, text: " check" });
        assert.notEqual(typed.jpeg, seen.jpeg);
        await assert.rejects(call({ action: "type", frame: seen.frame, text: "duplicate" }), {
          code: "conflict",
        });
        const clicked = await call({ action: "click", frame: typed.frame, x: 70, y: 80 });
        assert(clicked.jpeg);
        const keyed = await call({ action: "key", key: "Escape", frame: clicked.frame });
        assert(keyed.jpeg);
        const files = await call({ action: "launch", app: "files", frame: keyed.frame });
        const terminal = seen.windows.find((w) => w.focused);
        assert(files.windows.some((w) => w.app.toLowerCase().includes("thunar")));
        const focused = await call({ action: "focus", window: terminal.id, frame: files.frame });
        assert.equal(focused.windows.find((w) => w.focused).id, terminal.id);
        const browser = focused.windows.find((w) => w.app.toLowerCase().includes("chromium"));
        const web = await call({ action: "focus", window: browser.id, frame: focused.frame });
        assert(web.jpeg && web.width && web.height);
        await command(
          `echo '<title>Local scroll test</title><body style="height:6000px"><input id="field" oninput="document.title=this.value"><script>window.onscroll=()=>document.title="Scrolled "+scrollY</script>' >/work/fixture.html`,
        );
        const bar = await call({ action: "key", key: "ctrl+l", frame: web.frame });
        const url = await call({ action: "type", text: "file:///work/fixture.html", frame: bar.frame });
        await call({ action: "key", key: "Return", frame: url.frame });
        const page = await call({ action: "observe" });
        assert.match(page.windows.find((w) => w.focused).title, /Local scroll test/);
        const tab = await call({ action: "key", key: "Tab", frame: page.frame });
        const edited = await call({ action: "type", text: "sample", frame: tab.frame });
        assert(edited.windows.some((w) => w.focused && w.title.includes("sample")));
        const scrolled = await call({ action: "scroll", direction: "down", frame: edited.frame });
        assert(scrolled.windows.some((w) => w.focused && /Scrolled [1-9]/.test(w.title)));
        console.log("Chromium capture, navigation, form input and scrolling passed");
        assert.equal((await call({ action: "release" })).status, "released");
        await assert.rejects(call({ action: "type", frame: clicked.frame, text: "late" }), {
          code: "conflict",
        });
        firstSession.reply("Done");
        const thread = async () => (await tool("jobs.get", { jobId })).events;
        await waitFor(async () => (await thread()).some((e) => e.kind === "turn.ended"));
        await tool("jobs.send", { jobId, message: { text: "Look again." } });
        await waitFor(async () => (await thread()).filter((e) => e.kind === "turn.started").length === 2);
        const again = call({ action: "observe" });
        let secondView;
        void again.then(
          (result) => {
            secondView = result;
          },
          () => {},
        );
        await waitFor(() => !!secondView, 5000, "job-wide permission on a new turn");
        assert(secondView.jpeg && secondView.frame !== scrolled.frame);
        assert.equal(
          (await thread()).filter((e) => e.kind === "elicitation.requested" && e.data.server === "desktop")
            .length,
          1,
        );
        await call({ action: "release" });
        firstSession.reply("Done");
        console.log("Job-wide desktop access reused across turns with one approval");
        console.log("Job approval, observation, input, frame replay protection and release passed");
      }
      await tool("services.stop", ref);
      await command("! turnpanel-desktop check");
      console.log("Desktop consent, startup, capture, input and stop passed");
    } catch (e) {
      console.log(await service(), (await tool("services.logs", ref)).lines.slice(-12));
      throw e;
    }
  } else if (mode === "agents") {
    const spaces = [];
    try {
      for (const name of ["Studio", "Review", "Archive"]) {
        const space = await tool("spaces.create", {
          name,
          networkPolicy: { mode: name === "Archive" ? "offline" : "open" },
        });
        spaces.push(space.id);
      }
      const prepare = async () => (await tool("harnesses.ensure", { harness: "codex", spaces })).items;
      const first = await prepare();
      console.log(first);
      assert.deepEqual(
        first.map((item) => item.status),
        ["sign_in_required", "sign_in_required", "offline"],
      );
      assert.deepEqual(
        first.map((item) => item.changed),
        [true, true, false],
      );
      const again = await prepare();
      assert(again.every((item) => !item.changed));
      assert.deepEqual(
        again.map((item) => item.status),
        first.map((item) => item.status),
      );
      const target = await tool("spaces.create", { name: "Drafts", networkPolicy: { mode: "open" } });
      spaces.push(target.id);
      const personId = (await tool("people.me")).person.id;
      const directorSpaceId = (await tool("director.prepare")).spaceId;
      await assert.rejects(
        owner.server.registry.call({
          principal: { caller: "director", origin: "internal", spaces: "all", personId, directorSpaceId },
          tool: "jobs.start",
          space: target.id,
          input: { harness: "codex", message: { text: "Review the draft" } },
        }),
        (error) =>
          error.details?.preparation?.status === "sign_in_required" &&
          error.details.preparation.changed === true,
      );
      console.log(
        "Verified agent installation, Director job preparation, account handoff, offline policy and reuse",
      );
    } finally {
      await Promise.allSettled(spaces.map((space) => owner.tool("space.stop", {}, space)));
    }
  } else if (mode === "benchmark") {
    await benchmark();
  } else {
    assert.equal((await owner.tool("spaces.create", { name: "Legacy", runtime: "vm" })).status, 409);
    const space = await tool("spaces.create", { name: "Studio", networkPolicy: { mode } });
    id = space.id;
    assert.equal(space.sandbox, "container");
    const initial = await tool("space.env.get");
    assert(initial.installed?.nodejs && !initial.installed.chromium && !initial.installed.xvfb);
    const search = await tool("space.env.search", { query: "tree" });
    assert(search.matches.includes("tree"));
    const tree = { packages: ["tree"] };
    for (let i = 0; i < 2; i++) {
      const state = await tool("space.env.add", tree);
      assert(!state.pending && state.installed?.tree, state.error);
      assert.deepEqual(state.packages, ["tree"]);
    }
    const member = await tool("terminal.run", { command: "printf hello > /work/verify.txt && id -u" });
    assert.equal(member.exitCode, 0);
    assert(Number(member.output) > 0);
    await tool("space.stop");
    assert((await tool("space.env.remove", tree)).pending);
    await tool("space.start");
    const resumed = await tool("space.env.get");
    assert(!resumed.pending && !resumed.installed?.tree && resumed.installed?.git);
    assert.equal((await tool("terminal.run", { command: "cat /work/verify.txt" })).output, "hello");
    if (mode === "open") {
      for (const set of ["desktop", "browser"]) {
        const state = await tool("space.env.add", { sets: [set] });
        assert(!state.pending, state.error);
        assert(state.installed.sway);
        assert.equal(Boolean(state.installed.chromium), set === "browser");
      }
      assert.equal(
        (
          await tool("terminal.run", {
            command: "chromium-browser --version && which sway && which grim",
          })
        ).exitCode,
        0,
      );
      const headless = await tool("space.env.remove", { sets: ["desktop"] });
      assert(headless.installed.chromium && !headless.installed.sway);
      const minimal = await tool("space.env.remove", { sets: ["browser"] });
      assert(!minimal.pending && !minimal.installed.chromium);
    } else {
      const missing = await tool("space.env.add", { packages: ["ffmpeg"] });
      assert(missing.pending && missing.error);
    }
    await tool("space.stop");
    const data = join(dir, "spaces", id, "disks", "data");
    const dest = join(dir, "restore");
    const restic = (...args) =>
      execFileSync(resolve(helper), ["userns", "--", "restic", ...args], {
        env: {
          PATH: "/usr/bin:/bin",
          RESTIC_REPOSITORY: join(dir, "backup"),
          RESTIC_PASSWORD: "disposable-test-only",
          RESTIC_CACHE_DIR: join(dir, "cache"),
        },
      });
    restic("init");
    restic("backup", data);
    restic("restore", "latest", "--target", dest);
    const restored = join(dest, data, "work", "verify.txt");
    assert.equal(readFileSync(restored, "utf8"), "hello");
    assert.equal(
      execFileSync(resolve(helper), ["userns", "--", "stat", "-c", "%u", restored], {
        encoding: "utf8",
      }).trim(),
      member.output.trim(),
    );
    console.log("Container, packages, restart and member file restore passed:", mode);
  }
} finally {
  if (id) await owner.tool("space.stop", {}, id);
  await owner.server.stop();
}
