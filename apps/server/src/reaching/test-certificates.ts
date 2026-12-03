// Certificate fixtures for tests. They shell out to `openssl`; tests skip when it is missing.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function opensslAvailable(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function inTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "tp-cert-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const openssl = (args: string[], cwd: string) => execFileSync("openssl", args, { cwd, stdio: "pipe" });

export interface Pem {
  certPem: string;
  keyPem: string;
}

export function selfSigned(domain: string, days = 90): Pem {
  return inTempDir((dir) => {
    openssl(
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        "k.pem",
        "-out",
        "c.pem",
        "-days",
        String(days),
        "-subj",
        `/CN=${domain}`,
        "-addext",
        `subjectAltName=DNS:${domain}`,
      ],
      dir,
    );
    return {
      certPem: readFileSync(join(dir, "c.pem"), "utf8"),
      keyPem: readFileSync(join(dir, "k.pem"), "utf8"),
    };
  });
}

/** A throwaway CA, so a fake ACME client can issue a certificate for whatever key the code under test generated. */
export function signCsr(csrPem: string | Buffer, domain: string, days = 90): string {
  return inTempDir((dir) => {
    openssl(
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        "ca.key",
        "-out",
        "ca.crt",
        "-days",
        "365",
        "-subj",
        "/CN=Test CA",
      ],
      dir,
    );
    writeFileSync(join(dir, "r.csr"), csrPem);
    writeFileSync(join(dir, "ext.cnf"), `subjectAltName=DNS:${domain}\n`);
    openssl(
      [
        "x509",
        "-req",
        "-in",
        "r.csr",
        "-CA",
        "ca.crt",
        "-CAkey",
        "ca.key",
        "-days",
        String(days),
        "-extfile",
        "ext.cnf",
        "-out",
        "leaf.crt",
      ],
      dir,
    );
    return readFileSync(join(dir, "leaf.crt"), "utf8");
  });
}
