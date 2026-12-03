import { openAsBlob } from "node:fs";
import { parseArgs } from "node:util";
import { ApiError, MIN_PASSWORD_LENGTH, uploadFile, uploadProgressText } from "@turnpanel/api";
import { loadCliEnvironment } from "@turnpanel/config";
import type { ApiClient, ToolListing } from "./client.js";
import { runConnect, runDisconnect } from "./connect.js";
import type { Ctx, Deps } from "./context.js";
import { EXIT, exitCodeFor, UsageError } from "./errors.js";
import { planFlags } from "./flags.js";
import { cliDevice, parsePort, startLocalForward } from "./forward.js";
import { adminSocketNotAvailable, HOST_COMMANDS, type HostCommand, runStatus } from "./host.js";
import { login, logout } from "./login.js";
import { type OutputMode, renderError, renderOutput } from "./output.js";
import { runService, type ServiceAction } from "./service.js";
import { resolveClient } from "./session.js";
import {
  infoFromRegistry,
  localTools,
  mergeTools,
  notAvailableOnServer,
  outputMode,
  type Positional,
  printResult,
  runTool,
  splitJsonInput,
  type ToolInfo,
  toolCommandWords,
  toolHelp,
} from "./tool-commands.js";
import { cliVersion } from "./version.js";

interface Command {
  words: string[];
  summary: string;
  group: "account" | "tools" | "shortcut" | "host" | "harness" | "generated";
  run: (ctx: Ctx, rest: string[]) => Promise<number>;
}

const hasHelp = (rest: string[]) => rest.includes("--help") || rest.includes("-h");

function print(ctx: Ctx, text: string) {
  ctx.deps.stdout(`${text}\n`);
}

interface Flagged {
  values: { json?: boolean; jsonl?: boolean; help?: boolean; search?: string; url?: string };
  positionals: string[];
}

function flagsOnly(
  rest: string[],
  options: Record<string, { type: "string" | "boolean"; short?: string }>,
): Flagged {
  try {
    return parseArgs({
      args: splitJsonInput(rest),
      options: {
        json: { type: "boolean" },
        jsonl: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        ...options,
      },
      allowPositionals: true,
      strict: true,
    }) as Flagged;
  } catch (err) {
    throw new UsageError(
      `${err instanceof Error ? err.message : String(err)} Run with --help for the flags.`,
    );
  }
}

/** `--space` on a command line, read before its flags are: which tools exist depends on it. */
function spaceFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--space") return args[i + 1];
    if (a.startsWith("--space=")) return a.slice("--space=".length);
  }
  return undefined;
}

/** What the server says this credential can call, in the space `--space` names (or the one its token implies). */
async function serverTools(ctx: Ctx, args: readonly string[]): Promise<ToolListing[]> {
  const client = await resolveClient(ctx, { needsSignIn: true });
  const space = spaceFlag(args);
  return client.listTools(space ? await client.resolveSpace(space) : undefined);
}

/** Finds a tool by name in the local registry, then in what the server says this credential can call. */
async function findTool(ctx: Ctx, name: string, args: readonly string[]): Promise<ToolInfo | undefined> {
  const local = localTools().find((t) => t.name === name);
  if (local) return local;
  return (await serverTools(ctx, args)).find((t) => t.name === name);
}

async function runNamedTool(
  ctx: Ctx,
  toolName: string,
  commandText: string,
  rest: string[],
  positionals: Positional[],
  usage: string,
  defaults?: Record<string, unknown>,
): Promise<number> {
  if (hasHelp(rest) && !localTools().some((t) => t.name === toolName)) {
    print(ctx, `${usage}\n\nThis needs the \`${toolName}\` tool, which this server doesn't have yet.`);
    return EXIT.ok;
  }
  const tool = await findTool(ctx, toolName, rest);
  if (!tool) throw notAvailableOnServer(commandText);
  return runTool(ctx, tool, rest, { positionals, usage, ...(defaults ? { defaults } : {}) });
}

function shortcut(
  words: string,
  tool: string,
  summary: string,
  usage: string,
  positionals: Positional[],
  defaults?: Record<string, unknown>,
): Command {
  return {
    words: words.split(" "),
    summary,
    group: "shortcut",
    run: (ctx, rest) => runNamedTool(ctx, tool, words, rest, positionals, usage, defaults),
  };
}

const FORWARD_USAGE = "turnpanel forward <space> <port> [--local-port <port>] [--allow-lan]";

/**
 * `turnpanel forward <space> <port>` (cli.md section 2): the port in the space on this computer at
 * localhost:<port> until Ctrl+C. For any TCP service, where the browser can only open an HTTP preview.
 */
async function runForward(ctx: Ctx, rest: string[]): Promise<number> {
  const { values, positionals } = flagsOnly(rest, {
    "local-port": { type: "string" },
    "allow-lan": { type: "boolean" },
  }) as Flagged & { values: { "local-port"?: string; "allow-lan"?: boolean } };
  if (values.help) {
    print(
      ctx,
      `${FORWARD_USAGE}\n\nForward a port from a space to this computer, so localhost:<port> reaches the server in the space (a dev server, an API, a database, a debugger). Uses the next free port when that one is taken. Listens on 127.0.0.1 only, unless --allow-lan opens it to other machines on your network. Runs until Ctrl+C.`,
    );
    return EXIT.ok;
  }
  const [spaceArg, portArg] = positionals;
  if (!spaceArg || !portArg) throw new UsageError(`Say which space and port. Usage: ${FORWARD_USAGE}`);
  const port = parsePort(portArg, "The space's port");
  const localPort = values["local-port"] ? parsePort(values["local-port"], "--local-port") : undefined;
  const allowLan = values["allow-lan"] === true;
  const client = await resolveClient(ctx, { needsSignIn: true });
  const spaceId = await client.resolveSpace(spaceArg);
  const device = cliDevice();
  await client.callTool(
    "ports.forward",
    { port, device, ...(localPort ? { localPort } : {}), ...(allowLan ? { allowLan } : {}) },
    "space",
    spaceId,
  );
  const stop = () => client.callTool("ports.stop", { port, device }, "space", spaceId).catch(() => undefined);
  let forward: Awaited<ReturnType<typeof startLocalForward>>;
  try {
    forward = await startLocalForward({
      url: client.url,
      headers: client.socketHeaders(),
      spaceId,
      port,
      ...(localPort ? { localPort } : {}),
      allowLan,
      onProblem: (message) => ctx.deps.stderr(`${message}\n`),
    });
  } catch (e) {
    await stop();
    throw e;
  }
  await client
    .callTool("ports.forward", { port, device, boundPort: forward.port }, "space", spaceId)
    .catch(() => undefined);
  const where = allowLan ? "on every network interface of this computer" : "on this computer only";
  print(
    ctx,
    `Forwarding port ${port} of the space to localhost:${forward.port} (${where}). For a web server, open http://localhost:${forward.port}. Press Ctrl+C to stop.`,
  );
  await (ctx.deps.interrupted?.() ?? new Promise<void>(() => {}));
  await forward.close();
  await stop();
  print(ctx, "Stopped forwarding.");
  return EXIT.ok;
}

function builtins(): Command[] {
  return [
    {
      words: ["forward"],
      summary: "Forward a port from a space to this computer: forward <space> <port>.",
      group: "tools",
      run: runForward,
    },
    {
      words: ["tools"],
      summary: "List the tools this sign-in may call (--search <text> to filter).",
      group: "tools",
      async run(ctx, rest) {
        const { values } = flagsOnly(rest, { search: { type: "string" }, space: { type: "string" } });
        if (values.help) {
          print(
            ctx,
            "turnpanel tools [--search <text>] [--space <id|name>] [--json]\n\nList the tools this sign-in may call, with the space's own: its integrations (int.<connection>.<tool>) and its apps' tools. Inside a space, that space's.",
          );
          return EXIT.ok;
        }
        const needle = values.search?.toLowerCase() ?? "";
        const items = (await serverTools(ctx, rest))
          .filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(needle))
          .map(({ name, scope, access, description }) => ({ name, scope, access, description }));
        printResult(ctx, { items }, outputMode(values));
        return EXIT.ok;
      },
    },
    {
      words: ["describe"],
      summary: "Show a tool's description and its input and output schema: describe <tool>.",
      group: "tools",
      async run(ctx, rest) {
        const { values, positionals } = flagsOnly(rest, { space: { type: "string" } });
        if (values.help) {
          print(
            ctx,
            "turnpanel describe <tool> [--space <id|name>] [--json]\n\nShow a tool's description and its input and output schema.",
          );
          return EXIT.ok;
        }
        const name = positionals[0];
        if (!name) throw new UsageError("Say which tool to describe. Usage: turnpanel describe <tool>");
        const tool = await findTool(ctx, name, rest);
        if (!tool) {
          throw new ApiError(
            "not_found",
            `No tool called "${name}" for this sign-in. Run \`turnpanel tools\` to see the list.`,
          );
        }
        const mode = outputMode(values);
        if (mode !== "human") {
          printResult(ctx, { ...tool, command: `turnpanel ${toolCommandWords(tool).join(" ")}` }, mode);
        } else {
          const usage = `turnpanel ${toolCommandWords(tool).join(" ")} [flags]`;
          print(
            ctx,
            `${tool.name} (${tool.scope} tool, needs ${tool.access})\n\n${toolHelp(tool, planFlags(tool.inputSchema), usage)}`,
          );
        }
        return EXIT.ok;
      },
    },
    {
      words: ["call"],
      summary:
        "Call any tool: call <tool> [--json '{...}' | -]. Input comes from the flag or standard input.",
      group: "tools",
      async run(ctx, rest) {
        const [name, ...more] = rest;
        if (!name || name === "--help" || name === "-h") {
          print(
            ctx,
            "turnpanel call <tool> [--json '{...}' | -] [--space <id|name>] [--json]\n\nCall any tool. Give its input as JSON in the flag, or `-` to read it from standard input.",
          );
          return EXIT.ok;
        }
        const tool = await findTool(ctx, name, more);
        if (!tool) {
          throw new ApiError(
            "not_found",
            `No tool called "${name}" for this sign-in. Run \`turnpanel tools\` to see the list.`,
          );
        }
        const args = more.map((a, i) =>
          a === "-" && more[i - 1] !== "--input" && more[i - 1] !== "--json" ? "--input=-" : a,
        );
        return runTool(ctx, tool, args, { usage: `turnpanel call ${name} [--json '{...}' | -]` });
      },
    },
    {
      words: ["login"],
      summary: "Sign in on this machine: shows a code to approve in the browser, then stores a key.",
      group: "account",
      async run(ctx, rest) {
        const { values } = flagsOnly(rest, { url: { type: "string" } });
        if (values.help) {
          print(
            ctx,
            "turnpanel login [--url <address>]\n\nShows a code and a link. Approve it in the browser, pick the spaces and scope, and the CLI stores the key it gets.",
          );
          return EXIT.ok;
        }
        const result = await login(ctx, values.url);
        const where =
          result.storage === "keychain" ? "the macOS Keychain" : "~/.config/turnpanel/credentials";
        if (outputMode(values) === "human")
          print(ctx, `Signed in to ${result.url}. The key is stored in ${where}.`);
        else printResult(ctx, result, outputMode(values));
        return EXIT.ok;
      },
    },
    {
      words: ["logout"],
      summary: "Forget the stored key on this machine.",
      group: "account",
      async run(ctx, rest) {
        const { values } = flagsOnly(rest, {});
        if (values.help) {
          print(
            ctx,
            "turnpanel logout\n\nForget the stored key on this machine. It does not revoke the key; do that from your profile or `turnpanel keys revoke`.",
          );
          return EXIT.ok;
        }
        const removed = await logout(ctx);
        if (outputMode(values) !== "human") printResult(ctx, { signedOut: removed }, outputMode(values));
        else
          print(
            ctx,
            removed
              ? "Signed out. The stored key is gone from this machine."
              : "You weren't signed in with a stored key.",
          );
        return EXIT.ok;
      },
    },
    {
      // Before the generated `backups run`: with --target it is the host command, which needs no API token, as
      // TurnPanel Cloud's fleet agent runs it on the machine (cli.md section 3); elsewhere it calls backups.run.
      words: ["backups", "run"],
      summary: "Back up now to a target: backups run --target <id> [--wait] [--json].",
      group: "host",
      async run(ctx, rest) {
        const { values: flags } = flagsOnly(rest, {
          target: { type: "string" },
          "target-id": { type: "string" },
          wait: { type: "boolean" },
        });
        const values = flags as typeof flags & { target?: string; "target-id"?: string; wait?: boolean };
        if (values.help) {
          print(
            ctx,
            "turnpanel backups run --target <id> [--wait] [--json]\n\nBack up now to a target. On the node's machine it goes through the admin socket, as the account that runs TurnPanel, with no sign-in; with --wait it returns when the run has ended, and exits 1 when it failed. With --json it prints { runId, state, snapshotId?, error? }. Elsewhere it calls the backups.run tool (it doesn't wait).",
          );
          return EXIT.ok;
        }
        const target = (values.target ?? values["target-id"]) as string | undefined;
        if (!target) throw new UsageError("Say which target: turnpanel backups run --target <id>");
        const hostCommand = HOST_COMMANDS.find((h) => h.words.join(" ") === "backups run") as HostCommand;
        try {
          const code = await (ctx.deps.admin ?? adminSocketNotAvailable).run(
            hostCommand,
            ["--target", target, ...(values.wait ? ["--wait"] : []), ...(values.json ? ["--json"] : [])],
            { stdout: ctx.deps.stdout, stderr: ctx.deps.stderr },
          );
          return code ?? EXIT.ok;
        } catch (e) {
          if (!(e instanceof ApiError && (e.code === "unavailable" || e.code === "forbidden"))) throw e;
        }
        if (values.wait) throw new UsageError("--wait works on the node's machine only.");
        const client: ApiClient = await resolveClient(ctx, { needsSignIn: true });
        const run = (await client.callTool("backups.run", { targetId: target }, "workspace", undefined)) as {
          id: string;
          state: string;
          snapshotId: string | null;
          error: string | null;
        };
        printResult(
          ctx,
          {
            runId: run.id,
            state: run.state,
            ...(run.snapshotId ? { snapshotId: run.snapshotId } : {}),
            ...(run.error ? { error: run.error } : {}),
          },
          outputMode(values),
        );
        return EXIT.ok;
      },
    },
    {
      words: ["status"],
      summary: "Show the server's version and address, and whether it answers.",
      group: "host",
      async run(ctx, rest) {
        const { values } = flagsOnly(rest, {});
        if (values.help) {
          print(
            ctx,
            "turnpanel status [--json]\n\nAsk the server whether it is up and which version it runs. With --json, on the node's machine: { version, healthy, ..., tunnel: { state } } from the admin socket; elsewhere the health route's { url, status, version, healthy }.",
          );
          return EXIT.ok;
        }
        // On the node's machine the admin socket knows far more (spaces, cluster, the Health checks), and works
        // when there is no direct listener (reaching.md section 1); anywhere else the health route gives the
        // version and address.
        if (!values.jsonl) {
          const statusCommand = HOST_COMMANDS.find((h) => h.words.join(" ") === "status") as HostCommand;
          try {
            const code = await (ctx.deps.admin ?? adminSocketNotAvailable).run(statusCommand, rest, {
              stdout: ctx.deps.stdout,
              stderr: ctx.deps.stderr,
            });
            return code ?? EXIT.ok;
          } catch (e) {
            if (!(e instanceof ApiError && (e.code === "unavailable" || e.code === "forbidden"))) throw e;
          }
        }
        const client: ApiClient = await resolveClient(ctx, { needsSignIn: false });
        const s = await runStatus(client);
        printResult(
          ctx,
          {
            url: s.url,
            status: s.ok ? "ok" : "not ok",
            version: s.version ?? "not reported by this server",
            healthy: s.ok,
          },
          outputMode(values),
        );
        return EXIT.ok;
      },
    },
  ];
}

function shortcuts(): Command[] {
  return [
    {
      words: ["files", "upload"],
      summary: "Upload a local file, with progress and network recovery (up to 1 GB).",
      group: "shortcut",
      async run(ctx, rest) {
        const parsed = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            space: { type: "string" },
            help: { type: "boolean", short: "h" },
            "upload-id": { type: "string" },
          },
        });
        if (parsed.values.help) {
          print(
            ctx,
            "turnpanel files upload <local-file> <destination> [--space <id|name>] [--upload-id <id>]",
          );
          return EXIT.ok;
        }
        const [local, target] = parsed.positionals;
        if (!local || !target) throw new UsageError("Provide a local file and an absolute destination path.");
        const file = await openAsBlob(local);
        const client = await resolveClient(ctx, { needsSignIn: true });
        const space = parsed.values.space ? await client.resolveSpace(parsed.values.space) : undefined;
        const controller = new AbortController();
        void ctx.deps.interrupted?.().then(() => controller.abort());
        await uploadFile(
          async (input) =>
            (await client.callTool("files.write", input, "space", space)) as { offset?: number },
          target,
          file,
          {
            id: parsed.values["upload-id"],
            signal: controller.signal,
            onProgress: (p) => ctx.deps.stderr(`${uploadProgressText(p)}\n`),
          },
        );
        print(ctx, target);
        return EXIT.ok;
      },
    },
    shortcut(
      "ask",
      "agent.ask",
      'Ask the agent a question: ask "<prompt>".',
      'turnpanel ask "<prompt>" [--space <id|name>]',
      [{ field: "prompt", rest: true }],
    ),
    shortcut(
      "notify",
      "notify.send",
      'Send yourself a notification: notify "<title>". It is of the kind `note` unless --id names another, and info unless --priority says important or urgent; --roles or --to reach others in the space.',
      'turnpanel notify "<title>" [--id <kind>] [--priority info|important|urgent] [--body <text>]',
      [{ field: "title", rest: true }],
      // notify.send needs a kind (notifications.md section 4); the shortcut's own is `note`.
      { id: "note" },
    ),
    shortcut(
      "jobs",
      "jobs.list",
      "List jobs in the space (the same as jobs list).",
      "turnpanel jobs [--space <id|name>]",
      [],
    ),
    shortcut(
      "actions run",
      "actions.run",
      'Do an action in your open TurnPanel window: actions run <id> [\'{"param": "value"}\'].',
      "turnpanel actions run <id> ['{params as JSON}'] (ids from turnpanel actions list)",
      [
        { field: "id", required: false },
        { field: "params", jsonValue: true, required: false },
      ],
    ),
    shortcut(
      "state get",
      "state.get",
      "Read a value from the program's shared storage: state get <key>.",
      "turnpanel state get <key>",
      [{ field: "key" }],
    ),
    shortcut(
      "state set",
      "state.set",
      "Write a value to the program's shared storage: state set <key> <value>.",
      "turnpanel state set <key> <value>",
      [{ field: "key" }, { field: "value", jsonValue: true }],
    ),
  ];
}

function hostCommands(): Command[] {
  return HOST_COMMANDS.filter((h) => !["status", "backups run"].includes(h.words.join(" "))).map(
    (h: HostCommand) => ({
      words: h.words,
      summary: h.summary,
      group: h.group,
      async run(ctx: Ctx, rest: string[]) {
        if (hasHelp(rest)) {
          print(
            ctx,
            `turnpanel ${h.words.join(" ")}\n\n${h.summary}\n\n${
              h.group === "harness"
                ? "Flags: --space <id|name>, --url <organization address>, --scope read|act|manage (connect only, default act). Approves a key in the browser and writes it into the harness's own MCP config."
                : h.words[0] === "service"
                  ? "Runs on this machine, with sudo (or an administrator terminal on Windows). Works while the server is down."
                  : "Runs on the node's machine, as the account that runs TurnPanel."
            }`,
          );
          return EXIT.ok;
        }
        // Harness setup runs here, against the person's own config files (harnesses.md §8).
        if (h.group === "harness") {
          await (h.words[0] === "connect" ? runConnect : runDisconnect)(ctx, rest[0], rest.slice(1));
          return EXIT.ok;
        }
        // The service commands drive this machine's service manager, so they work while the server is down.
        if (h.words[0] === "service") {
          if (!ctx.deps.service)
            throw new ApiError("unavailable", "This machine has no TurnPanel service to manage.");
          return runService(h.words[1] as ServiceAction, ctx.deps.service);
        }
        // A restore from a backup target fills an empty data folder before the server starts, so no socket answers it.
        if (
          h.words.join(" ") === "backup restore" &&
          rest.some((a) => a === "--target" || a.startsWith("--target="))
        ) {
          if (!ctx.deps.localServer)
            throw new ApiError(
              "unavailable",
              "This machine has no TurnPanel server installed to restore into.",
            );
          return ctx.deps.localServer(["restore", ...rest]);
        }
        const args = h.words.join(" ") === "setup" ? await setupArgs(ctx, rest) : rest;
        if (h.words.join(" ") === "move receive" && rest.includes("--follow") && !rest.includes("--json"))
          return receiveAndSignIn(ctx, h, args);
        const code = await (ctx.deps.admin ?? adminSocketNotAvailable).run(h, args, {
          stdout: ctx.deps.stdout,
          stderr: ctx.deps.stderr,
        });
        return code ?? EXIT.ok;
      },
    }),
  );
}

/**
 * `turnpanel move receive --follow` (migration.md section 6.3): the server restarts as the moved organization at the
 * switch, which ends the command's connection; this waits for it to come back as that organization and prints a
 * one-time sign-in link for its owner (`move owner-link`), so someone moving a TurnPanel Cloud computer to their own
 * machine, who signs in with TurnPanel only, can get in (found 2026-11-14).
 */
async function receiveAndSignIn(ctx: Ctx, h: HostCommand, args: string[]): Promise<number> {
  const admin = ctx.deps.admin ?? adminSocketNotAvailable;
  const io = { stdout: ctx.deps.stdout, stderr: ctx.deps.stderr };
  let code: number | undefined;
  try {
    code = await admin.run(h, args, io);
  } catch {
    // The server restarting at the switch ends the connection: carry on below.
  }
  if (code !== undefined && code !== EXIT.ok) return code;
  const sleep = ctx.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const capture = async (words: string[], cmdArgs: string[]): Promise<string | undefined> => {
    let out = "";
    try {
      const c = await admin.run({ ...h, words }, cmdArgs, {
        stdout: (t) => {
          out += t;
        },
        stderr: () => {},
      });
      return c === EXIT.ok || c === undefined ? out : undefined;
    } catch {
      return undefined;
    }
  };
  for (let i = 0; i < 60; i++) {
    const raw = await capture(["move", "target-status"], ["--json"]);
    const state = raw ? (JSON.parse(raw) as { state?: string }).state : undefined;
    if (state === "cancelled" || state === "failed" || state === "rolled_back") return EXIT.ok;
    if (state === "switched" || state === "finished") {
      const link = await capture(["move", "owner-link"], []);
      if (link) io.stdout(link);
      return EXIT.ok;
    }
    await sleep(5000);
  }
  io.stderr("The organization hasn't started here yet. When it has, run: turnpanel move owner-link\n");
  return EXIT.ok;
}

/**
 * `turnpanel setup` (cli.md section 3): asks for the owner's name, email and password, unless given as `--name` and
 * `--email`. The password is asked without echo on a terminal, or read as the first line of standard input, so it
 * never sits on a command line; it reaches the server only inside the admin socket's request.
 */
async function setupArgs(ctx: Ctx, rest: string[]): Promise<string[]> {
  let values: {
    name?: string;
    email?: string;
    organization?: string;
    computer?: string;
    "owner-turnpanel"?: string;
  };
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        name: { type: "string" },
        email: { type: "string" },
        organization: { type: "string" },
        computer: { type: "string" },
        "owner-turnpanel": { type: "string" },
      },
      allowPositionals: false,
    }));
  } catch (e) {
    throw new UsageError(
      `${(e as Error).message}. Use: turnpanel setup [--name <name>] [--email <email>] [--organization <name>] [--computer <name>], or turnpanel setup --owner-turnpanel <userId> --email <email> --name <name> [--organization <name>] [--computer <name>]`,
    );
  }
  const org = [
    ...(values.organization ? [`--organization=${values.organization}`] : []),
    ...(values.computer ? [`--computer=${values.computer}`] : []),
  ];
  // An owner who signs in with their TurnPanel account has no password, so nothing is asked (cli.md section 3).
  if (values["owner-turnpanel"] !== undefined) {
    if (!values["owner-turnpanel"] || !values.name || !values.email)
      throw new UsageError(
        "Give the TurnPanel account's id, the owner's email and name: turnpanel setup --owner-turnpanel <userId> --email <email> --name <name> [--organization <name>] [--computer <name>]",
      );
    return [
      `--owner-turnpanel=${values["owner-turnpanel"]}`,
      `--name=${values.name}`,
      `--email=${values.email}`,
      ...org,
    ];
  }
  const ask = ctx.deps.ask;
  if (!ctx.deps.isTTY || !ask) {
    if (!values.name || !values.email) {
      throw new UsageError(
        "Without a terminal, give --name and --email, and the password as the first line of standard input.",
      );
    }
    const password = (await ctx.deps.readStdin()).split(/\r?\n/)[0] ?? "";
    if (!password) throw new UsageError("Give the password as the first line of standard input.");
    return [`--name=${values.name}`, `--email=${values.email}`, `--password=${password}`, ...org];
  }
  ctx.deps.stdout("Create the organization owner. You'll get a link to sign in from any computer.\n");
  const name = values.name ?? (await ask("Name: ")).trim();
  const email = values.email ?? (await ask("Email: ")).trim();
  const password = await ask(`Password (at least ${MIN_PASSWORD_LENGTH} characters): `, { secret: true });
  if ((await ask("Password again: ", { secret: true })) !== password) {
    throw new UsageError("The passwords don't match. Run turnpanel setup again.");
  }
  // The = form, so a value that starts with "-" isn't read as another flag.
  return [`--name=${name}`, `--email=${email}`, `--password=${password}`, ...org];
}

function generated(tools: ToolInfo[]): Command[] {
  return tools.map((tool) => {
    const words = toolCommandWords(tool);
    return {
      words,
      summary: tool.description.split(/(?<=\.)\s/)[0] ?? tool.description,
      group: "generated" as const,
      run: (ctx: Ctx, rest: string[]) =>
        runTool(ctx, tool, rest, { usage: `turnpanel ${words.join(" ")} [flags]` }),
    };
  });
}

function table(tools: ToolInfo[]): Map<string, Command> {
  const map = new Map<string, Command>();
  const host = new Map(hostCommands().map((c) => [c.words.join(" "), c]));
  for (const c of [...builtins(), ...shortcuts(), ...generated(tools), ...host.values()]) {
    const key = c.words.join(" ");
    if (map.has(key)) continue;
    const local = c.group === "generated" ? host.get(key) : undefined;
    map.set(key, local ? onMachineFirst(local, c) : c);
  }
  return map;
}

/**
 * A host command and a tool with the same words (`move start` and the move.start tool): on the node's machine the
 * admin socket answers, as the account that runs TurnPanel, with no sign-in, which is how TurnPanel Cloud's fleet agent
 * drives a move; elsewhere, where no socket answers, the tool does, as `backups run` does. Found 2026-11-13: the
 * generated tool came first, so `turnpanel move start` on the machine asked for a sign-in.
 */
function onMachineFirst(local: Command, tool: Command): Command {
  return {
    ...local,
    async run(ctx: Ctx, rest: string[]) {
      if (!ctx.deps.admin) return tool.run(ctx, rest);
      try {
        return await local.run(ctx, rest);
      } catch (e) {
        if (!(e instanceof ApiError && (e.code === "unavailable" || e.code === "forbidden"))) throw e;
        return tool.run(ctx, rest);
      }
    },
  };
}

/** The longest run of leading words that names a command. */
function match(map: Map<string, Command>, args: string[]): { command: Command; rest: string[] } | undefined {
  let n = 0;
  while (n < args.length && !(args[n] as string).startsWith("-")) n++;
  for (let len = n; len >= 1; len--) {
    const command = map.get(args.slice(0, len).join(" "));
    if (command) return { command, rest: args.slice(len) };
  }
  return undefined;
}

function topHelp(map: Map<string, Command>, version: string): string {
  const lines = (group: Command["group"]) =>
    [...map.values()]
      .filter((c) => c.group === group)
      .map((c) => `  ${c.words.join(" ").padEnd(22)}${c.summary}`);
  const groups = new Map<string, number>();
  for (const c of map.values())
    if (c.group === "generated")
      groups.set(c.words[0] as string, (groups.get(c.words[0] as string) ?? 0) + 1);
  return [
    `turnpanel ${version}`,
    "",
    "Usage: turnpanel <command> [flags]",
    "",
    "Sign in:",
    ...lines("account"),
    "",
    "Tools (generated from the server's tool list):",
    ...lines("tools"),
    `  <group> <verb>        e.g. ${[...groups.keys()].slice(0, 4).join(", ")}. Run turnpanel <group> to list its verbs.`,
    "",
    "Shortcuts:",
    ...lines("shortcut"),
    "",
    "Run on the node as the service account (not available yet, except status):",
    ...lines("host"),
    "",
    "Connect a coding agent:",
    ...lines("harness"),
    "",
    "Flags on every tool command: --json (print JSON), --jsonl (one line per item), --space <id|name>, --help.",
    "Environment: TURNPANEL_URL and TURNPANEL_TOKEN override the stored sign-in. NO_COLOR turns colour off.",
    "Exit codes: 0 done, 1 tool error, 2 usage error, 3 not signed in or not allowed, 4 unavailable, 5 rate limited.",
  ].join("\n");
}

function groupHelp(map: Map<string, Command>, group: string): string | undefined {
  const inGroup = [...map.values()].filter((c) => c.words[0] === group && c.words.length > 1);
  if (inGroup.length === 0) return undefined;
  return [
    `turnpanel ${group} <verb>`,
    "",
    ...inGroup.map((c) => `  ${c.words.join(" ").padEnd(24)}${c.summary}`),
  ].join("\n");
}

async function dispatch(ctx: Ctx, args: string[]): Promise<number> {
  const local = table(localTools());
  if (args[0] === "--version" || args[0] === "-v") {
    print(ctx, ctx.version);
    return EXIT.ok;
  }
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    print(ctx, topHelp(local, ctx.version));
    return EXIT.ok;
  }
  if ((args[0] as string).startsWith("-")) {
    throw new UsageError(
      `Put flags after the command, like \`turnpanel jobs --json\`. Unknown flag ${args[0]}.`,
    );
  }
  let map = local;
  let found = match(local, args);
  // A tool this CLI's registry doesn't know may still exist on a newer server.
  if (!found && (await hasToken(ctx))) {
    map = table(mergeTools(localTools(), await serverTools(ctx, args)));
    found = match(map, args);
  }
  if (!found) {
    const help = groupHelp(map, args[0] as string);
    if (help) {
      if (hasHelp(args)) {
        print(ctx, help);
        return EXIT.ok;
      }
      throw new UsageError(`Say what to do with ${args[0]}.\n${help}`);
    }
    throw new UsageError(`Unknown command "${args[0]}". Run \`turnpanel --help\` to see the commands.`);
  }
  return found.command.run(ctx, found.rest);
}

async function hasToken(ctx: Ctx): Promise<boolean> {
  try {
    await resolveClient(ctx, { needsSignIn: true });
    return true;
  } catch {
    return false;
  }
}

/** Runs the CLI and returns its exit code (cli.md §5). */
export async function run(argv: string[], deps: Deps): Promise<number> {
  const env = loadCliEnvironment(deps.env);
  const ctx: Ctx = { deps, env, version: cliVersion(), color: deps.isTTY && !env.noColor };
  const flagged = splitJsonInput(argv);
  const mode: OutputMode = flagged.includes("--jsonl")
    ? "jsonl"
    : flagged.includes("--json")
      ? "json"
      : "human";
  try {
    return await dispatch(ctx, argv);
  } catch (err) {
    if (err instanceof UsageError) {
      const body = new ApiError("invalid_input", err.message);
      deps.stderr(`${mode === "human" ? `Usage error: ${err.message}` : renderError(body, mode)}\n`);
      return EXIT.usage;
    }
    const apiErr = ApiError.from(err);
    deps.stderr(`${renderError(apiErr, mode)}\n`);
    return exitCodeFor(apiErr.code);
  }
}

export { infoFromRegistry, renderOutput };
