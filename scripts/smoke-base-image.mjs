#!/usr/bin/env node
// Boots the real ext4 base through its supported container bring-up, with isolated mounts, PID, UTS and network.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { installGithubRuntime } from "../apps/server/src/github/runtime.ts";

const image = resolve(process.argv[2]);
const version = image
  .split("/")
  .at(-1)
  .replace(/-(aarch64|x86_64)\.img$/, "");
const root = mkdtempSync(join(tmpdir(), "tp-image-smoke-"));
const server = createServer();
let child;
let socket;
const pending = new Map();
const deadline = setTimeout(() => {
  console.error("Image smoke timed out");
  process.exitCode = 1;
  child?.kill("SIGKILL");
  socket?.destroy();
  server.close();
}, 90000);
try {
  const cert = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
      "-keyout",
      join(root, "key.pem"),
      "-out",
      join(root, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  assert.equal(cert.status, 0, "openssl is required for the local GitHub auth fixture");
  server.listen(join(root, "host.sock"));
  await once(server, "listening");
  const connected = once(server, "connection");
  child = spawn(
    "unshare",
    [
      "--mount",
      "--pid",
      "--net",
      "--uts",
      "--fork",
      "--kill-child",
      "bash",
      "-euc",
      `
    mount --make-rprivate /
    ip link set lo up
    mkdir "$2/root"
    mount -o loop,ro "$1" "$2/root"
    test "$(cat "$2/root/usr/lib/turnpanel/image-version")" = "$3"
    mount -t tmpfs tmpfs "$2/root/data"
    mount --bind "$2" "$2/root/space"
    mount -t proc proc "$2/root/proc"
    mount -t sysfs sysfs "$2/root/sys"
    # The small /dev turnpanel-sandbox gives a container (space-runtime.md section 9.2, item 4).
    dev="$2/root/dev"
    mount -t tmpfs -o nosuid,noexec,mode=0755,size=4m tmpfs "$dev"
    mkdir "$dev/pts" "$dev/shm" "$dev/net"
    for n in null zero full random urandom tty net/tun; do
      [ -e "/dev/$n" ] || continue
      touch "$dev/$n"
      mount --bind "/dev/$n" "$dev/$n"
    done
    mount -t devpts -o nosuid,noexec,newinstance,ptmxmode=0666,mode=0620 devpts "$dev/pts"
    mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs "$dev/shm"
    ln -s pts/ptmx "$dev/ptmx"
    ln -s /proc/self/fd "$dev/fd"
    ln -s /proc/self/fd/0 "$dev/stdin"
    ln -s /proc/self/fd/1 "$dev/stdout"
    ln -s /proc/self/fd/2 "$dev/stderr"
    exec chroot "$2/root" /usr/bin/env TP_GUEST_TOKEN=smoke-token TP_GUEST_SOCKET=/space/host.sock TP_GUEST_IMAGE_VERSION="$3" /usr/lib/turnpanel/tp-guest --mode container
  `,
      "smoke",
      image,
      root,
      version,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  const exited = once(child, "exit").then(([code]) => {
    throw new Error(`Image boot exited (${code})`);
  });
  [socket] = await Promise.race([connected, exited]);
  let buffer = Buffer.alloc(0);
  let id = 0;
  const send = (value) => {
    const body = Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify(value))]);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    socket.write(Buffer.concat([header, body]));
  };
  let authReady;
  const authenticated = new Promise((resolve) => {
    authReady = resolve;
  });
  socket.on("data", (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
      const length = buffer.readUInt32BE(0);
      const body = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      if (body[0] !== 1) continue;
      const message = JSON.parse(body.subarray(1));
      if (message.t === "auth") {
        assert.equal(message.protocol, 1);
        assert.equal(message.token, "smoke-token");
        send({ t: "res", id: 0, result: {} });
        authReady();
      } else if (message.t === "res") {
        const p = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) p?.reject(new Error(JSON.stringify(message.error)));
        else p?.resolve(message.result);
      }
    }
  });
  const rpc = (method, params = {}) =>
    Promise.race([
      new Promise((resolve, reject) => {
        pending.set(++id, { resolve, reject });
        send({ t: "req", id, method, params });
      }),
      exited,
    ]);
  // Authentication must complete before requests are accepted.
  await Promise.race([authenticated, exited]);
  const hello = await rpc("system.hello");
  assert.equal(hello.protocol, 1);
  assert.equal(hello.imageVersion, version);
  for (const [user, uid] of [
    ["m-smoke-a", 21001],
    ["m-smoke-b", 21002],
  ]) {
    await rpc("users.ensure", { user, uid, displayName: "Test Member" });
    await rpc("users.ensure", { user, uid, displayName: "Test Member" });
  }
  async function run(user, script) {
    const proc = await rpc("proc.start", { user, argv: ["/bin/sh", "-ec", script], cwd: "/work" });
    for (;;) {
      const list = await rpc("proc.list");
      const found = list.find((p) => p.procId === proc.procId);
      if (found?.exited) {
        assert.equal(found.code, 0, `Smoke process failed: ${script}`);
        return;
      }
      await delay(100);
    }
  }
  await run(
    "m-smoke-a",
    'turnpanel --help >/dev/null; test "$(stat -c %a /work)" = 2775; mkdir /work/shared; echo first > /work/shared/file',
  );
  await run(
    "m-smoke-b",
    "echo second >> /work/shared/file; touch /work/shared/other; test -w /work/shared/file",
  );
  const ghVersion = JSON.parse(
    readFileSync(new URL("../packaging/github-cli.lock.json", import.meta.url), "utf8"),
  ).version;
  for (const user of ["m-smoke-a", "m-smoke-b"]) {
    const write = async (path, bytes, mode) =>
      rpc("fs.write", { user, path, bytes: Buffer.from(bytes).toString("base64"), mode, makeDirs: true });
    const dir = `/tmp/github-${user}`;
    const { bin } = await installGithubRuntime({
      directory: dir,
      user,
      lifetime: `job_${user}`,
      launcher: { writeFile: ({ path, bytes, mode }) => write(path, bytes, mode) },
    });
    await write(`${dir}/cert.pem`, readFileSync(join(root, "cert.pem")), 0o600);
    await write(`${dir}/key.pem`, readFileSync(join(root, "key.pem")), 0o600);
    await write(`${dir}/smoke.mjs`, readFileSync(new URL("./smoke-github-cli.mjs", import.meta.url)), 0o600);
    await run(user, `node ${dir}/smoke.mjs ${bin} ${dir}/cert.pem ${dir}/key.pem ${ghVersion}`);
  }
  await rpc("system.shutdown", { graceSeconds: 0 });
  console.log(
    "PASS: image boots, agent healthy, CLI and gh authentication work for both members, users.ensure is idempotent, /work is shared",
  );
} finally {
  clearTimeout(deadline);
  socket?.destroy();
  server.close();
  if (child && child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  rmSync(root, { recursive: true, force: true });
}
