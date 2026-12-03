import { mkdtemp, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { run } from "./cli.js";
import type { Deps } from "./context.js";

const SPACE_ID = "spc_01hzyabcdefghjkmnpqrstvwxy";

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

let server: Server;
let url: string;
let seen: Seen[];
let tokenPolls: number;
/** What the next call to the fake tool route answers, when a test wants an error. */
let toolReply: { status: number; body: unknown } | undefined;

const JOBS_PAGE = { items: [{ id: "job_one", title: "Tidy the garden notes", status: "idle" }], next: null };

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : undefined;
      const path = req.url ?? "";
      seen.push({ method: req.method ?? "", path, headers: req.headers, body });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (path === "/api/v1/health") return send(200, { ok: true, version: "2.0.0-test" });
      if (path === "/api/auth/device/code") {
        return send(200, {
          device_code: "dev_code_1",
          user_code: "ABCD-EFGH",
          verification_uri: `${url}/device`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (path === "/api/auth/device/token") {
        tokenPolls++;
        return tokenPolls < 2
          ? send(400, { error: "authorization_pending" })
          : send(200, { access_token: "tp_key_fresh", token_type: "Bearer" });
      }
      if (req.headers.authorization !== "Bearer tp_key_alex") {
        return send(401, { code: "unauthenticated", message: "Sign in first." });
      }
      if (path === "/api/v1/tools" && req.method === "GET") {
        return send(200, {
          items: [
            { name: "jobs.list", description: "List jobs.", scope: "space", access: "read", inputSchema: {} },
            {
              name: "notify.send",
              description: "Tell people something.",
              scope: "space",
              access: "act",
              inputSchema: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  title: { type: "string" },
                  body: { type: "string" },
                  priority: { type: "string", enum: ["info", "important", "urgent"] },
                },
                required: ["id", "title"],
              },
            },
            {
              name: "spaces.list",
              description: "List spaces.",
              scope: "workspace",
              access: "read",
              inputSchema: {},
            },
            {
              name: "gardens.water",
              description: "Water a garden bed.",
              scope: "workspace",
              access: "act",
              inputSchema: {
                type: "object",
                properties: { bed: { type: "string" }, litres: { type: "number" } },
                required: ["bed"],
              },
            },
          ],
        });
      }
      if (path === `/api/v1/spaces/${SPACE_ID}/tools` && req.method === "GET") {
        // A space's integration: only the server knows it, and only for the space.
        return send(200, {
          items: [
            {
              name: "int.linear.create_issue",
              description: "Create a Linear issue.",
              scope: "space",
              access: "act",
              inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
            },
          ],
        });
      }
      if (path === `/api/v1/spaces/${SPACE_ID}/tools/int.linear.create_issue`) {
        return send(200, { id: "ENG-12", title: (body as { title?: string } | undefined)?.title });
      }
      if (toolReply) return send(toolReply.status, toolReply.body);
      if (path === "/api/v1/tools/spaces.list") {
        return send(200, { items: [{ id: SPACE_ID, name: "Launch Team" }], next: null });
      }
      if (path === `/api/v1/spaces/${SPACE_ID}/tools/jobs.list`) return send(200, JOBS_PAGE);
      if (path === `/api/v1/spaces/${SPACE_ID}/tools/notify.send`) {
        return send(200, { sent: 1, kind: `custom:${SPACE_ID}:note` });
      }
      if (path === "/api/v1/tools/gardens.water") return send(200, { watered: true });
      if (path === "/api/v1/tools/actions.list") {
        return send(200, {
          items: [{ id: "spaces.new", label: "New space", description: "Open the New space dialog." }],
        });
      }
      if (path === "/api/v1/tools/actions.run") {
        return send(200, {
          delivered: false,
          windows: 0,
          link: "/?action=spaces.new",
          message: "No window open.",
        });
      }
      return send(404, { code: "not_found", message: "No such tool." });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  seen = [];
  tokenPolls = 0;
  toolReply = undefined;
});

async function cli(args: string[], env: Record<string, string> = {}, stdin = "", extra: Partial<Deps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const home = await mkdtemp(join(tmpdir(), "tp-cli-home-"));
  const deps: Deps = {
    env: { HOME: home, TURNPANEL_URL: url, TURNPANEL_TOKEN: "tp_key_alex", ...env },
    fetch: (u, init) => fetch(u, init),
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    readStdin: async () => stdin,
    isTTY: false,
    run: async () => ({ code: 1, stdout: "" }),
    platform: "linux",
    sleep: async () => undefined,
    ...extra,
  };
  const code = await run(args, deps);
  return { code, stdout: out.join(""), stderr: err.join(""), home };
}

describe("tool commands", () => {
  it("resolves --space by name, turns flags into input, and sends the CLI headers", async () => {
    const r = await cli([
      "jobs",
      "list",
      "--space",
      "Launch Team",
      "--limit",
      "5",
      "--include-archived",
      "--json",
    ]);
    expect(r.code).toBe(0);
    expect(seen.map((s) => s.path)).toEqual([
      "/api/v1/tools/spaces.list",
      `/api/v1/spaces/${SPACE_ID}/tools/jobs.list`,
    ]);
    expect(seen[1]?.body).toEqual({ limit: 5, includeArchived: true });
    expect(seen[1]?.headers["x-turnpanel-client"]).toBe("cli");
    expect(seen[1]?.headers["user-agent"]).toMatch(/^turnpanel-cli\/\d/);
    expect(seen[1]?.headers.authorization).toBe("Bearer tp_key_alex");
  });

  it("prints the tool's output exactly with --json", async () => {
    const r = await cli(["jobs", "list", "--space", SPACE_ID, "--json"]);
    expect(JSON.parse(r.stdout)).toEqual(JOBS_PAGE);
  });

  it("prints a table for people and one line per item with --jsonl", async () => {
    const human = await cli(["jobs", "list", "--space", SPACE_ID]);
    expect(human.stdout).toContain("TITLE");
    expect(human.stdout).toContain("Tidy the garden notes");
    expect(human.stdout).not.toContain("\u001b");
    const lines = await cli(["jobs", "list", "--space", SPACE_ID, "--jsonl"]);
    expect(JSON.parse(lines.stdout.trim())).toEqual(JOBS_PAGE.items[0]);
  });

  it("calls a tool only the server knows about, from its schema", async () => {
    const r = await cli(["gardens", "water", "--bed", "north", "--litres", "2.5", "--json"]);
    expect(r.code).toBe(0);
    expect(seen.at(-1)?.body).toEqual({ bed: "north", litres: 2.5 });
    expect(JSON.parse(r.stdout)).toEqual({ watered: true });
  });

  it("reports a missing required flag as a usage error without calling the server", async () => {
    const r = await cli(["jobs", "get", "--space", SPACE_ID]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--job-id");
    expect(seen).toEqual([]);
  });

  it("reports an unknown flag and an unknown command as usage errors", async () => {
    expect((await cli(["jobs", "list", "--nope"])).code).toBe(2);
    expect((await cli(["frobnicate"], { TURNPANEL_TOKEN: "" })).code).toBe(2);
  });

  it("shows flags in --help without any server", async () => {
    const r = await cli(["jobs", "get", "--help"], { TURNPANEL_TOKEN: "" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("--job-id <text> (required)");
    expect(r.stdout).toContain("--after-seq <whole number>");
    expect(seen).toEqual([]);
  });

  it("takes input from --json, and from standard input with -", async () => {
    await cli(["call", "gardens.water", "--json", '{"bed":"south"}']);
    expect(seen.at(-1)?.body).toEqual({ bed: "south" });
    await cli(["call", "gardens.water", "-"], {}, '{"bed":"east","litres":1}');
    expect(seen.at(-1)?.body).toEqual({ bed: "east", litres: 1 });
  });
});

describe("tools and describe", () => {
  it("reaches a space's integration tools, which only the server lists, in the space --space names", async () => {
    const listed = await cli(["tools", "--space", "Launch Team", "--search", "linear", "--json"]);
    expect(JSON.parse(listed.stdout).items.map((t: { name: string }) => t.name)).toEqual([
      "int.linear.create_issue",
    ]);
    const called = await cli([
      "call",
      "int.linear.create_issue",
      "--space",
      "Launch Team",
      "--json",
      '{"title":"Fix the login page"}',
      "--json",
    ]);
    expect(called.code).toBe(0);
    expect(JSON.parse(called.stdout)).toEqual({ id: "ENG-12", title: "Fix the login page" });
    // The flags made from its schema work too.
    const flagged = await cli([
      "int",
      "linear",
      "create_issue",
      "--space",
      SPACE_ID,
      "--title",
      "Typo",
      "--json",
    ]);
    expect(JSON.parse(flagged.stdout)).toEqual({ id: "ENG-12", title: "Typo" });
  });

  it("lists what the server allows, filtered by --search", async () => {
    const r = await cli(["tools", "--search", "garden", "--json"]);
    expect(JSON.parse(r.stdout).items.map((t: { name: string }) => t.name)).toEqual(["gardens.water"]);
  });

  it("describes a registry tool offline", async () => {
    const r = await cli(["describe", "jobs.start", "--json"], { TURNPANEL_TOKEN: "" });
    const out = JSON.parse(r.stdout);
    expect(out.command).toBe("turnpanel jobs start");
    expect(out.inputSchema.properties.message).toBeDefined();
    expect(seen).toEqual([]);
  });
});

describe("errors and exit codes", () => {
  it.each([
    ["forbidden", 403, 3],
    ["space_offline", 503, 4],
    ["rate_limited", 429, 5],
    ["not_found", 404, 1],
  ])("exits for %s", async (code, status, exit) => {
    toolReply = { status, body: { code, message: "Nope, for a plain reason.", details: { retryAfter: 3 } } };
    const r = await cli(["jobs", "list", "--space", SPACE_ID, "--json"]);
    expect(r.code).toBe(exit);
    expect(JSON.parse(r.stderr)).toEqual({
      code,
      message: "Nope, for a plain reason.",
      details: { retryAfter: 3 },
    });
  });

  it("says to sign in, with exit 3, when there is no credential", async () => {
    const r = await cli(["jobs", "list"], { TURNPANEL_TOKEN: "" });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("turnpanel login");
  });

  it("exits 4 when the server can't be reached", async () => {
    const r = await cli(["jobs", "list"], { TURNPANEL_URL: "http://127.0.0.1:9" });
    expect(r.code).toBe(4);
  });
});

describe("shortcuts, host and harness commands", () => {
  it("says a shortcut's tool isn't available on this server yet, with exit 4", async () => {
    const r = await cli(["ask", "what changed today?"]);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("not available on this server yet");
  });

  it("runs the shortcut when the tool exists", async () => {
    await cli(["jobs", "--space", SPACE_ID, "--json"]);
    expect(seen.at(-1)?.path).toBe(`/api/v1/spaces/${SPACE_ID}/tools/jobs.list`);
  });

  it("sends a notification from its words as the title, of the kind note unless --id names one", async () => {
    const r = await cli(["notify", "Backup", "finished", "--space", SPACE_ID, "--json"]);
    expect(r.code).toBe(0);
    expect(seen.at(-1)).toMatchObject({
      path: `/api/v1/spaces/${SPACE_ID}/tools/notify.send`,
      body: { id: "note", title: "Backup finished" },
    });
    await cli([
      "notify",
      "Deployed",
      "--id",
      "deploy.finished",
      "--priority",
      "urgent",
      "--space",
      SPACE_ID,
      "--json",
    ]);
    expect(seen.at(-1)?.body).toEqual({ id: "deploy.finished", title: "Deployed", priority: "urgent" });
  });

  it("lists actions, and runs one by id with its params as JSON", async () => {
    const listed = await cli(["actions", "list", "--search", "space", "--json"]);
    expect(listed.code).toBe(0);
    expect(seen.at(-1)).toMatchObject({ path: "/api/v1/tools/actions.list", body: { search: "space" } });
    const r = await cli(["actions", "run", "files.open", '{"file": "/work/notes/plan.md"}', "--json"]);
    expect(r.code).toBe(0);
    expect(seen.at(-1)).toMatchObject({
      path: "/api/v1/tools/actions.run",
      body: { id: "files.open", params: { file: "/work/notes/plan.md" } },
    });
    expect(JSON.parse(r.stdout)).toMatchObject({ delivered: false, link: "/?action=spaces.new" });
    await cli(["actions", "run", "--id", "home.open", "--json"]);
    expect(seen.at(-1)?.body).toEqual({ id: "home.open" });
  });

  it("answers host commands with no admin socket wired in as unavailable, exit 4", async () => {
    for (const args of [["doctor"], ["cluster", "leave"], ["backup", "restore", "a.tar"]]) {
      const r = await cli(args, { TURNPANEL_TOKEN: "" });
      expect(r.code, args.join(" ")).toBe(4);
    }
    // Nothing to drive without a service manager wired in, rather than "not available yet".
    const service = await cli(["service", "start"], { TURNPANEL_TOKEN: "" });
    expect(service.code).toBe(4);
    expect(service.stderr).toContain("no TurnPanel service to manage");
  });

  it("runs a host command on the machine before a tool with the same words, and the tool elsewhere", async () => {
    // `move start` is both a host command and the move.start tool: the machine's admin socket answers it with no
    // sign-in, which is how TurnPanel Cloud's fleet agent drives a move.
    const ran: { command: string; args: string[] }[] = [];
    const admin = {
      run: async (h: { words: string[] }, args: string[], io: { stdout: (t: string) => void }) => {
        ran.push({ command: h.words.join(" "), args });
        io.stdout("on the machine\n");
        return 0;
      },
    };
    const here = await cli(
      ["move", "start", "--transport", "direct", "--json"],
      { TURNPANEL_TOKEN: "" },
      "",
      {
        admin: admin as never,
      },
    );
    expect(here.code).toBe(0);
    expect(ran).toEqual([{ command: "move start", args: ["--transport", "direct", "--json"] }]);
    expect(here.stdout).toContain("on the machine");
    expect(seen).toEqual([]);

    // No socket answers (another computer): the tool runs, signed in.
    const unavailable = {
      run: async () => {
        throw new ApiError("unavailable", "No TurnPanel server runs on this machine.");
      },
    };
    await cli(["move", "start", "--transport", "direct", "--json"], {}, "", { admin: unavailable as never });
    expect(seen.at(-1)?.path).toBe("/api/v1/tools/move.start");
  });

  it("move receive --follow waits through the switch's restart and prints the owner's one-time sign-in link", async () => {
    const ran: string[] = [];
    let restarted = 0;
    const admin = {
      run: async (h: { words: string[] }, _args: string[], io: { stdout: (t: string) => void }) => {
        const name = h.words.join(" ");
        ran.push(name);
        if (name === "move receive") {
          io.stdout("switching\n");
          throw new Error("socket hang up"); // the server restarts as the moved organization
        }
        if (name === "move target-status") {
          if (restarted++ < 1) throw new Error("connect ECONNREFUSED"); // still starting
          io.stdout(`${JSON.stringify({ state: "switched" })}\n`);
          return 0;
        }
        if (name === "move owner-link") {
          io.stdout("Ada, sign in here:\nhttps://studio.example.net/sign-in-link?token=fictional\n");
          return 0;
        }
        return 0;
      },
    };
    const r = await cli(
      ["move", "receive", "--code", "tpmove1.x.y", "--follow"],
      { TURNPANEL_TOKEN: "" },
      "",
      {
        admin: admin as never,
        sleep: async () => {},
      },
    );
    expect(r.code).toBe(0);
    expect(ran).toEqual(["move receive", "move target-status", "move target-status", "move owner-link"]);
    expect(r.stdout).toContain("https://studio.example.net/sign-in-link?token=fictional");
  });

  it("restores from a backup target with the server itself, before it runs (backups.md section 7.4)", async () => {
    const ran: string[][] = [];
    const args = ["backup", "restore", "--target", "/srv/fictional-target.json", "--snapshot", "latest"];
    const r = await cli(args, { TURNPANEL_TOKEN: "" }, "", {
      localServer: async (a) => {
        ran.push(a);
        return 0;
      },
    });
    expect(r.code).toBe(0);
    expect(ran).toEqual([["restore", "--target", "/srv/fictional-target.json", "--snapshot", "latest"]]);
  });

  it("status reports the server's version and address", async () => {
    const r = await cli(["status", "--json"], { TURNPANEL_TOKEN: "" });
    // No admin socket here, so the health route answers.
    expect(JSON.parse(r.stdout)).toEqual({ url, status: "ok", version: "2.0.0-test", healthy: true });
    expect(seen[0]?.path).toBe("/api/v1/health");
  });
});

describe("login and logout", () => {
  it("runs the device flow and stores the key, which later commands use", async () => {
    const login = await cli(["login", "--url", url], { TURNPANEL_URL: "", TURNPANEL_TOKEN: "" });
    expect(login.code).toBe(0);
    expect(login.stderr).toContain("ABCD-EFGH");
    expect(tokenPolls).toBe(2);
    expect(seen[0]?.headers["x-turnpanel-client"]).toBe("cli");
    const stored = JSON.parse(
      await readFile(join(login.home, ".config", "turnpanel", "credentials"), "utf8"),
    );
    expect(stored).toMatchObject({ url, key: "tp_key_fresh" });
  });

  it("logout forgets the stored key", async () => {
    const first = await cli(["login", "--url", url], { TURNPANEL_URL: "", TURNPANEL_TOKEN: "" });
    const out: string[] = [];
    const deps: Deps = {
      env: { HOME: first.home },
      fetch: (u, init) => fetch(u, init),
      stdout: (t) => out.push(t),
      stderr: () => undefined,
      readStdin: async () => "",
      isTTY: false,
      run: async () => ({ code: 1, stdout: "" }),
      platform: "linux",
      sleep: async () => undefined,
    };
    expect(await run(["logout"], deps)).toBe(0);
    expect(out.join("")).toContain("Signed out");
    expect(await run(["jobs", "list"], deps)).toBe(3);
  });
});
