import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADMIN_KEY_HEADER, type AdminLine, adminKeyPath, adminSocketPath } from "@turnpanel/api/admin";
import { afterEach, describe, expect, it } from "vitest";
import { type AdminHandler, AdminServer } from "./socket.js";

const posix = process.platform !== "win32";
const servers: AdminServer[] = [];

function folder(): string {
  // Short, because a Unix socket path has a small limit.
  return mkdtempSync(join(tmpdir(), "tp-adm-"));
}

async function serve(dataDir: string, commands: Record<string, AdminHandler> = {}): Promise<AdminServer> {
  const server = new AdminServer({
    dataDir,
    version: "0.0.0",
    commands: new Map(Object.entries(commands)),
  });
  await server.start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});

function call(
  dataDir: string,
  opts: { path?: string; method?: string; key?: string | null; body?: unknown } = {},
): Promise<{ status: number; lines: AdminLine[]; text: string }> {
  const key = opts.key === undefined ? readKey(dataDir) : opts.key;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: adminSocketPath(dataDir),
        path: opts.path ?? "/admin/run",
        method: opts.method ?? "POST",
        headers: key === null ? {} : { [ADMIN_KEY_HEADER]: key },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          text += c;
        });
        res.on("end", () => {
          const lines = res.headers["content-type"]?.includes("ndjson")
            ? text
                .split("\n")
                .filter(Boolean)
                .map((l) => JSON.parse(l) as AdminLine)
            : [];
          resolve({ status: res.statusCode ?? 0, lines, text });
        });
      },
    );
    req.on("error", reject);
    req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
  });
}

function readKey(dataDir: string): string {
  return readFileSync(adminKeyPath(dataDir), "utf8").trim();
}

describe.skipIf(!posix)("the admin socket on a Unix system", () => {
  it("is 0600 in a 0700 folder, with its key in a 0600 file", async () => {
    const dir = folder();
    const server = await serve(dir);
    expect(statSync(server.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "node")).mode & 0o777).toBe(0o700);
    expect(statSync(adminKeyPath(dir)).mode & 0o777).toBe(0o600);
    expect(statSync(server.socketPath).uid).toBe(process.getuid?.());
  });

  it("refuses a caller that has no key, or the wrong one", async () => {
    const dir = folder();
    await serve(dir, {
      status: async (_a, io) => {
        io.out("up\n");
        return 0;
      },
    });
    const body = { command: "status", args: [] };
    const none = await call(dir, { key: null, body });
    expect(none.status).toBe(401);
    expect(none.text).toContain("admin key");
    const wrong = await call(dir, { key: "0".repeat(64), body });
    expect(wrong.status).toBe(401);
    const right = await call(dir, { body });
    expect(right.status).toBe(200);
  });

  it("refuses everything once the socket's mode has been loosened, even with the key", async () => {
    const dir = folder();
    const server = await serve(dir, { status: async () => 0 });
    chmodSync(server.socketPath, 0o666);
    const refused = await call(dir, { body: { command: "status", args: [] } });
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("chmod 600");
    chmodSync(server.socketPath, 0o600);
    expect((await call(dir, { body: { command: "status", args: [] } })).status).toBe(200);
  });

  it("replaces an empty key file instead of accepting an empty key", async () => {
    const dir = folder();
    const first = await serve(dir);
    await first.stop();
    writeFileSync(adminKeyPath(dir), "\n", { mode: 0o600 });
    await serve(dir, { status: async () => 0 });
    expect(readKey(dir).length).toBeGreaterThanOrEqual(32);
    expect((await call(dir, { key: "", body: { command: "status", args: [] } })).status).toBe(401);
  });

  it("takes over a socket a crashed server left, and refuses a second server on a live one", async () => {
    const dir = folder();
    const first = await serve(dir);
    const second = new AdminServer({ dataDir: dir, version: "0.0.0", commands: new Map() });
    await expect(second.start()).rejects.toThrow(/already running/);
    await first.stop();
    expect(existsSync(first.socketPath)).toBe(false);
    await serve(dir);
  });
});

describe("running a command", () => {
  it("streams what the command prints and its exit code, and passes the arguments", async () => {
    const dir = folder();
    await serve(dir, {
      "cluster approve": async (args, io) => {
        io.out(`approving ${args.join(",")}\n`);
        io.err("careful\n");
        return 3;
      },
    });
    const res = await call(dir, { body: { command: "cluster approve", args: ["node_1", "--code", "a b"] } });
    expect(res.lines).toEqual([
      { type: "out", text: "approving node_1,--code,a b\n" },
      { type: "err", text: "careful\n" },
      { type: "exit", code: 3 },
    ]);
  });

  it("prints a thrown error and exits 1", async () => {
    const dir = folder();
    await serve(dir, {
      doctor: async () => {
        throw new Error("The disk is full. Free some space.");
      },
    });
    const res = await call(dir, { body: { command: "doctor", args: [] } });
    expect(res.lines).toEqual([
      { type: "err", text: "The disk is full. Free some space.\n" },
      { type: "exit", code: 1 },
    ]);
  });

  it("says when the server has no such command, and ends a follower when the client leaves", async () => {
    const dir = folder();
    let aborted = false;
    await serve(dir, {
      logs: (_args, io) =>
        new Promise((resolve) => {
          io.out("first\n");
          io.signal.addEventListener("abort", () => {
            aborted = true;
            resolve(0);
          });
        }),
    });
    expect((await call(dir, { body: { command: "nope", args: [] } })).status).toBe(404);
    await new Promise<void>((resolve, reject) => {
      const req = request(
        {
          socketPath: adminSocketPath(dir),
          path: "/admin/run",
          method: "POST",
          headers: { [ADMIN_KEY_HEADER]: readKey(dir) },
        },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on("error", () => undefined);
      req.end(JSON.stringify({ command: "logs", args: ["--follow"] }));
      setTimeout(() => reject(new Error("no output")), 3000);
    });
    const end = Date.now() + 2000;
    while (!aborted && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(aborted).toBe(true);
  });
});
