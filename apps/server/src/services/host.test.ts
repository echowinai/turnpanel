import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHostEnvironment } from "@turnpanel/config";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { ServiceSupervisor } from "./supervisor.js";

/** Real processes on this computer, as on Computer or a local space. */
describe.skipIf(process.platform === "win32")("services on the host", () => {
  let dir: string;
  let db: Database;
  const sups: ServiceSupervisor[] = [];
  afterEach(async () => {
    for (const s of sups.splice(0)) await s.close({ stopProcesses: true });
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const make = () => {
    const launcher = new HostLauncher(loadHostEnvironment());
    const sup = new ServiceSupervisor({
      spaceId: "spc_lab",
      db,
      hub: { publish: () => {} },
      processes: () => ({ start: (o) => launcher.start({ ...o, jobId: o.key, killGroupOnExit: true }) }),
      online: () => true,
      prepare: async () => ({ env: { GREETING: "hello" }, redact: [] }),
      linuxUser: () => "ignored",
      defaultCwd: dir,
      logDir: join(dir, "logs"),
      probe: async () => true,
    });
    sups.push(sup);
    return sup;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (what: () => boolean, ms = 8000) => {
    for (let t = 0; t < ms && !what(); t += 50) await new Promise((r) => setTimeout(r, 50));
    return what();
  };
  const by = { type: "person" as const, id: "usr_sam", personId: "usr_sam" };

  it("recovers from crashes by its policy, then gives up; starts again with the space; stops its whole tree", async () => {
    dir = mkdtempSync(join(tmpdir(), "tp-services-host-"));
    db = Database.openMemory("space");
    const sup = make();
    const pidFile = join(dir, "child.pid");

    await sup.create(
      { name: "flaky", command: "echo $GREETING; exit 3", restart: { maxRetries: 1, backoffSeconds: 1 } },
      by,
      { start: true },
    );
    expect(await until(() => sup.get("flaky").status === "failed")).toBe(true);
    expect(sup.get("flaky")).toMatchObject({ restartCount: 1, lastExitCode: 3 });
    expect(sup.tail("flaky", 50).lines.filter((l) => l.text === "hello")).toHaveLength(2);

    await sup.create({ name: "tree", command: `sleep 60 & echo $! > ${pidFile}; wait` }, by, { start: true });
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")).toBe(true);
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);

    // TurnPanel stops (processes on the host go with it) and starts again: the space starts with it.
    await sup.close({ stopProcesses: true });
    expect(await until(() => !alive(child))).toBe(true);
    rmSync(pidFile);
    const next = make();
    await next.reconcile("boot");
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")).toBe(true);
    const again = Number(readFileSync(pidFile, "utf8"));
    expect(next.get("tree").status).toBe("running");
    // A failed service starts again with the space too.
    expect(
      await until(() => next.tail("flaky", 50).lines.filter((l) => l.text === "hello").length >= 3),
    ).toBe(true);

    await next.delete("tree");
    expect(await until(() => !alive(again))).toBe(true);
  }, 30_000);
});
