// Run by scripts/lima-containers.sh test-move on a disposable pair of nodes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { loadServerConfig } from "@turnpanel/config";
import { SecretStore } from "../dist/secrets/store.js";
import { Database } from "../dist/storage/database.js";
import { FakeHarness } from "../dist/testing/fake-harness.js";
import { LineHarness } from "../dist/testing/line-harness.js";
import { startOwnerServer, waitFor } from "../dist/testing/owner-server.js";

const [image, helper, proxy] = process.argv.slice(2);
const linux = process.platform === "linux";
const dir = realpathSync(mkdtempSync(linux ? "/var/tmp/tp-pair-" : "/tmp/tp-pair-"));
console.error("Test node", dir);
const config = loadServerConfig({
  env: {
    TURNPANEL_DATA_DIR: dir,
    TURNPANEL_BASE_IMAGE: resolve(image),
    TURNPANEL_CLUSTER_LISTEN: `127.0.0.1:${linux ? 17441 : 17443}`,
    TURNPANEL_BROWSER_DOWNLOAD: "off",
    ...(linux ? { TURNPANEL_SANDBOX_BINARY: resolve(helper), TURNPANEL_GVPROXY_BINARY: resolve(proxy) } : {}),
  },
  platform: process.platform,
  home: dir,
});
const secretKey = randomBytes(32);
const guestHarness = new FakeHarness("pi");
let owner = await startOwnerServer({
  dataDir: dir,
  secretKey,
  server: {
    config,
    adapters: () => new Map([["pi", linux ? guestHarness : new LineHarness("pi", ["cat"])]]),
    cluster: { discovery: false },
  },
});
const cluster = owner.server.clusterService;
let peer;
let space;
async function call(name, input = {}, target) {
  const r = await owner.tool(name, input, target);
  assert.equal(r.status, 200, `${name} ${JSON.stringify(r.body).slice(0, 600)}`);
  return r.body;
}
async function terminal(command) {
  const r = await call("terminal.run", { command }, space);
  assert.equal(r.exitCode, 0, r.output);
  return r.output.trim();
}
try {
  if (linux) {
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const attempt = await cluster.requestToJoin((await lines.next()).value);
    console.log(JSON.stringify({ node: owner.server.nodeId, code: attempt.code }));
    await attempt.complete({ pollMs: 100 });
    console.log("joined");
    const check = (await lines.next()).value;
    if (check?.startsWith("spc_")) {
      assert.match(check, /^spc_[a-z0-9]+$/);
      const db = Database.openReadOnly(join(dir, "spaces", check, "space.db"), "space");
      try {
        const store = new SecretStore(check, db, secretKey);
        assert.equal(store.reveal(store.list().find((row) => row.name === "LAB_TOKEN").id), "test-only");
        console.log("secret verified");
      } finally {
        db.close();
      }
      const payload = (await lines.next()).value;
      if (payload && payload !== "stop") {
        const { jobId, spaceId, personId } = JSON.parse(payload);
        await waitFor(
          () => guestHarness.sessions.some((s) => s.launch.jobId === jobId),
          30000,
          "delegated job",
        );
        const workerCall = (tool, input) =>
          owner.server.registry.call({
            principal: { caller: "job", origin: "internal", personId, jobId, spaces: [spaceId] },
            tool,
            input,
            space: spaceId,
          });
        await assert.rejects(workerCall("harnesses.prepare", { harness: "pi" }), { code: "forbidden" });
        const pending = await workerCall("requests.help", {
          kind: "harness",
          name: "pi",
          reason: "Prepare a review agent.",
        });
        guestHarness.last.reply("Waiting for a review agent.");
        console.log(JSON.stringify(pending));
        await lines.next();
      }
    }
  } else {
    const vm = await call("spaces.create", {
      name: "Archive",
      runtime: "vm",
      diskGb: 1,
      networkPolicy: { mode: "offline" },
    });
    space = vm.id;
    const uid = await terminal(
      "set -e; printf original > /work/note; ln /work/note /work/hard; ln -s note /work/link; printf private > ~/private; chmod 600 ~/private; printf shared > /space/shared; id -u",
    );
    await call(
      "secrets.set",
      { name: "LAB_TOKEN", owner: "space", value: "test-only", binding: { mode: "env", env: "LAB_TOKEN" } },
      space,
    );
    const job = await call("jobs.start", { message: { text: "keep this history" } }, space);
    await waitFor(
      async () => (await call("jobs.get", { jobId: job.id }, space)).job.status === "idle",
      15000,
      "job idle",
    );
    const members = await call("space.members.list", {}, space);
    console.log("VM ready", space, uid);
    const invite = await call("nodes.join", { role: "voter" });
    peer = spawn("scripts/lima-containers.sh", ["test-peer"], { stdio: ["pipe", "pipe", "inherit"] });
    const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]();
    peer.stdin.write(`${invite.invite}\n`);
    const answer = (await lines.next()).value;
    assert(answer, "Linux peer stopped");
    const { node, code } = JSON.parse(answer);
    await call("nodes.approve", { node, code });
    assert.equal((await lines.next()).value, "joined");
    await waitFor(() => cluster.nodeLinks.isUp(node), 30000, "node link");
    console.log("Paired", node);
    const created = await call("spaces.create", {
      name: "Compute",
      nodeId: node,
      runtime: "container",
      networkPolicy: { mode: "offline" },
    });
    assert.equal(created.sandbox, "container");
    assert.equal((await call("terminal.run", { command: "printf remote" }, created.id)).output, "remote");
    await call("space.stop", {}, created.id);
    console.log("Remote execution passed");
    const move = { space, to: node, convertToContainer: true };
    const blocked = join(dir, "spaces", space, "folder", "blocked-link");
    symlinkSync("shared", blocked);
    await call("spaces.move", move);
    const failed = await cluster.moves.settled(space);
    assert.equal(failed.state, "failed");
    assert.match(failed.error, /symbolic link/);
    unlinkSync(blocked);
    assert.equal(await terminal("cat /work/note"), "original");
    console.log("Failed move restored the running source");
    await call("spaces.move", move);
    const outcome = await cluster.moves.settled(space);
    assert.equal(outcome.state, "done", outcome.error);
    assert.equal(outcome.error, null);
    const result = await call("spaces.get", {}, space);
    assert.equal(result.sandbox, "container");
    assert.equal(result.id, space);
    assert.equal(
      await terminal(
        'set -e; test /work/note -ef /work/hard; test -L /work/link; test "$(stat -c %a ~/private)" = 600; cat /work/link ~/private /space/shared; id -u',
      ),
      `originalprivateshared${uid}`,
    );
    assert.deepEqual(await call("space.members.list", {}, space), members);
    assert.equal((await call("jobs.get", { jobId: job.id }, space)).job.id, job.id);
    assert((await call("secrets.list", {}, space)).items.some((s) => s.name === "LAB_TOKEN"));
    assert(readdirSync(join(dir, "spaces", ".moved")).some((p) => p.startsWith(space)));
    peer.stdin.write(`${space}\n`);
    assert.equal((await lines.next()).value, "secret verified");
    console.log("Verified VM conversion, identity, member, modes, links, secret record and parked source");
    await owner.server.stop();
    const nativeConfig = loadServerConfig({
      env: {
        TURNPANEL_DATA_DIR: dir,
        TURNPANEL_CONTAINER_NODE: node,
        TURNPANEL_CLUSTER_LISTEN: "127.0.0.1:17443",
        TURNPANEL_BROWSER_DOWNLOAD: "off",
      },
      platform: "darwin",
      home: dir,
    });
    const hostHarness = new FakeHarness("pi");
    owner = await startOwnerServer({
      dataDir: dir,
      secretKey,
      server: { config: nativeConfig, adapters: () => new Map([["pi", hostHarness]]) },
    });
    await waitFor(
      () =>
        owner.server.clusterService.nodes().every((n) => n.online) &&
        owner.server.clusterService.nodes().some((n) => n.primary),
      30000,
      "reconnected cluster",
    );
    assert.equal((await call("machine.get")).containerNode, node);
    assert.equal(await terminal("cat /work/note"), "original");
    const director = await call("director.prepare");
    assert(director.spaceId);
    assert.equal(
      owner.server.cluster.get("select home_node_id from spaces where id=?", [director.spaceId]).home_node_id,
      owner.server.nodeId,
    );
    assert.equal((await owner.tool("spaces.create", { name: "VM", runtime: "vm" })).status, 409);
    const fresh = await call("spaces.create", { name: "Default", networkPolicy: { mode: "offline" } });
    assert.equal(fresh.sandbox, "container");
    assert.equal((await call("terminal.run", { command: "printf ready" }, fresh.id)).output, "ready");
    const batch = await call("harnesses.ensure", { harness: "codex", spaces: [fresh.id, space] });
    assert.deepEqual(
      batch.items.map((item) => item.status),
      ["offline", "offline"],
    );
    const builtin = await call("harnesses.ensure", { harness: "pi", spaces: [fresh.id, space] });
    assert.deepEqual(
      builtin.items.map((item) => item.status),
      ["ready", "ready"],
    );
    console.log("Verified cross-node agent preparation and offline protection");
    const enabled = await call("director.enable");
    await waitFor(
      () => hostHarness.sessions.some((s) => s.launch.jobId === enabled.jobId && s.sent.length > 0),
      15000,
      "Director startup",
    );
    hostHarness.last.reply("Ready");
    const personId = (await call("people.me")).person.id;
    const principal = {
      caller: "director",
      personId,
      spaces: "all",
      jobId: enabled.jobId,
      directorSpaceId: enabled.spaceId,
      origin: "internal",
    };
    const asDirector = (tool, input) =>
      owner.server.clusterService.tools.call({ tool, input, space: fresh.id, principal });
    await call("jobs.setPermissionMode", { jobId: enabled.jobId, mode: "auto" }, enabled.spaceId);
    assert.equal((await call("director.get")).permissionMode, "auto");
    const output = await asDirector("terminal.run", { command: "printf remote-director" });
    assert.equal(output.output, "remote-director");
    const path = "/space/.jobs/uploads/smoke/plan.txt";
    await call("files.write", { path, content: "Project notes", makeDirs: true }, enabled.spaceId);
    const worker = await asDirector("jobs.start", {
      message: {
        text: "Read the plan",
        attachments: [{ path, name: "plan.txt", bytes: 13, mime: "text/plain", fromSpace: enabled.spaceId }],
      },
    });
    assert.equal(worker.ownerId, personId);
    console.log("Verified remote Director permissions, command and attachment delegation");
    peer.stdin.write(`${JSON.stringify({ jobId: worker.id, spaceId: fresh.id, personId })}\n`);
    const { requestId } = JSON.parse((await lines.next()).value);
    await waitFor(
      () =>
        hostHarness.sessions.some(
          (s) =>
            s.launch.jobId === enabled.jobId &&
            [...s.sent.map((t) => t.message), ...s.steered].some((m) => m.text.includes(requestId)),
        ),
      15000,
      "remote worker wake",
    );
    const work = async () => (await call("director.work")).items.find((item) => item.jobId === worker.id);
    assert.equal((await work()).waiting[0].requestId, requestId);
    const decide = (decision) => asDirector("requests.decideHelp", { decision, jobId: worker.id, requestId });
    assert.equal((await decide("inspect")).status, "pending");
    assert.equal((await decide("prepare")).status, "approved");
    await assert.rejects(decide("prepare"));
    assert.equal((await work()).waiting.length, 0);
    console.log("Verified remote worker policy, request visibility, preparation and replay protection");
    await call("space.stop", {}, fresh.id);
    console.log("Native Director, reconnect, VM refusal and default Linux placement verified");
  }
} finally {
  if (space) await owner.tool("space.stop", {}, space).catch(() => {});
  peer?.stdin.end("stop\n");
  await owner.server.stop();
}
