import { ApiError } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";

// Public GitHub CLI OAuth app id, from cli/cli internal/authflow/flow.go. No client secret is needed.
const CLIENT_ID = "178c6fc778ccc68e1d6a";
export const GITHUB_SCOPES = ["repo", "workflow", "read:org", "gist"];

/** Native device authorization. No browser, subprocess, ambient credentials or credential files. */
export class GithubOAuth {
  constructor(
    private readonly config: ServerConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  enabled(): boolean {
    return !("off" in endpoint("githubOAuth", this.config));
  }
  async available(): Promise<boolean> {
    return this.enabled();
  }
  private address(): string {
    const address = endpoint("githubOAuth", this.config);
    if ("off" in address) throw new ApiError("unavailable_in_air_gap", "GitHub sign-in is switched off.");
    return address.url;
  }
  private async post(path: string, fields: Record<string, string>, signal: AbortSignal) {
    const response = await this.fetchImpl(new URL(path, this.address()), {
      method: "POST",
      headers: { accept: "application/json", "user-agent": "TurnPanel" },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      redirect: "error",
    });
    if (!response.ok)
      throw new ApiError(
        "unavailable",
        "GitHub did not answer. Retry or use a personal access token instead.",
      );
    return (await response.json()) as Record<string, unknown>;
  }
  async start(signal: AbortSignal) {
    const body = await this.post("/login/device/code", { scope: GITHUB_SCOPES.join(" ") }, signal);
    const url = typeof body.verification_uri === "string" ? new URL(body.verification_uri) : undefined;
    if (
      typeof body.device_code !== "string" ||
      !body.device_code ||
      typeof body.user_code !== "string" ||
      !body.user_code ||
      !url ||
      url.origin !== new URL(this.address()).origin ||
      url.pathname !== "/login/device" ||
      typeof body.expires_in !== "number" ||
      body.expires_in <= 0 ||
      !Number.isFinite(body.expires_in) ||
      (body.interval !== undefined &&
        (typeof body.interval !== "number" || body.interval <= 0 || !Number.isFinite(body.interval)))
    )
      throw new ApiError(
        "unavailable",
        "Device sign-in is unavailable on this host. Use a personal access token instead.",
      );
    return {
      deviceCode: body.device_code,
      userCode: body.user_code,
      verificationUri: url.toString(),
      expiresIn: Math.min(body.expires_in, 900),
      interval: typeof body.interval === "number" ? body.interval : 5,
    };
  }
  async poll(deviceCode: string, signal: AbortSignal) {
    const body = await this.post(
      "/login/oauth/access_token",
      {
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      },
      signal,
    );
    if (typeof body.access_token === "string" && body.access_token && body.token_type === "bearer") {
      if (body.refresh_token || body.expires_in)
        throw new ApiError(
          "unavailable",
          "This host requires expiring credentials. Use a personal access token instead.",
        );
      return { token: body.access_token };
    }
    return {
      error: typeof body.error === "string" ? body.error : "invalid_response",
      interval:
        typeof body.interval === "number" && Number.isFinite(body.interval) ? body.interval : undefined,
    };
  }
}
