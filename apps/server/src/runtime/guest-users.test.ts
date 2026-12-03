import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { GuestUsers } from "./guest-users.js";
import type { GuestAgentClient } from "./types.js";

function agent(opts: { fail?: () => Error | undefined } = {}) {
  const ensured: string[] = [];
  const handlers = new Set<(up: boolean) => void>();
  const client = {
    ensureUser: async (input: { user: string; uid: number; displayName: string }) => {
      await new Promise((r) => setTimeout(r, 1));
      const error = opts.fail?.();
      if (error) throw error;
      ensured.push(`${input.user} ${input.uid} ${input.displayName}`);
    },
    onConnection: (h: (up: boolean) => void) => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
  } as unknown as GuestAgentClient;
  const connection = (up: boolean) => {
    for (const h of handlers) h(up);
  };
  return { client, ensured, connection };
}

const users = () => new GuestUsers((spaceId, user) => ({ uid: 2001, displayName: `${user} of ${spaceId}` }));

describe("making members' Linux users in a VM", () => {
  it("asks the agent once per user while the connection lasts, even for calls at the same time", async () => {
    const a = agent();
    const g = users();
    await Promise.all([g.ensure("spc_a", a.client, "m-sam"), g.ensure("spc_a", a.client, "m-sam")]);
    await g.ensure("spc_a", a.client, "m-sam");
    await g.ensure("spc_a", a.client, "m-ada");
    expect(a.ensured).toEqual(["m-sam 2001 m-sam of spc_a", "m-ada 2001 m-ada of spc_a"]);
  });

  it("asks again after the VM restarts or is rebuilt, which drops the connection", async () => {
    const a = agent();
    const g = users();
    await g.ensure("spc_a", a.client, "m-sam");
    a.connection(false);
    a.connection(true);
    await g.ensure("spc_a", a.client, "m-sam");
    expect(a.ensured).toHaveLength(2);
  });

  it("never asks for root, which every VM has", async () => {
    const a = agent();
    await users().ensure("spc_a", a.client, "root");
    expect(a.ensured).toEqual([]);
  });

  it("doesn't remember a failure, and words it for a person", async () => {
    let fail = true;
    const a = agent({ fail: () => (fail ? new ApiError("internal", "useradd: exit status 10") : undefined) });
    const g = users();
    await expect(g.ensure("spc_a", a.client, "m-sam")).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/couldn't be set up.*Try again/),
    });
    fail = false;
    await g.ensure("spc_a", a.client, "m-sam");
    expect(a.ensured).toHaveLength(1);
  });

  it("passes on a VM that is offline as it is", async () => {
    const offline = new ApiError("space_offline", "The space's VM isn't running.");
    const a = agent({ fail: () => offline });
    await expect(users().ensure("spc_a", a.client, "m-sam")).rejects.toBe(offline);
  });

  it("ensures again and retries once when the agent still has no such user", async () => {
    const a = agent();
    const g = users();
    let calls = 0;
    const result = await g.as("spc_a", a.client, "m-sam", async () => {
      calls++;
      if (calls === 1)
        throw new ApiError(
          "not_found",
          'user "m-sam" does not exist in this space. Call users.ensure first.',
        );
      return "listed";
    });
    expect(result).toBe("listed");
    expect(a.ensured).toHaveLength(2);
  });

  it("never lets the agent's missing-user message through", async () => {
    const a = agent();
    const missing = () => {
      throw new ApiError("not_found", 'user "m-sam" does not exist in this space. Call users.ensure first.');
    };
    const error = await users()
      .as("spc_a", a.client, "m-sam", async () => missing())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "unavailable" });
    expect((error as Error).message).not.toMatch(/users\.ensure/);
  });

  it("leaves other errors alone", async () => {
    const a = agent();
    const gone = new ApiError("not_found", "no such file or directory");
    await expect(
      users().as("spc_a", a.client, "m-sam", async () => {
        throw gone;
      }),
    ).rejects.toBe(gone);
    expect(a.ensured).toHaveLength(1);
  });
});
