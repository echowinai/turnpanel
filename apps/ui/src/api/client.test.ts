import { ApiError } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { createApiClient, toolPath } from "./client";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function clientWith(respond: () => Response | Promise<Response>) {
  const fetch = vi.fn(async () => respond());
  return { api: createApiClient({ fetch: fetch as unknown as typeof globalThis.fetch }), fetch };
}

describe("callTool", () => {
  it("posts workspace tools to /api/v1/tools/<name> and space tools to the space's path", async () => {
    expect(toolPath("spaces.list")).toBe("/api/v1/tools/spaces.list");
    expect(toolPath("jobs.list", "spc_marketing")).toBe("/api/v1/spaces/spc_marketing/tools/jobs.list");

    const { api, fetch } = clientWith(() => json(200, { items: [], next: null }));
    await api.callTool("jobs.list", { includeArchived: true }, { space: "spc_marketing" });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/spaces/spc_marketing/tools/jobs.list");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ includeArchived: true });
  });

  it("returns the parsed body on success", async () => {
    const { api } = clientWith(() => json(200, { items: [] }));
    await expect(api.callTool("spaces.list", {})).resolves.toEqual({ items: [] });
  });

  it("turns an error body into an ApiError with its code, message and details", async () => {
    const { api } = clientWith(() =>
      json(403, {
        code: "forbidden",
        message: "Only space admins can do this.",
        details: { role: "member" },
      }),
    );
    const error = await api.callTool("spaces.list", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: "forbidden",
      message: "Only space admins can do this.",
      details: { role: "member" },
      status: 403,
    });
  });

  it("reports unauthenticated so the app can send the person to sign in", async () => {
    const { api } = clientWith(() => json(401, { code: "unauthenticated", message: "Sign in to continue." }));
    await expect(api.callTool("spaces.list", {})).rejects.toMatchObject({ code: "unauthenticated" });
  });

  it("still gives a plain ApiError when the body isn't ours (a proxy error page)", async () => {
    const { api } = clientWith(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    const error = await api.callTool("spaces.list", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "unavailable" });
    expect((error as ApiError).message).toMatch(/try again/i);
  });

  it("says the server can't be reached when the network fails", async () => {
    const { api } = clientWith(() => {
      throw new TypeError("Failed to fetch");
    });
    await expect(api.callTool("spaces.list", {})).rejects.toMatchObject({ code: "unavailable" });
  });

  it("refuses a space tool called without a space", async () => {
    const { api } = clientWith(() => json(200, {}));
    await expect(api.callTool("jobs.list", {})).rejects.toThrow(/space/);
  });
});

describe("postJson", () => {
  it("uses the message from an auth-style error body", async () => {
    const { api } = clientWith(() =>
      json(401, { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }),
    );
    await expect(api.postJson("/api/auth/sign-in/email", {})).rejects.toMatchObject({
      code: "unauthenticated",
      message: "Invalid email or password",
    });
  });
});
