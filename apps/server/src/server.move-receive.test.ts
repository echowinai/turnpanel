import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startOwnerServer } from "./testing/owner-server.js";

/** HTTP checks use the same composed eligibility decision as the move engine and Settings. */
describe("receiving on an empty configured installation", () => {
  it.each(["personal", "server"])(
    "allows %s's setup owner but requires the owner's session",
    async (variant) => {
      const target = await startOwnerServer({
        env: { TURNPANEL_VARIANT: variant },
        signIn: variant !== "personal",
      });
      try {
        if (variant === "personal") {
          const session = await target.api("/api/v1/personal/session", {});
          expect(session.status).toBe(200);
          const cookie = (session.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
          const eligible = await target.api<{ eligible: boolean }>("/api/v1/setup/move/eligibility");
          expect(eligible.body).toMatchObject({ eligible: true, personal: true });
          const opened = await fetch(`${target.server.url}/api/v1/setup/move/open`, {
            method: "POST",
            headers: { "content-type": "application/json", cookie },
            body: JSON.stringify({ code: "wrong" }),
          });
          expect(opened.status).toBe(400); // Passes the owner and empty-install guards, then rejects the code.
        } else {
          expect((await target.api("/api/v1/setup/move/eligibility")).body).toMatchObject({
            eligible: true,
            personal: false,
          });
          expect((await target.api("/api/v1/setup/move/open", { code: "wrong" })).status).toBe(400);
        }
        const anonymous = await fetch(`${target.server.url}/api/v1/setup/move/open`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "wrong" }),
        });
        expect(anonymous.status).toBe(403);
        const computer = join(target.dataDir, "super", target.server.nodeId, "work");
        mkdirSync(computer, { recursive: true });
        writeFileSync(join(computer, "keep.txt"), "existing work");
        expect((await target.api("/api/v1/setup/move/eligibility")).body).toMatchObject({ eligible: false });
        expect((await target.api("/api/v1/setup/move/open", { code: "wrong" })).status).toBe(409);
      } finally {
        await target.server.stop();
      }
    },
  );
});
