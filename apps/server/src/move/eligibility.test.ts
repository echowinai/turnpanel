import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { receiveEligibility } from "./eligibility.js";

const fixture = () => {
  const cluster = Database.openMemory("cluster");
  const computer = Database.openMemory("space");
  const computerDir = mkdtempSync(join(tmpdir(), "tp-empty-move-"));
  return { cluster, computer, computerDir, personal: true };
};

describe("empty receive target", () => {
  it("allows an empty Computer but refuses its files without deleting them", () => {
    const d = fixture();
    try {
      expect(receiveEligibility(d).eligible).toBe(true);
      mkdirSync(join(d.computerDir, "work"));
      writeFileSync(join(d.computerDir, "work", "notes.txt"), "keep");
      expect(receiveEligibility(d)).toMatchObject({
        eligible: false,
        reason: expect.stringContaining("files"),
      });
    } finally {
      d.cluster.close();
      d.computer.close();
    }
  });

  it("rejects Computer tools even when no regular spaces exist", () => {
    const d = fixture();
    try {
      d.computer.run("insert into space_settings (key, value) values ('test', '{}')");
      // Environment variables are work even without a job or a regular space.
      d.computer.run("insert into env_vars (name, value, scope) values ('EXAMPLE', 'kept', 'space')");
      expect(receiveEligibility(d)).toMatchObject({ eligible: false });
    } finally {
      d.cluster.close();
      d.computer.close();
    }
  });
});
