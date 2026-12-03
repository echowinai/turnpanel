import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SpaceSecrets } from "../secrets/store.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { secretCredentials } from "./settings.js";

function setup() {
  const space = Database.openMemory("space");
  const cluster = Database.openMemory("cluster");
  const spaceSecrets = new SpaceSecrets(() => space, randomBytes(32));
  const workspaceSecrets = new WorkspaceSecrets(cluster, randomBytes(32));
  return { spaceSecrets, workspaceSecrets, creds: secretCredentials({ spaceSecrets, workspaceSecrets }) };
}

const put = (t: ReturnType<typeof setup>, scope: "person" | "space", userId: string | null, value: string) =>
  t.spaceSecrets
    .secrets("spc_alpha")
    .put({ name: "voice.gemini", scope, userId, binding: { mode: "broker" }, value, by: "usr_sam" });

describe("where the Gemini key comes from", () => {
  it("has none until someone adds one", () => {
    expect(setup().creds.gemini("usr_sam", "spc_alpha")).toBeUndefined();
  });

  it("prefers the person's own key, then the space's, then an organization key shared with the space", () => {
    const t = setup();
    t.workspaceSecrets.put({
      name: "voice.gemini",
      value: "workspace-key",
      binding: { mode: "broker" },
      by: "usr_sam",
      spaceIds: ["spc_alpha"],
    });
    expect(t.creds.gemini("usr_sam", "spc_alpha")).toEqual({ key: "workspace-key", source: "workspace" });
    expect(t.creds.gemini("usr_sam", "spc_beta")).toBeUndefined();
    put(t, "space", null, "space-key");
    expect(t.creds.gemini("usr_priya", "spc_alpha")).toEqual({ key: "space-key", source: "space" });
    put(t, "person", "usr_sam", "sams-key");
    expect(t.creds.gemini("usr_sam", "spc_alpha")).toEqual({ key: "sams-key", source: "person" });
    expect(t.creds.gemini("usr_priya", "spc_alpha")?.source).toBe("space");
  });
});
