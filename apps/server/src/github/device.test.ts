import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GithubDeviceFlow } from "./device.js";
import { GithubOAuth } from "./oauth.js";

const TOKEN = "gho_fictionalNativeToken0123456789";
const DEVICE = "fictional-private-device-code";
const flows: GithubDeviceFlow[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await Promise.all(flows.splice(0).map((flow) => flow.close()));
  vi.useRealTimers();
});
const authorization = {
  device_code: DEVICE,
  user_code: "ABCD-EFGH",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};
function setup(
  responses: unknown[] = [],
  options: { env?: Record<string, string>; start?: unknown; status?: number } = {},
) {
  const requests: { url: string; fields: Record<string, string>; signal?: AbortSignal | null }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    requests.push({
      url: String(url),
      fields: Object.fromEntries(new URLSearchParams(String(init?.body))),
      signal: init?.signal,
    });
    const body = String(url).endsWith("/device/code")
      ? (options.start ?? authorization)
      : (responses.shift() ?? { error: "authorization_pending" });
    return Response.json(body, { status: options.status ?? 200 });
  });
  const oauth = new GithubOAuth(
    loadServerConfig({ env: { TURNPANEL_GITHUB_BINARY: "/fictional/missing-gh", ...options.env } }),
    fetchImpl,
  );
  const save = vi.fn(
    async (
      _person: string,
      _result: { token: string },
      _new: boolean,
      _id: string | undefined,
      current: () => boolean,
    ) => {
      expect(current()).toBe(true);
      return "sam-example";
    },
  );
  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  const flow = new GithubDeviceFlow(oauth, save, Date.now, wait);
  flows.push(flow);
  return { flow, oauth, save, requests, fetchImpl };
}

it("signs in without gh, keeps device secrets private, obeys pending and slow_down, and saves only after approval", async () => {
  const { flow, save, requests } = setup([
    { error: "authorization_pending" },
    { error: "slow_down", interval: 12 },
    { access_token: TOKEN, token_type: "bearer" },
  ]);
  expect(await flow.available()).toBe(true);
  const state = await flow.start("usr_sam", "spc_alpha", false, "acct_example");
  expect(state).toMatchObject({
    userCode: "ABCD-EFGH",
    verificationUri: "https://github.com/login/device",
    status: "pending",
    interval: 5,
  });
  expect(JSON.stringify(state)).not.toContain(DEVICE);
  expect(() => flow.get("usr_priya", "spc_alpha", state.id)).toThrow();
  expect(() => flow.get("usr_sam", "spc_beta", state.id)).toThrow();
  expect(requests[0]).toMatchObject({
    url: "https://github.com/login/device/code",
    fields: { client_id: "178c6fc778ccc68e1d6a", scope: "repo workflow read:org gist" },
  });
  const completed = vi.fn();
  flow.onFinished("usr_sam", "spc_alpha", state.id, completed);
  await vi.advanceTimersByTimeAsync(4999);
  expect(requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(requests[1]?.fields).toEqual({
    client_id: "178c6fc778ccc68e1d6a",
    device_code: DEVICE,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(flow.get("usr_sam", "spc_alpha", state.id).interval).toBe(12);
  await vi.advanceTimersByTimeAsync(11999);
  expect(save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(flow.get("usr_sam", "spc_alpha", state.id)).toMatchObject({
    status: "approved",
    login: "sam-example",
  });
  expect(save).toHaveBeenCalledWith("usr_sam", { token: TOKEN }, false, "acct_example", expect.any(Function));
  expect(completed).toHaveBeenCalledOnce();
  const late = vi.fn();
  flow.onFinished("usr_sam", "spc_alpha", state.id, late);
  expect(late).toHaveBeenCalledOnce();
});
it.each([
  ["access_denied", "denied"],
  ["expired_token", "expired"],
  ["device_flow_disabled", "failed"],
])("reports %s safely", async (error, status) => {
  const { flow, save } = setup([{ error, error_description: "private provider output" }]);
  const state = await flow.start("usr_sam", "spc_alpha");
  await vi.advanceTimersByTimeAsync(5000);
  expect(flow.get("usr_sam", "spc_alpha", state.id)).toMatchObject({ status });
  expect(JSON.stringify(flow.get("usr_sam", "spc_alpha", state.id))).not.toContain("private provider output");
  expect(save).not.toHaveBeenCalled();
});
it.each(["cancel", "close", "supersede"])("%s prevents late approval", async (action) => {
  const { flow, save, requests } = setup([{ access_token: TOKEN, token_type: "bearer" }]);
  const state = await flow.start("usr_sam", "spc_alpha");
  if (action === "cancel") flow.cancel("usr_sam", "spc_alpha", state.id);
  else if (action === "close") await flow.close();
  else await flow.start("usr_sam", "spc_alpha");
  expect(requests[0]?.signal?.aborted).toBe(true);
  if (action === "cancel") {
    await vi.advanceTimersByTimeAsync(5000);
    expect(flow.get("usr_sam", "spc_alpha", state.id).status).toBe("cancelled");
  }
  expect(save).not.toHaveBeenCalled();
});
it("expires at the provider deadline without another poll", async () => {
  const { flow, save, requests } = setup([], { start: { ...authorization, expires_in: 3 } });
  const state = await flow.start("usr_sam", "spc_alpha");
  await vi.advanceTimersByTimeAsync(3000);
  expect(flow.get("usr_sam", "spc_alpha", state.id).status).toBe("expired");
  expect(requests).toHaveLength(1);
  expect(save).not.toHaveBeenCalled();
});
it("blocks air-gapped sign-in without any HTTP request", async () => {
  const { flow, fetchImpl } = setup([], { env: { TURNPANEL_AIR_GAP: "on" } });
  expect(await flow.available()).toBe(false);
  await expect(flow.start("usr_sam", "spc_alpha")).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
  expect(fetchImpl).not.toHaveBeenCalled();
});
it.each([
  { ...authorization, verification_uri: "https://unrelated.example/login/device" },
  { ...authorization, interval: -1 },
  { error: "device_flow_disabled" },
])("rejects invalid authorization responses", async (start) => {
  const { flow, save } = setup([], { start });
  await expect(flow.start("usr_sam", "spc_alpha")).rejects.toThrow(/personal access token/);
  expect(save).not.toHaveBeenCalled();
});
it("uses configured Enterprise endpoints without redirects or ambient authorization", async () => {
  const { flow, requests, fetchImpl } = setup([], {
    env: { TURNPANEL_GITHUB_HOST: "git.example.test" },
    start: { ...authorization, verification_uri: "https://git.example.test/login/device" },
  });
  await flow.start("usr_sam", "spc_alpha");
  expect(requests[0]?.url).toBe("https://git.example.test/login/device/code");
  expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
    redirect: "error",
    headers: { accept: "application/json" },
  });
  expect(fetchImpl.mock.calls[0]?.[1]?.headers).not.toHaveProperty("authorization");
});

it("does not save approval arriving after cancellation of an in-flight poll", async () => {
  const { flow, fetchImpl, save } = setup();
  let resolve!: (response: Response) => void;
  const waiting = new Promise<Response>((done) => {
    resolve = done;
  });
  let signal: AbortSignal | null | undefined;
  fetchImpl.mockImplementationOnce(async () => Response.json(authorization));
  fetchImpl.mockImplementationOnce(async (_url, init) => {
    signal = init?.signal;
    return waiting;
  });
  const state = await flow.start("usr_sam", "spc_alpha");
  await vi.advanceTimersByTimeAsync(5000);
  flow.cancel("usr_sam", "spc_alpha", state.id);
  resolve(Response.json({ access_token: TOKEN, token_type: "bearer" }));
  await flow.close();
  expect(signal?.aborted).toBe(true);
  expect(save).not.toHaveBeenCalled();
});
