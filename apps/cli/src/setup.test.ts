import { describe, expect, it } from "vitest";
import { run } from "./cli.js";
import type { Deps } from "./context.js";
import type { HostAdmin } from "./host.js";

// `turnpanel setup` (cli.md section 3): what it asks, and what it hands the admin socket.
function setup(args: string[], over: Partial<Deps>) {
  const sent: { command: string; args: string[] }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const admin: HostAdmin = {
    async run(command, a) {
      sent.push({ command: command.words.join(" "), args: a });
      return 0;
    },
  };
  const deps: Deps = {
    env: {},
    fetch: () => Promise.reject(new Error("no network here")),
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    readStdin: async () => "",
    isTTY: false,
    run: async () => ({ code: 1, stdout: "" }),
    platform: "linux",
    sleep: async () => undefined,
    admin,
    ...over,
  };
  return run(["setup", ...args], deps).then((code) => ({ code, sent, out: out.join(""), err: err.join("") }));
}

describe("turnpanel setup", () => {
  it("asks on a terminal, the password twice and without echo, and sends it only to the socket", async () => {
    const asked: { q: string; secret: boolean }[] = [];
    const answers = ["Sam Rivera", "sam@example.org", "-starts-with-a-dash-99", "-starts-with-a-dash-99"];
    const r = await setup([], {
      isTTY: true,
      ask: async (q, o) => {
        asked.push({ q, secret: o?.secret === true });
        return answers.shift() as string;
      },
    });
    expect(r.code, r.err).toBe(0);
    expect(asked.map((a) => a.secret)).toEqual([false, false, true, true]);
    expect(r.sent).toEqual([
      {
        command: "setup",
        args: ["--name=Sam Rivera", "--email=sam@example.org", "--password=-starts-with-a-dash-99"],
      },
    ]);
  });

  it("stops when the two passwords differ", async () => {
    const answers = ["Sam Rivera", "sam@example.org", "one-long-password-1", "another-password-2"];
    const r = await setup([], { isTTY: true, ask: async () => answers.shift() as string });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("don't match");
    expect(r.sent).toEqual([]);
  });

  it("off a terminal, takes --name and --email and the password from standard input", async () => {
    const r = await setup(["--name", "Sam Rivera", "--email", "sam@example.org"], {
      readStdin: async () => "lantern-orchard-91-kettle\n",
    });
    expect(r.code, r.err).toBe(0);
    expect(r.sent[0]?.args).toEqual([
      "--name=Sam Rivera",
      "--email=sam@example.org",
      "--password=lantern-orchard-91-kettle",
    ]);
    const missing = await setup([], {});
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("--name and --email");
  });

  it("with --owner-turnpanel, asks nothing and sends the account, email, name and organization", async () => {
    const r = await setup(
      [
        "--owner-turnpanel",
        "tpu_robin_1",
        "--email",
        "robin@example.org",
        "--name",
        "Robin Okafor",
        "--organization",
        "Northwind Studio",
        "--computer",
        "Robin's studio",
      ],
      { isTTY: true, ask: async () => Promise.reject(new Error("nothing is asked")) },
    );
    expect(r.code, r.err).toBe(0);
    expect(r.sent).toEqual([
      {
        command: "setup",
        args: [
          "--owner-turnpanel=tpu_robin_1",
          "--name=Robin Okafor",
          "--email=robin@example.org",
          "--organization=Northwind Studio",
          "--computer=Robin's studio",
        ],
      },
    ]);
    const missing = await setup(["--owner-turnpanel", "tpu_robin_1"], {});
    expect(missing.code).toBe(2);
    expect(missing.sent).toEqual([]);
  });

  it("passes the socket's exit code on, such as 3 when there is already an owner", async () => {
    const r = await setup(["--owner-turnpanel=tpu_robin_1", "--email=robin@example.org", "--name=Robin"], {
      admin: { run: async () => 3 },
    });
    expect(r.code).toBe(3);
  });
});

describe("turnpanel status --json on the node", () => {
  it("answers from the admin socket, which needs no direct listener", async () => {
    const sent: { command: string; args: string[] }[] = [];
    const out: string[] = [];
    const code = await run(["status", "--json"], {
      env: {},
      fetch: () => Promise.reject(new Error("no network here")),
      stdout: (t) => out.push(t),
      stderr: () => undefined,
      readStdin: async () => "",
      isTTY: false,
      run: async () => ({ code: 1, stdout: "" }),
      platform: "linux",
      sleep: async () => undefined,
      admin: {
        async run(command, a, io) {
          sent.push({ command: command.words.join(" "), args: a });
          io.stdout('{"version":"2.0.0-test","healthy":true}\n');
          return 0;
        },
      },
    });
    expect(code).toBe(0);
    expect(sent).toEqual([{ command: "status", args: ["--json"] }]);
    expect(JSON.parse(out.join(""))).toEqual({ version: "2.0.0-test", healthy: true });
  });
});
