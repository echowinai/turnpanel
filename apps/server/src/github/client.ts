import { endpoint, type ServerConfig } from "@turnpanel/config";

export interface GithubUser {
  id: number;
  login: string;
  name: string | null;
  avatarUrl?: string | null;
  host?: string;
  method?: "device" | "token";
  cliSecretId?: string;
  scopes?: string[] | null;
  expiresAt?: string | null;
}

/** GitHub said no to the token or couldn't be asked, in words a person can act on. */
export class GithubError extends Error {
  constructor(
    message: string,
    readonly reason: "unavailable" | "invalid_token" | "github",
  ) {
    super(message);
  }
}

const OFF_WORDS: Record<string, string> = {
  air_gap: "GitHub can't be reached while TurnPanel is air-gapped.",
  switched_off: "Calls to GitHub are switched off.",
  not_configured: "GitHub's address isn't set.",
};

/**
 * The one call a person's GitHub sign-in makes (secrets.md §6): `GET /user` on GitHub's API, to learn who a token
 * belongs to before keeping it. It goes through the config module's endpoint, so air-gapped mode turns it off.
 */
export class GithubClient {
  constructor(
    private readonly config: ServerConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Why GitHub can't be reached, in words; undefined when it can. */
  unavailable(): string | undefined {
    const answer = endpoint("githubApi", this.config);
    return "off" in answer ? OFF_WORDS[answer.off] : undefined;
  }

  /** Choose among this member's saved accounts without changing the active account of other jobs. */
  async canAccess(token: string, repository: string): Promise<boolean> {
    const answer = endpoint("githubApi", this.config);
    if ("off" in answer) return false;
    try {
      const res = await this.fetchImpl(
        `${answer.url.replace(/\/+$/, "")}/repos/${repository.split("/").map(encodeURIComponent).join("/")}`,
        {
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "user-agent": "TurnPanel",
          },
          signal: AbortSignal.timeout(15_000),
          redirect: "error",
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  host(): string {
    const answer = endpoint("githubApi", this.config);
    if ("off" in answer) return "github.com";
    const hostname = new URL(answer.url).hostname;
    return hostname === "api.github.com" ? "github.com" : hostname;
  }

  /** Avatar requests are private server requests through config, including air-gap and Enterprise host policy. */
  async avatar(address: string): Promise<{ bytes: Uint8Array; type: string }> {
    const allowed = endpoint("githubAvatars", this.config);
    if ("off" in allowed) throw new GithubError("GitHub avatars are switched off.", "unavailable");
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      throw new GithubError("Invalid GitHub avatar address.", "github");
    }
    if (url.origin !== new URL(allowed.url).origin)
      throw new GithubError("Unconfigured GitHub avatar host.", "github");
    const response = await this.fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    const type = response.headers.get("content-type")?.split(";")[0] ?? "";
    if (!response.ok || !["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"].includes(type))
      throw new GithubError("GitHub avatar unavailable.", "github");
    if (Number(response.headers.get("content-length")) > 2_000_000)
      throw new GithubError("GitHub avatar is too large.", "github");
    const reader = response.body?.getReader();
    if (!reader) throw new GithubError("GitHub avatar unavailable.", "github");
    const parts: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.length;
        if (length > 2_000_000) throw new GithubError("GitHub avatar is too large.", "github");
        parts.push(chunk.value);
      }
    } finally {
      await reader.cancel();
    }
    return { bytes: Buffer.concat(parts), type };
  }

  /** Who the token belongs to. Throws `invalid_token` when GitHub refuses it. */
  async user(token: string): Promise<GithubUser> {
    const answer = endpoint("githubApi", this.config);
    if ("off" in answer) {
      throw new GithubError(OFF_WORDS[answer.off] ?? "GitHub can't be reached.", "unavailable");
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${answer.url.replace(/\/+$/, "")}/user`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "TurnPanel",
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
    } catch {
      throw new GithubError(
        "GitHub didn't answer. Check this server's internet connection and try again.",
        "github",
      );
    }
    if (res.status === 401) {
      throw new GithubError(
        "GitHub didn't accept that token. Check it and that it hasn't expired.",
        "invalid_token",
      );
    }
    if (!res.ok) {
      throw new GithubError(`GitHub answered ${res.status} when asked who the token belongs to.`, "github");
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.id !== "number" || typeof body.login !== "string") {
      throw new GithubError("GitHub's answer didn't name an account.", "github");
    }
    return {
      scopes: res.headers.has("x-oauth-scopes")
        ? (res.headers.get("x-oauth-scopes") ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : null,
      expiresAt: res.headers.get("github-authentication-token-expiration"),
      host: this.host(),
      method: "token",
      avatarUrl:
        typeof body.avatar_url === "string" && body.avatar_url.startsWith("https://")
          ? body.avatar_url
          : null,
      id: body.id,
      login: body.login,
      name: typeof body.name === "string" && body.name ? body.name : null,
    };
  }
}
