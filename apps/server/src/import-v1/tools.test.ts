import * as importTools from "@turnpanel/api/tools/import";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { type ImportRig, makeRig } from "./test-kit.js";
import { registerImportTools } from "./tools.js";

const ADA = "usr_ada"; // workspace admin
const PRIYA = "usr_priya"; // member

let rig: ImportRig | undefined;
afterEach(() => rig?.close());

function setup() {
  rig = makeRig();
  const facts = new FakeFacts().person(ADA, "admin").person(PRIYA, "member");
  const registry = new ToolRegistry(
    new Broker(facts),
    new MemoryAudit(),
    Object.values(importTools).filter(
      (v) => typeof v === "object" && "exposure" in v,
    ) as ConstructorParameters<typeof ToolRegistry>[2],
  );
  registerImportTools(registry, { importer: rig.importer });
  return (principal: ReturnType<typeof session>, tool: string, input: unknown = {}) =>
    registry.call({ principal, tool, input });
}

describe("import tools", () => {
  it("serve organization admins in a session: detect, start, status, report", async () => {
    const call = setup();
    const found = (await call(session(ADA), "import.detect")) as importTools.ImportDetection;
    expect(found.found).toBe(true);
    const started = (await call(session(ADA), "import.start", {})) as importTools.ImportStatus;
    expect(started.state).toBe("running");
    await rig?.importer.idle();
    expect(((await call(session(ADA), "import.status")) as importTools.ImportStatus).state).toBe("complete");
    const report = importTools.importReportView.parse(await call(session(ADA), "import.report"));
    expect(report.complete).toBe(true);
  });

  it("refuse members, API keys and job tokens", async () => {
    const call = setup();
    for (const tool of ["import.detect", "import.start", "import.status", "import.report"]) {
      await expect(call(session(PRIYA), tool)).rejects.toMatchObject({ code: "forbidden" });
      await expect(call(apiKey(ADA, "manage", ["spc_alpha"]), tool)).rejects.toMatchObject({
        code: expect.any(String),
      });
      await expect(call(jobToken(ADA, "spc_alpha"), tool)).rejects.toMatchObject({
        code: expect.any(String),
      });
    }
    expect(rig?.importer.status().state).toBe("idle");
  });
});
