import { readFileSync } from "node:fs";
import { request } from "node:http";
import { ADMIN_KEY_HEADER, type AdminLine, adminKeyPath, adminSocketPath } from "@turnpanel/api/admin";

/** Runs a host command over a node's admin socket the way the `turnpanel` CLI does, for tests. */
export interface HostResult {
  code: number;
  out: string;
  err: string;
}

export function hostCommand(dataDir: string, command: string, args: string[] = []): Promise<HostResult> {
  const key = readFileSync(adminKeyPath(dataDir), "utf8").trim();
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: adminSocketPath(dataDir),
        path: "/admin/run",
        method: "POST",
        headers: { [ADMIN_KEY_HEADER]: key },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          text += c;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(`${res.statusCode}: ${text}`));
          const result: HostResult = { code: 1, out: "", err: "" };
          for (const line of text.split("\n").filter(Boolean)) {
            const l = JSON.parse(line) as AdminLine;
            if (l.type === "out") result.out += l.text;
            else if (l.type === "err") result.err += l.text;
            else result.code = l.code;
          }
          resolve(result);
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ command, args }));
  });
}
