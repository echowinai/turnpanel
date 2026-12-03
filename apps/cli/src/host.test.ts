import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADMIN_KEY_HEADER, adminKeyPath, adminSocketPath } from "@turnpanel/api/admin";
import { afterEach, describe, expect, it } from "vitest";
import { HOST_COMMANDS, SocketAdmin } from "./host.js";

const command = (words: string) =>
  HOST_COMMANDS.find((h) => h.words.join(" ") === words) as (typeof HOST_COMMANDS)[number];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

async function node(handler: Parameters<typeof createServer>[1]) {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-cli-adm-"));
  mkdirSync(join(dataDir, "node"), { recursive: true });
  writeFileSync(adminKeyPath(dataDir), "k".repeat(64));
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(adminSocketPath(dataDir, "linux"), r));
  return dataDir;
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) } };
}

describe.skipIf(process.platform === "win32")("the admin socket client", () => {
  it("sends the command and key, prints streamed lines as they come, and returns the exit code", async () => {
    let seen: { key: unknown; body: unknown } | undefined;
    const dataDir = await node((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen = {
          key: req.headers[ADMIN_KEY_HEADER],
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        };
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ type: "out", text: "words go here\n" })}\n`);
        res.write(`${JSON.stringify({ type: "err", text: "careful\n" })}\n`);
        res.end(`${JSON.stringify({ type: "exit", code: 3 })}\n`);
      });
    });
    const { out, err, io: sink } = io();
    const code = await new SocketAdmin({ dataDir: () => dataDir }).run(
      command("cluster approve"),
      ["node_1"],
      sink,
    );
    expect(code).toBe(3);
    expect(out.join("")).toBe("words go here\n");
    expect(err.join("")).toBe("careful\n");
    expect(seen).toEqual({ key: "k".repeat(64), body: { command: "cluster approve", args: ["node_1"] } });
  });

  it("says forbidden with the server's reason when the socket refuses", async () => {
    const dataDir = await node((_req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ message: "The admin socket can be reached by other users. Run: chmod 600 x" }),
      );
    });
    await expect(
      new SocketAdmin({ dataDir: () => dataDir }).run(command("status"), [], io().io),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("chmod 600"),
    });
  });

  it("says unavailable when nothing is running, and forbidden when the key can't be read", async () => {
    const empty = mkdtempSync(join(tmpdir(), "tp-cli-adm-"));
    await expect(
      new SocketAdmin({ dataDir: () => empty }).run(command("status"), [], io().io),
    ).rejects.toMatchObject({
      code: "unavailable",
    });
    const dataDir = await node((_req, res) => res.end());
    const locked = new SocketAdmin({
      dataDir: () => dataDir,
      readKey: () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    });
    await expect(locked.run(command("status"), [], io().io)).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("sudo -u turnpanel"),
    });
  });

  it("says to update when the server doesn't have a command, as an older server wouldn't", async () => {
    const newer = { words: ["future", "thing"], summary: "", group: "host" as const };
    await expect(
      new SocketAdmin({ dataDir: () => "/nowhere" }).run(newer, [], io().io),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Update TurnPanel"),
    });
  });

  it("serves every host command the CLI lists, except the ones that run in the CLI itself", async () => {
    const { ADMIN_COMMANDS } = await import("@turnpanel/api/admin");
    const inCli = (words: string) => words === "status" || words.startsWith("service ");
    for (const h of HOST_COMMANDS.filter((c) => c.group === "host" && !inCli(c.words.join(" "))))
      expect(ADMIN_COMMANDS as readonly string[], h.words.join(" ")).toContain(h.words.join(" "));
  });
});
