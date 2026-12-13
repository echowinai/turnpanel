import { describe, expect, it } from "vitest";
import { overview } from "./overview.js";

describe("Director overview", () => {
  it("keeps resource names and state, omits sensitive fields and reports partial lists", async () => {
    const result = await overview(
      {
        call: async (name, _, space) => {
          if (name === "spaces.list")
            return {
              items: [
                { id: "spc_private", kind: "director" },
                { id: "spc_public", name: "Website", status: "running" },
              ],
            };
          if (space !== "spc_public") throw new Error("Unexpected space");
          if (name === "jobs.list")
            return {
              items: [{ id: "job_a", title: "Release", status: "idle", tasks: [{ status: "running" }] }],
              next: "cursor",
            };
          if (name === "services.list")
            return {
              items: [
                {
                  id: "svc_a",
                  name: "Preview",
                  status: "running",
                  authorization: { state: "member" },
                  definition: { command: "private command" },
                },
              ],
            };
          if (name === "skills.find")
            return { items: [{ name: "review", thirdParty: true }, { name: "other" }] };
          if (name === "automations.list")
            return { items: [{ id: "aut_a", name: "Audit", status: "active", lastRunStatus: "failed" }] };
          throw new Error("unavailable");
        },
      },
      1,
    );
    expect(result.spaces).toHaveLength(1);
    expect(result.spaces[0]).toMatchObject({
      id: "spc_public",
      unavailable: ["apps"],
      more: ["jobs", "skills"],
      resources: [
        { kind: "jobs", status: "running" },
        { kind: "services", name: "Preview" },
        { kind: "automations", status: "failed" },
        { kind: "skills", status: "unreviewed" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("private command");
  });
});
