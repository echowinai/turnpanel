import { beforeEach, expect, it } from "vitest";
import { alwaysAllowConfirmed, confirmTypedAlwaysAllow, rememberAlwaysAllow } from "./always-allow";

beforeEach(() => window.localStorage.clear());

it("remembers a confirmation per job or space", () => {
  expect(alwaysAllowConfirmed("job:job_1")).toBe(false);
  rememberAlwaysAllow("job:job_1");
  expect(alwaysAllowConfirmed("job:job_1")).toBe(true);
  expect(alwaysAllowConfirmed("job:job_2")).toBe(false);
  expect(alwaysAllowConfirmed("space:spc_1")).toBe(false);
});

it("warns on the first typed ask and goes ahead on the second, then never asks again in that job", () => {
  expect(confirmTypedAlwaysAllow("job:job_3")).toBe(false);
  expect(confirmTypedAlwaysAllow("job:job_3")).toBe(true);
  expect(alwaysAllowConfirmed("job:job_3")).toBe(true);
  expect(confirmTypedAlwaysAllow("job:job_3")).toBe(true);
});
