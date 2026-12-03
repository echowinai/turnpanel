import { spawn } from "node:child_process";

/**
 * Start a process that, until `ms` have passed, keeps moving the folder or file at `path` away, putting a link to
 * `target` in its place for a moment and then undoing it: what a job writing the same folder from its VM could do at any moment.
 */
export function swapper(path: string, target: string, ms: number): Promise<void> {
  const script = `
    const fs = require("node:fs");
    const [path, target, ms] = process.argv.slice(1);
    const end = Date.now() + Number(ms);
    while (Date.now() < end) {
      try { fs.renameSync(path, path + ".away"); } catch { continue; }
      try { fs.symlinkSync(target, path); for (let i = 0; i < 200; i++); fs.unlinkSync(path); } catch {}
      try { fs.renameSync(path + ".away", path); } catch {}
      for (let i = 0; i < 200; i++);
    }`;
  const child = spawn(process.execPath, ["-e", script, path, target, String(ms)], { stdio: "ignore" });
  return new Promise((done) => child.on("exit", () => done()));
}
