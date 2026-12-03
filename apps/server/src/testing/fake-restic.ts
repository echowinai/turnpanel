import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { ResticChild, ResticSpawn, ResticSpawner } from "../backups/restic.js";

/**
 * A restic for tests (backups.md section 11): it records every command with its environment and the password file
 * it was given, and answers from a small in-memory repository (keys, snapshots with their files and tags), so the
 * engine, the browse and restore tools and their permissions are tested without the real program. `failNext`
 * makes the next command of a kind exit with a code and message, and `answer` replaces the answer of one.
 */

export interface FakeCall {
  /** restic's subcommand, e.g. "backup" or "key add". */
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string | undefined;
  binds: ResticSpawn["binds"];
  /** What the password file held, and its mode, read while the command ran. */
  password: string | null;
  passwordFileMode: number | null;
}

export interface FakeSnapshot {
  id: string;
  time: string;
  hostname: string;
  tags: string[];
  paths: string[];
  /** Snapshot path (`/org/cluster.db`) to its bytes; folders are implied. */
  files: Map<string, Buffer>;
  /** Folders with nothing in them, which `files` can't imply. */
  dirs?: Set<string>;
}

type Answer = { stdout?: string; stderr?: string; code?: number };

const hex64 = () => randomBytes(32).toString("hex");

export class FakeRestic implements ResticSpawner {
  userNamespace = false;
  readonly calls: FakeCall[] = [];
  exists = false;
  /** password -> key id */
  readonly keys = new Map<string, string>();
  snapshots: FakeSnapshot[] = [];
  /** Snapshot ids `forget` removes next. */
  forgetRemoves: string[] = [];
  private readonly failures = new Map<string, Answer[]>();
  private readonly answers = new Map<string, (call: FakeCall) => Answer>();
  /** Milliseconds each command takes; a backup can be slowed to test cancelling. */
  delayMs = 0;
  backupDelayMs = 0;
  clock: () => Date = () => new Date();

  /** Makes the next `command` fail with `code` (once per call). */
  failNext(command: string, code: number, stderr = "Fatal: something went wrong"): this {
    const list = this.failures.get(command) ?? [];
    list.push({ code, stderr });
    this.failures.set(command, list);
    return this;
  }

  answer(command: string, fn: (call: FakeCall) => Answer): this {
    this.answers.set(command, fn);
    return this;
  }

  /** A repository that already exists, opened by these passwords. */
  seed(passwords: string[]): this {
    this.exists = true;
    for (const p of passwords) this.keys.set(p, hex64());
    return this;
  }

  /**
   * Adds a restore point from a tree: snapshot path to its content (a string, or `base64:...` for bytes), or null for
   * a folder.
   */
  addSnapshot(
    s: { id: string; time: string; tags?: string[]; hostname?: string; paths?: string[] },
    tree: Record<string, string | Buffer | null>,
  ): this {
    const files = new Map<string, Buffer>();
    const dirs = new Set<string>();
    for (const [path, content] of Object.entries(tree)) {
      if (content === null) dirs.add(path);
      else if (Buffer.isBuffer(content)) files.set(path, content);
      else
        files.set(
          path,
          content.startsWith("base64:") ? Buffer.from(content.slice(7), "base64") : Buffer.from(content),
        );
    }
    this.snapshots.push({
      id: s.id,
      time: s.time,
      hostname: s.hostname ?? "node",
      tags: s.tags ?? [],
      paths: s.paths ?? ["/"],
      files,
      dirs,
    });
    return this;
  }

  commands(): string[] {
    return this.calls.map((c) => c.command);
  }

  last(command: string): FakeCall | undefined {
    return [...this.calls].reverse().find((c) => c.command === command);
  }

  spawn(spec: ResticSpawn): ResticChild {
    const command = subcommand(spec.args);
    const file = spec.env.RESTIC_PASSWORD_FILE;
    let password: string | null = null;
    let passwordFileMode: number | null = null;
    if (file && existsSync(file)) {
      password = readFileSync(file, "utf8");
      passwordFileMode = statSync(file).mode & 0o777;
    }
    const call: FakeCall = {
      command,
      args: spec.args,
      env: spec.env,
      cwd: spec.cwd,
      binds: spec.binds,
      password,
      passwordFileMode,
    };
    this.calls.push(call);
    let killed = false;
    let resolveExit: (v: { code: number | null; signal: string | null }) => void = () => {};
    const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
      resolveExit = r;
    });
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });
    const finish = (a: Answer) => {
      if (a.stdout) stdout.push(a.stdout);
      if (a.stderr) stderr.push(a.stderr);
      stdout.push(null);
      stderr.push(null);
      // After the streams have ended, as a real process's close event is.
      setImmediate(() => resolveExit({ code: a.code ?? 0, signal: null }));
    };
    const delay = command === "backup" ? this.backupDelayMs : this.delayMs;
    setTimeout(() => {
      if (killed) {
        finish({ code: 130, stderr: "signal interrupt received, cleaning up\n" });
        return;
      }
      const failure = this.failures.get(command)?.shift();
      if (failure) return finish(failure);
      const custom = this.answers.get(command);
      finish(custom ? custom(call) : this.respond(call));
    }, delay);
    return {
      stdout,
      stderr,
      exited,
      kill: () => {
        killed = true;
      },
    };
  }

  private opened(call: FakeCall): Answer | undefined {
    if (!this.exists)
      return { code: 10, stderr: "Fatal: repository does not exist: unable to open config file\n" };
    if (call.password === null || !this.keys.has(call.password))
      return { code: 12, stderr: "Fatal: wrong password or no key found\n" };
    return undefined;
  }

  private respond(call: FakeCall): Answer {
    const a = call.args;
    const json = (v: unknown) => ({ stdout: `${JSON.stringify(v)}\n` });
    if (call.command === "init") {
      if (this.exists)
        return { code: 1, stderr: "Fatal: create repository failed: config file already exists\n" };
      this.exists = true;
      this.keys.set(call.password ?? "", hex64());
      return json({ message_type: "initialized", id: hex64(), repository: call.env.RESTIC_REPOSITORY });
    }
    const refused = this.opened(call);
    if (refused) return refused;
    switch (call.command) {
      case "cat":
        return json({ version: 2, id: hex64() });
      case "key add": {
        const next = readFileSync(flag(a, "--new-password-file") ?? "", "utf8");
        const id = hex64();
        this.keys.set(next, id);
        return { stdout: `saved new key with ID ${id}\n` };
      }
      case "key list":
        return json(
          [...this.keys].map(([pw, id]) => ({
            current: pw === call.password,
            id,
            userName: "turnpanel",
            hostName: "node",
            created: "2026-11-12 02:30:00",
          })),
        );
      case "key remove": {
        const id = a[a.indexOf("remove") + 1];
        const entry = [...this.keys].find(([, k]) => k === id);
        if (!entry) return { code: 1, stderr: `Fatal: key ${id} not found\n` };
        if (entry[0] === call.password)
          return { code: 1, stderr: "Fatal: refusing to remove key currently used\n" };
        this.keys.delete(entry[0]);
        return { stdout: `removed key ${id}\n` };
      }
      case "backup":
        return this.backup(call);
      case "snapshots": {
        const tag = flag(a, "--tag");
        const list = this.snapshots.filter((s) => !tag || tag.split(",").every((t) => s.tags.includes(t)));
        return json(list.map(view));
      }
      case "ls": {
        const id = a[a.indexOf("ls") + 1] ?? "";
        const s = this.find(id);
        if (!s) return { code: 1, stderr: `Fatal: no matching ID found for prefix "${id}"\n` };
        const dir = trimSlash(a.includes("--") ? (a[a.indexOf("--") + 1] ?? "/") : "/");
        const recursive = a.includes("--recursive");
        const lines = [JSON.stringify({ ...view(s), message_type: "snapshot", struct_type: "snapshot" })];
        const node = (path: string, bytes: Buffer | undefined) =>
          JSON.stringify({
            name: path.split("/").pop(),
            type: bytes ? "file" : "dir",
            path,
            size: bytes?.length ?? 0,
            // Go's os.FileMode: the folder bit is 1 << 31.
            mode: bytes ? 0o600 : 2 ** 31 + 0o755,
            permissions: bytes ? "-rw-------" : "drwxr-xr-x",
            mtime: s.time,
            uid: 0,
            gid: 0,
            message_type: "node",
            struct_type: "node",
          });
        const tree = treeOf(s);
        // restic lists the folder itself first, then what is in it.
        if (dir !== "/" && tree.has(dir)) lines.push(node(dir, tree.get(dir)));
        for (const [path, bytes] of [...tree].sort(([x], [y]) => x.localeCompare(y))) {
          if (path === dir) continue;
          const inside = dir === "/" ? true : path.startsWith(`${dir}/`);
          if (inside && (recursive || dirname(path) === dir)) lines.push(node(path, bytes));
        }
        return { stdout: `${lines.join("\n")}\n` };
      }
      case "dump": {
        const archive = flag(a, "--archive");
        const rest = a.slice(a.indexOf("--") + 1);
        // `<snapshot>:<subfolder>` makes the subfolder the tree's root, as restic does.
        const [id = "", sub = "/"] = (rest[0] ?? "").split(/:(.*)/s);
        const s = this.find(id);
        const root = trimSlash(sub || "/");
        const inTree = trimSlash(rest[1] ?? "");
        const path = root === "/" ? inTree : inTree === "/" ? root : `${root}${inTree}`;
        const tree = s ? treeOf(s) : undefined;
        if (!s || !tree?.has(path))
          return { code: 1, stderr: "Fatal: cannot dump file: path not found in snapshot\n" };
        const bytes = tree.get(path);
        if (bytes) return { stdout: bytes.toString("utf8") };
        // A folder: a stand-in for the archive, naming its entries as restic does, by their path from the root.
        const names = [...s.files.keys()]
          .filter((p) => p.startsWith(`${path}/`))
          .map((p) => (root === "/" ? p.slice(1) : p.slice(root.length + 1)))
          .sort();
        return { stdout: `${archive === "tar" ? "FAKE-TAR" : "PK-FAKE-ZIP"}\n${names.join("\n")}` };
      }
      case "restore": {
        const s = this.find(a[a.indexOf("restore") + 1] ?? "");
        const target = flag(a, "--target") ?? "";
        if (!s) return { code: 1, stderr: "Fatal: no matching ID found\n" };
        const includes = flags(a, "--include");
        let n = 0;
        for (const [path, bytes] of treeOf(s)) {
          if (includes.length && !includes.some((i) => path === i || path.startsWith(`${i}/`))) continue;
          const to = join(target, path);
          if (!bytes) {
            mkdirSync(to, { recursive: true });
            continue;
          }
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, bytes);
          n += 1;
        }
        return json({ message_type: "summary", files_restored: n, total_files: n });
      }
      case "forget": {
        const removed = this.snapshots.filter((s) => this.forgetRemoves.includes(s.id));
        this.snapshots = this.snapshots.filter((s) => !this.forgetRemoves.includes(s.id));
        this.forgetRemoves = [];
        return json([
          { tags: null, host: "", keep: this.snapshots.map(view), remove: removed.map(view), reasons: [] },
        ]);
      }
      case "tag": {
        const s = this.find(a[a.length - 1] ?? "");
        if (!s) return { code: 1, stderr: "Fatal: no matching ID found\n" };
        const old = s.id;
        for (const t of (flag(a, "--add") ?? "").split(",").filter(Boolean))
          if (!s.tags.includes(t)) s.tags.push(t);
        const remove = (flag(a, "--remove") ?? "").split(",").filter(Boolean);
        s.tags = s.tags.filter((t) => !remove.includes(t));
        s.id = hex64();
        return {
          stdout: `${JSON.stringify({ message_type: "changed", old_snapshot_id: old, new_snapshot_id: s.id })}\n${JSON.stringify({ message_type: "summary", changed_snapshots: 1 })}\n`,
        };
      }
      case "check":
        return json({
          message_type: "summary",
          num_errors: 0,
          broken_packs: null,
          suggest_repair_index: false,
          suggest_prune: false,
        });
      case "stats":
        return json({
          total_size: 4096 * this.snapshots.length,
          total_file_count: 0,
          snapshots_count: this.snapshots.length,
        });
      case "unlock":
      case "prune":
        return { stdout: "" };
      default:
        return { code: 1, stderr: `Fatal: unknown command ${call.command}\n` };
    }
  }

  private find(id: string): FakeSnapshot | undefined {
    if (id === "latest") return this.snapshots.at(-1);
    return this.snapshots.find((s) => s.id === id || s.id.startsWith(id));
  }

  /** Reads what the view holds (the manifest and every file) into the snapshot, as restic would store it. */
  private backup(call: FakeCall): Answer {
    const a = call.args;
    const paths = a.slice(a.indexOf("--") + 1);
    const files = new Map<string, Buffer>();
    const root = call.cwd ?? "/";
    const bound = new Map((call.binds ?? []).map((b) => [b.target, b.source]));
    // `host` is the path in the view, `real` where it is once the binds are in place.
    const excluded = new Set(flags(a, "--exclude").map((x) => x.replace(/\\(.)/g, "$1")));
    const read = (snapshotPath: string, host: string, real: string) => {
      if (excluded.has(host)) return;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(real);
      } catch {
        return;
      }
      if (st.isDirectory()) {
        const names = new Set(readdirSync(real));
        for (const b of bound.keys()) if (dirname(b) === host) names.add(b.slice(host.length + 1));
        for (const n of names) {
          const child = join(host, n);
          read(`${snapshotPath}/${n}`, child, bound.get(child) ?? join(real, n));
        }
      } else if (st.isFile()) files.set(snapshotPath, readFileSync(real));
    };
    for (const p of paths) read(`/${p}`, join(root, p), bound.get(join(root, p)) ?? join(root, p));
    const id = hex64();
    const s: FakeSnapshot = {
      id,
      time: this.clock().toISOString(),
      hostname: flag(a, "--host") ?? "node",
      tags: flags(a, "--tag"),
      paths: paths.map((p) => join(root, p)),
      files,
    };
    this.snapshots.push(s);
    const bytes = [...files.values()].reduce((n, b) => n + b.length, 0);
    const status = {
      message_type: "status",
      percent_done: 0.5,
      total_files: files.size,
      files_done: 1,
      total_bytes: bytes,
      bytes_done: 1,
    };
    const summary = {
      message_type: "summary",
      files_new: files.size,
      files_changed: 0,
      files_unmodified: 0,
      data_added: bytes,
      data_added_packed: Math.ceil(bytes / 2),
      total_files_processed: files.size,
      total_bytes_processed: bytes,
      total_duration: 0.1,
      snapshot_id: id,
    };
    return { stdout: `${JSON.stringify(status)}\n${JSON.stringify(summary)}\n` };
  }

  /** A checksum of a snapshot's file, for assertions. */
  sha256(snapshotId: string, path: string): string | undefined {
    const b = this.find(snapshotId)?.files.get(path);
    return b ? createHash("sha256").update(b).digest("hex") : undefined;
  }
}

/** Every path in a snapshot: its files, and its folders (undefined), the implied ones too. */
function treeOf(s: FakeSnapshot): Map<string, Buffer | undefined> {
  const tree = new Map<string, Buffer | undefined>(s.files);
  for (const d of s.dirs ?? []) tree.set(d, undefined);
  for (const p of [...tree.keys()]) {
    for (let d = dirname(p); d !== "/" && !tree.has(d); d = dirname(d)) tree.set(d, undefined);
  }
  return tree;
}

function trimSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

function view(s: FakeSnapshot) {
  return {
    time: s.time,
    tree: "0".repeat(64),
    paths: s.paths,
    hostname: s.hostname,
    tags: s.tags,
    id: s.id,
    short_id: s.id.slice(0, 8),
  };
}

/** The subcommand after the global flags restic gets (`--json`, `--no-lock`, `-o key=value`). */
function subcommand(args: string[]): string {
  const rest = [...args];
  while (rest.length && rest[0]?.startsWith("-")) {
    const f = rest.shift();
    if (f === "-o") rest.shift();
  }
  const first = rest[0] ?? "";
  return first === "key" ? `key ${rest[1] ?? ""}` : first;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function flags(args: string[], name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1] !== undefined) out.push(args[i + 1] as string);
  });
  return out;
}
