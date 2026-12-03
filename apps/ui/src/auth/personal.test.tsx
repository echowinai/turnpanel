import { ApiError } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPersonalSession, resetPersonalSession, SETUP_FIRST, signInHere } from "./personal";

describe("asking for the owner's session", () => {
  const reload = vi.fn();
  beforeEach(() => {
    resetPersonalSession();
    reload.mockClear();
    window.sessionStorage.clear();
    vi.stubGlobal("location", { ...window.location, reload });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("posts once however many calls answer unauthenticated at the same time, then reloads", async () => {
    const postJson = vi.fn(async () => ({ personId: "usr_1" }));
    const results = await Promise.all([
      signInHere({ postJson }),
      signInHere({ postJson }),
      signInHere({ postJson }),
    ]);
    expect(postJson).toHaveBeenCalledTimes(1);
    expect(postJson).toHaveBeenCalledWith("/api/v1/personal/session", undefined);
    expect(results).toEqual(["reloading", "reloading", "reloading"]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("sends a computer that isn't set up to the wizard first, without making the one person", async () => {
    const postJson = vi.fn(async () => ({ personId: "usr_1" }));
    const getJson = vi.fn(async () => ({ needsOwner: true, variant: "personal" }));
    expect(await signInHere({ postJson, getJson })).toMatchObject({ ok: false, code: SETUP_FIRST });
    expect(postJson).not.toHaveBeenCalled();
    // The wizard asks by itself, from its first page on.
    expect(await signInHere({ postJson, getJson }, { setupFirst: false })).toBe("reloading");
    expect(postJson).toHaveBeenCalledTimes(1);
  });

  it("gives the server's reason when it refuses, and does not ask again", async () => {
    const postJson = vi.fn(async () => {
      throw new ApiError("forbidden", "Open TurnPanel on the computer it runs on.");
    });
    expect(await signInHere({ postJson })).toEqual({
      ok: false,
      code: "forbidden",
      message: "Open TurnPanel on the computer it runs on.",
    });
    await openPersonalSession({ postJson });
    expect(postJson).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it("asks again after a server that could not be reached", async () => {
    const postJson = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("unavailable", "Can't reach TurnPanel."))
      .mockResolvedValueOnce({ personId: "usr_1" });
    expect((await signInHere({ postJson })) as unknown).toMatchObject({ ok: false });
    expect(await signInHere({ postJson })).toBe("reloading");
  });

  it("does not reload twice in a row when the session did not help", async () => {
    const postJson = vi.fn(async () => ({ personId: "usr_1" }));
    expect(await signInHere({ postJson })).toBe("reloading");
    resetPersonalSession();
    expect((await signInHere({ postJson })) as unknown).toMatchObject({ ok: false, code: "unauthenticated" });
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
