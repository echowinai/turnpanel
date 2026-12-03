import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

/** The host's view of one process: resident memory and CPU time. Zeros when it cannot be read. */
export function processUsage(pid: number): { rssBytes: number; cpuSeconds: number } {
  try {
    if (os.platform() === "linux") {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const kb = /VmRSS:\s+(\d+)/.exec(status)?.[1];
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields after the parenthesised command name; utime and stime are 14 and 15 (1-based), in clock ticks (100 Hz).
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ticks = Number(fields[11]) + Number(fields[12]);
      return { rssBytes: Number(kb ?? 0) * 1024, cpuSeconds: ticks / 100 };
    }
    if (os.platform() === "win32") {
      // tasklist's last column is the working set ("12,345 K"; the separator depends on the locale). It gives no CPU time.
      const row = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
      }).trim();
      const kilobytes = Number((/"([^"]*)"$/.exec(row)?.[1] ?? "").replace(/\D/g, ""));
      return { rssBytes: (Number.isFinite(kilobytes) ? kilobytes : 0) * 1024, cpuSeconds: 0 };
    }
    const out = execFileSync("ps", ["-o", "rss=,time=", "-p", String(pid)], { encoding: "utf8" })
      .trim()
      .split(/\s+/);
    const [rss, time] = out;
    const parts = (time ?? "0").split(/[:.]/).map(Number);
    const seconds = parts.length === 3 ? (parts[0] ?? 0) * 60 + (parts[1] ?? 0) + (parts[2] ?? 0) / 100 : 0;
    return { rssBytes: Number(rss ?? 0) * 1024, cpuSeconds: seconds };
  } catch {
    return { rssBytes: 0, cpuSeconds: 0 };
  }
}

export function directorySize(dir: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) total += directorySize(p);
      else if (entry.isFile()) total += lstatSync(p).size;
    }
  } catch {
    // A folder that vanished while measuring counts as empty.
  }
  return total;
}
