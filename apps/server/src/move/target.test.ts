import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { ed25519Pair, encodeCode, newSecret, signEd25519 } from "./code.js";
import { MoveStore } from "./store.js";
import { forgetSourceMoves, MoveTarget, type MoveTargetDeps } from "./target.js";

describe("the target following the source", () => {
  it("drops an earlier round's error once the source answers again", async () => {
    const source = ed25519Pair();
    const signed = (value: unknown) => {
      const body = JSON.stringify(value);
      return new Response(body, {
        status: 200,
        headers: { "x-turnpanel-move-signature": signEd25519(source.privateKey, body) },
      });
    };
    let down = true;
    const fetch: typeof globalThis.fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/move/hello") {
        return signed({
          moveId: "mov_fictional",
          organization: { id: "wsp_fictional", name: "Harbour Light Studio" },
          checkPhrase: "cube solid claim wet earn mercy",
          spaces: [],
          sizeBytes: 10,
          transport: "direct",
        });
      }
      if (down) return new Response(null, { status: 503 });
      return signed({
        state: "paired",
        confirmed: false,
        snapshots: [],
        switchAt: null,
        switchRequested: false,
        finalSnapshot: null,
        undoRequested: false,
        sourceCritical: [],
      });
    };
    const t = new MoveTarget({
      dataDir: mkdtempSync(join(tmpdir(), "tp-move-target-")),
      version: "0.0.0-nightly.93",
      fresh: () => true,
      nodeSecretKey: () => Buffer.alloc(32, 1),
      restic: () => {
        throw new Error("no restic in this test");
      },
      sandbox: () => ({ containers: true, vms: false }),
      restart: () => {},
      fetch,
      pollMs: 3_600_000,
    });
    await t.open(
      encodeCode({
        v: 1,
        moveId: "mov_fictional",
        org: "Harbour Light Studio",
        source: ["https://harbour.example.org"],
        key: source.publicKey,
        secret: newSecret(),
        transports: ["direct"],
        exp: Date.now() + 60_000,
      }),
    );
    await t.poll();
    expect(t.status().error).toBe("The other machine answered 503.");
    down = false;
    await t.poll();
    expect(t.status().error).toBeNull();
    t.stop();
  });

  it("after the switch, asks the source's other address rather than its own, stays quiet without one, and ends at finished", async () => {
    const source = ed25519Pair();
    const signed = (value: unknown) => {
      const body = JSON.stringify(value);
      return new Response(body, {
        status: 200,
        headers: { "x-turnpanel-move-signature": signEd25519(source.privateKey, body) },
      });
    };
    const asked: string[] = [];
    let sourceState = "switched";
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v1/move/hello") {
        return signed({
          moveId: "mov_fictional2",
          organization: { id: "wsp_fictional", name: "Harbour Light Studio" },
          checkPhrase: "cube solid claim wet earn mercy",
          spaces: [],
          sizeBytes: 10,
          transport: "direct",
        });
      }
      asked.push(url.origin);
      // The organization's address now reaches this machine, which doesn't know the source's key.
      if (url.origin === "https://harbour.example.org") return new Response(null, { status: 401 });
      return signed({
        state: sourceState,
        confirmed: true,
        snapshots: [],
        switchAt: null,
        switchRequested: false,
        finalSnapshot: null,
        undoRequested: false,
        sourceCritical: [],
      });
    };
    let ours = ["https://harbour.example.org"];
    const t = new MoveTarget({
      dataDir: mkdtempSync(join(tmpdir(), "tp-move-target-")),
      version: "0.0.0-nightly.105",
      fresh: () => true,
      nodeSecretKey: () => Buffer.alloc(32, 1),
      restic: () => {
        throw new Error("no restic in this test");
      },
      sandbox: () => ({ containers: true, vms: false }),
      restart: () => {},
      publicAddresses: () => ours,
      fetch,
      pollMs: 3_600_000,
    });
    await t.open(
      encodeCode({
        v: 1,
        moveId: "mov_fictional2",
        org: "Harbour Light Studio",
        source: ["https://harbour.example.org", "http://10.0.0.5:7337"],
        key: source.publicKey,
        secret: newSecret(),
        transports: ["direct"],
        exp: Date.now() + 60_000,
      }),
    );
    (t as unknown as { st: { status: string } }).st.status = "switched";
    await t.poll();
    expect(asked).toEqual(["http://10.0.0.5:7337"]);
    expect(t.status().error).toBeNull();
    // Every address the source has is ours now: nothing is asked and nothing is shown as an error.
    ours = ["https://harbour.example.org", "http://10.0.0.5:7337"];
    await t.poll();
    expect(asked).toHaveLength(1);
    expect(t.status().error).toBeNull();
    // The source finishes: this side's move is over too.
    ours = ["https://harbour.example.org"];
    sourceState = "finished";
    await t.poll();
    expect(t.status().state).toBe("finished");
    t.stop();
  });

  it("shows restore progress as restored plus skipped bytes of restic's total, never going back, and done at the end", async () => {
    const source = ed25519Pair();
    const signed = (value: unknown) => {
      const body = JSON.stringify(value);
      return new Response(body, {
        status: 200,
        headers: { "x-turnpanel-move-signature": signEd25519(source.privateKey, body) },
      });
    };
    const fetch: typeof globalThis.fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/move/hello") {
        return signed({
          moveId: "mov_fictional3",
          organization: { id: "wsp_fictional", name: "Harbour Light Studio" },
          checkPhrase: "cube solid claim wet earn mercy",
          spaces: [],
          sizeBytes: 5_000,
          transport: "direct",
        });
      }
      if (path === "/api/v1/move/progress") return signed({ ok: true });
      return signed({
        state: "seeding",
        confirmed: true,
        snapshots: [{ id: "snap0001aaaa", bytes: 1_000 }],
        switchAt: null,
        switchRequested: false,
        finalSnapshot: null,
        undoRequested: false,
        sourceCritical: [],
      });
    };
    const seen: [number, number][] = [];
    let t: MoveTarget;
    const restic = () =>
      ({
        restore: async (_id: string, o: { onProgress?(p: Record<string, number>): void }) => {
          // A catch-up: most of it is already in place (skipped); restic's total is the snapshot's.
          for (const [restored, skipped] of [
            [10, 600],
            [20, 500], // restic's counters can move between the two; the sum is what counts
            [150, 850],
          ] as [number, number][]) {
            o.onProgress?.({
              percentDone: 0,
              filesRestored: 0,
              bytesRestored: restored,
              bytesSkipped: skipped,
              totalFiles: 3,
              totalBytes: 1_000,
            });
            const st = t.status();
            seen.push([st.bytesDone, st.bytesTotal]);
          }
          return { filesRestored: 1, filesSkipped: 2, bytesRestored: 150, totalFiles: 3, totalBytes: 1_000 };
        },
      }) as never;
    t = new MoveTarget({
      dataDir: mkdtempSync(join(tmpdir(), "tp-move-target-")),
      version: "0.0.0-nightly.105",
      fresh: () => true,
      nodeSecretKey: () => Buffer.alloc(32, 1),
      restic,
      sandbox: () => ({ containers: true, vms: false }),
      restart: () => {},
      fetch,
      pollMs: 3_600_000,
    });
    await t.open(
      encodeCode({
        v: 1,
        moveId: "mov_fictional3",
        org: "Harbour Light Studio",
        source: ["https://harbour.example.org"],
        key: source.publicKey,
        secret: newSecret(),
        transports: ["direct"],
        exp: Date.now() + 60_000,
      }),
    );
    expect(t.status().bytesTotal).toBe(5_000); // the source's estimate, until restic says
    await t.poll();
    expect(seen).toEqual([
      [610, 1_000],
      [610, 1_000],
      [1_000, 1_000],
    ]);
    expect([t.status().bytesDone, t.status().bytesTotal]).toEqual([1_000, 1_000]);
    t.stop();
  });

  it("gives a just-started organization time to settle before its health gate fails it", async () => {
    const source = ed25519Pair();
    const started: unknown[] = [];
    const signed = (value: unknown) => {
      const body = JSON.stringify(value);
      return new Response(body, {
        status: 200,
        headers: { "x-turnpanel-move-signature": signEd25519(source.privateKey, body) },
      });
    };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/move/hello")
        return signed({
          moveId: "mov_fictional",
          organization: { id: "wsp_fictional", name: "Harbour Light Studio" },
          checkPhrase: "cube solid claim wet earn mercy",
          spaces: [],
          sizeBytes: 10,
          transport: "direct",
        });
      if (path === "/api/v1/move/started") {
        started.push(JSON.parse(String(init?.body)));
        return signed({ startTunnel: false, state: "switching" });
      }
      return new Response(null, { status: 404 });
    };
    // The add-on and the account connection come up a moment after the server: sign-in is critical twice.
    let round = 0;
    const t = new MoveTarget({
      dataDir: mkdtempSync(join(tmpdir(), "tp-move-gate-")),
      version: "0.0.0-nightly.98",
      fresh: () => true,
      nodeSecretKey: () => Buffer.alloc(32, 1),
      restic: () => {
        throw new Error("no restic in this test");
      },
      sandbox: () => ({ containers: true, vms: false }),
      restart: () => {},
      health: async () => ({
        healthy: ++round > 2,
        checks: [{ id: "workspace.sign_in", status: round > 2 ? "pass" : "critical" }],
        spaces: [],
      }),
      fetch,
      pollMs: 3_600_000,
      gateRetryMs: 1,
      gateSettleMs: 5_000,
    });
    await t.open(
      encodeCode({
        v: 1,
        moveId: "mov_fictional",
        org: "Harbour Light Studio",
        source: ["https://harbour.example.org"],
        key: source.publicKey,
        secret: newSecret(),
        transports: ["direct"],
        exp: Date.now() + 60_000,
      }),
    );
    await (t as unknown as { afterSwitch(): Promise<void> }).afterSwitch();
    expect(round).toBe(3);
    expect(started).toEqual([expect.objectContaining({ healthy: true })]);
    t.stop();
  });

  it("forgets the source's moves in the organization it takes over, so it can move again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-move-forget-"));
    const file = join(dir, "cluster.db");
    const db = Database.open(file, { kind: "cluster" });
    db.run(
      `insert into machine_moves (id, state, transport, code_hash, created_at, updated_at, created_by, code_expires_at, source_key, undo_hours)
       values ('mov_fictional', 'switching', 'direct', 'h', '2026-11-13T23:43:18Z', '2026-11-13T23:44:14Z', 'usr_owner',
               '2026-11-14T23:43:18Z', 'k', 24)`,
    );
    db.close();
    forgetSourceMoves(file);
    const after = Database.open(file, { kind: "cluster" });
    expect(new MoveStore(after).latest()).toBeUndefined();
    after.close();
  });
});

describe("checking a Move file before activation", () => {
  async function fixture(
    o: { team?: boolean; sandbox?: string; version?: string; link?: boolean; pause?: boolean } = {},
  ) {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { tar } = await import("./target.js");
    const dir = mkdtempSync(join(tmpdir(), "tp-file-preview-"));
    const repo = join(dir, "export");
    mkdirSync(repo);
    writeFileSync(
      join(repo, "tpmove.json"),
      JSON.stringify({
        moveId: "mov_file",
        organization: { id: "wsp_wrong", name: "Untrusted trailer" },
        snapshot: "snapshot",
        bytes: 42,
      }),
    );
    if (o.link) (await import("node:fs")).symlinkSync("/tmp/fictional-outside", join(repo, "link"));
    const file = join(dir, "move.tpmove");
    await tar(
      repo,
      {
        moveId: "mov_file",
        organization: { id: "wsp_wrong", name: "Untrusted trailer" },
        snapshot: "snapshot",
        bytes: 42,
      },
      file,
    );
    const sourceKey = ed25519Pair();
    const code = encodeCode({
      v: 1,
      moveId: "mov_file",
      org: "Harbour",
      source: ["https://harbour.example.org"],
      key: sourceKey.publicKey,
      secret: newSecret(),
      transports: ["direct", "file"],
      exp: Date.now() + 60_000,
    });
    let restoreCalls = 0;
    let markStarted: () => void = () => {};
    const restoreStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const deps: MoveTargetDeps = {
      dataDir: dir,
      version: "0.0.0-nightly.93",
      fresh: () => true,
      personal: () => true,
      nodeSecretKey: () => Buffer.alloc(32),
      sandbox: () => ({ containers: false, vms: true }),
      restart: () => {
        throw new Error("must not restart in a preview");
      },
      restic: () =>
        ({
          restore: async (_id, opts) => {
            restoreCalls++;
            markStarted();
            if (o.pause)
              await new Promise<void>((_resolve, reject) => {
                if (!opts.signal) throw new Error("The restore needs a cancellation signal.");
                opts.signal.addEventListener("abort", () => reject(new Error("copy stopped")), {
                  once: true,
                });
              });
            mkdirSync(join(opts.target, "org"), { recursive: true });
            writeFileSync(
              join(opts.target, "manifest.json"),
              JSON.stringify({ turnpanelVersion: o.version ?? "0.0.0-nightly.93" }),
            );
            const db = Database.open(join(opts.target, "org", "cluster.db"), { kind: "cluster" });
            db.run(
              "insert into workspace (id, name, created_at) values ('wsp_harbour', 'Harbour', '2026-11-16')",
            );
            db.run(
              `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('usr_owner', 'Sam', 'sam@example.org', 1, '2026-11-16', '2026-11-16')`,
            );
            db.run(
              "insert into people (user_id, role, short_id, created_at) values ('usr_owner', 'owner', 'sam', '2026-11-16')",
            );
            if (o.team) {
              db.run(
                `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('usr_member', 'Alex', 'alex@example.org', 1, '2026-11-16', '2026-11-16')`,
              );
              db.run(
                "insert into people (user_id, role, short_id, created_at) values ('usr_member', 'member', 'alex', '2026-11-16')",
              );
            }
            if (o.sandbox) {
              db.run(
                "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values ('node_source', 'Source', 'key', 'fingerprint', 'linux', 'arm64', '2026-11-16')",
              );
              db.run(
                "insert into spaces (id, name, kind, home_node_id, created_at, sandbox) values ('spc_design', 'Design', 'regular', 'node_source', '2026-11-16', ?)",
                [o.sandbox],
              );
            }
            db.close();
            return { filesRestored: 1, filesSkipped: 0, bytesRestored: 42, totalFiles: 1, totalBytes: 42 };
          },
        }) as import("../backups/restic.js").ResticRunner,
    };
    const target = new MoveTarget(deps);
    return {
      target,
      file,
      code,
      dir,
      deps,
      sourceKey,
      restoreStarted,
      restoreCalls: () => restoreCalls,
      reload: () => new MoveTarget(deps),
    };
  }

  it("shows the decrypted identity, survives reload, and cancels without activating", async () => {
    const { target, code, file, dir, reload } = await fixture();
    const opened = await target.openFile(code, file);
    expect(opened.organization).toEqual({ id: "wsp_harbour", name: "Harbour" });
    expect(target.status()).toMatchObject({ state: "waiting_confirmation", transport: "file" });
    const resumed = reload();
    await resumed.resume();
    expect(resumed.status()).toMatchObject({
      state: "waiting_confirmation",
      organization: { name: "Harbour" },
    });
    resumed.stop();
    expect(target.abandon().state).toBe("none");
    expect((await import("node:fs")).existsSync(join(dir, ".restore-staging", "READY"))).toBe(false);
    // The same file can be checked again after cancellation.
    await expect(target.openFile(code, file)).resolves.toMatchObject({ transport: "file" });
    target.abandon();
  });

  it("refuses a team on Personal without dropping or remapping people", async () => {
    const { target, code, file } = await fixture({ team: true });
    await expect(target.openFile(code, file)).rejects.toThrow(/Personal supports one owner only/);
    expect(target.status().state).toBe("none");
  });

  it("shows unsupported containers but refuses activation before replacing the target", async () => {
    const { target, code, file } = await fixture({ sandbox: "container" });
    expect((await target.openFile(code, file)).spaces).toMatchObject([
      { sandbox: "container", startsOnTarget: false },
    ]);
    expect(() => target.importFile()).toThrow(/sandbox this target cannot run/);
    expect(target.status().state).toBe("waiting_confirmation");
    target.abandon();
  });

  it("refuses a snapshot made by a newer version", async () => {
    const { target, code, file } = await fixture({ version: "0.0.0-nightly.99" });
    await expect(target.openFile(code, file)).rejects.toThrow(/Update this target/);
  });
  it("explains an interrupted file check instead of leaving it copying forever", async () => {
    const { target, code, file, dir, reload } = await fixture();
    await target.openFile(code, file);
    const fs = await import("node:fs");
    const stateFile = join(dir, ".move-staging", "target.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state.status = "seeding";
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const interrupted = reload();
    await interrupted.resume();
    expect(interrupted.status()).toMatchObject({
      state: "failed",
      error: expect.stringContaining("interrupted"),
    });
    interrupted.abandon();
  });

  it("rejects archive links before extracting into the target", async () => {
    const { target, code, file } = await fixture({ link: true });
    await expect(target.openFile(code, file)).rejects.toThrow(/links or unsupported archive entries/);
    expect(target.status().state).toBe("none");
  });
  async function codeFixture(o: { team?: boolean; pause?: boolean }) {
    const f = await fixture(o);
    const reports: { errors: string[] }[] = [];
    const signed = (body: unknown) => {
      const text = JSON.stringify(body);
      return new Response(text, {
        headers: { "x-turnpanel-move-signature": signEd25519(f.sourceKey.privateKey, text) },
      });
    };
    f.deps.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/hello"))
        return signed({
          moveId: "mov_file",
          organization: { id: "wsp_harbour", name: "Harbour" },
          checkPhrase: "cube solid claim wet earn mercy",
          spaces: [],
          sizeBytes: 42,
          transport: "direct",
        });
      if (path.endsWith("/progress")) {
        reports.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
      return signed({
        state: "seeding",
        confirmed: true,
        snapshots: [{ id: "seed", phase: "seed", at: "2026-11-16", bytes: 42 }],
        switchRequested: false,
      });
    };
    await f.target.open(f.code);
    return { ...f, reports };
  }

  it("ends a refused team code move and reports the refusal without restoring it again", async () => {
    const f = await codeFixture({ team: true });
    await f.target.poll();
    expect(f.target.status()).toMatchObject({
      state: "failed",
      error: expect.stringContaining("Personal supports one owner only"),
    });
    expect(f.reports).toEqual([
      expect.objectContaining({ errors: [expect.stringContaining("Personal supports one owner only")] }),
    ]);
    await f.target.poll();
    expect(f.restoreCalls()).toBe(1);
    f.target.abandon();
  });

  it("cancels an active seed, waits for the restore to stop, then removes only its staging", async () => {
    const f = await codeFixture({ pause: true });
    const copy = f.target.poll();
    await f.restoreStarted;
    expect(f.target.abandon().state).toBe("cancelled");
    await copy;
    expect(f.target.status().state).toBe("none");
    expect(f.reports).toEqual([
      expect.objectContaining({ errors: [expect.stringContaining("cancelled on the target")] }),
    ]);
    expect((await import("node:fs")).existsSync(join(f.dir, ".move-staging"))).toBe(false);
  });
});
