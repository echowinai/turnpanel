// @vitest-environment node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";
import { findChrome } from "../testing/chrome";

const chrome = findChrome();

it.skipIf(!chrome)(
  "keeps the Director chat and its controls usable as the real viewport changes",
  async () => {
    await promisify(execFile)(process.execPath, ["scripts/smoke-director-layout.mjs"], {
      env: { ...process.env, CHROMIUM_PATH: chrome ?? undefined },
      timeout: 85_000,
    });
  },
  90_000,
);
