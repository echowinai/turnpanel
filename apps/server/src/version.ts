import { readFileSync } from "node:fs";

/** This package's version: the release version a build stamps into package.json, 0.0.0 in a build from source. */
export function serverVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
