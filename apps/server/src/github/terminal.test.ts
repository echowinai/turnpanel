import { expect, it, vi } from "vitest";
import { prepareGithubTerminal } from "./terminal.js";

it.each(["removed", "air-gap", "missing-cli", "refresh-failed"])(
  "still prepares a terminal without GitHub credentials when %s",
  async (reason) => {
    const env: Record<string, string> = {
      REGION: "fictional-region",
      GH_TOKEN: "old-token",
      GITHUB_TOKEN: "old-token",
      GH_ENTERPRISE_TOKEN: "old-token",
      GITHUB_ENTERPRISE_TOKEN: "old-token",
    };
    const refresh = vi.fn(async () => {
      throw Error(reason);
    });
    await expect(
      prepareGithubTerminal({
        personId: "usr_sam",
        spaceId: "spc_alpha",
        env,
        redact: [],
        client: {
          host: () => "github.com",
          unavailable: () => (reason === "air-gap" ? "Air-gapped" : undefined),
        },
        accounts: {
          current: () => ({
            token: "old-token",
            user: {
              id: 11,
              login: "sam-example",
              name: null,
              method: "device",
              cliSecretId: "secret_example",
            },
          }),
          rememberToken: () => {},
        },
        selections: {
          resolve: () => {
            if (reason === "removed") throw Error("removed");
            return undefined;
          },
          metadata: () => undefined,
        },
        cli: { refresh },
      }),
    ).resolves.toBeUndefined();
    expect(env).toEqual({ REGION: "fictional-region" });
    if (reason === "air-gap" || reason === "removed") expect(refresh).not.toHaveBeenCalled();
  },
);

it("delivers the chosen account to a new terminal and preserves explicit space-secret precedence", async () => {
  const refresh = vi.fn(async () => "refreshed-work-token");
  const env: Record<string, string> = { GH_TOKEN: "personal-token" };
  const redact: { name: string; value: string }[] = [];
  const common = {
    personId: "usr_sam",
    spaceId: "spc_alpha",
    env,
    redact,
    client: { host: () => "git.example.org", unavailable: () => undefined },
    accounts: {
      current: () => ({ token: "personal-token", user: { id: 22, login: "sam-personal", name: null } }),
      rememberToken: () => {},
    },
    cli: { refresh },
  };
  await prepareGithubTerminal({
    ...common,
    selections: {
      resolve: () => ({ secretId: "account_work", value: "work-token", ownerId: "usr_sam" }),
      metadata: () => ({ method: "device", cliSecretId: "secret_work", host: "git.example.org" }),
    },
  });
  expect(env).toMatchObject({
    GH_TOKEN: "refreshed-work-token",
    GH_ENTERPRISE_TOKEN: "refreshed-work-token",
    GH_HOST: "git.example.org",
  });
  expect(redact).toContainEqual({ name: "GH_TOKEN", value: "refreshed-work-token" });
  refresh.mockClear();
  env.GH_TOKEN = "explicit-space-token";
  await prepareGithubTerminal({
    ...common,
    selections: { resolve: () => undefined, metadata: () => undefined },
  });
  expect(env.GH_TOKEN).toBe("explicit-space-token");
  expect(refresh).not.toHaveBeenCalled();
});
