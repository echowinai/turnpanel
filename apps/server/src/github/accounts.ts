import type { PersonSecrets } from "../secrets/person-secrets.js";
import type { Database } from "../storage/database.js";
import type { GithubUser } from "./client.js";

/** The variable `gh` reads its token from, and the name of the person's secret that holds it (secrets.md §6). */
export const GITHUB_TOKEN_ENV = "GH_TOKEN";

export interface GithubAccountRow {
  personId: string;
  githubId: number;
  login: string;
  name: string | null;
  signedInAt: string;
  scopes: string[] | null;
  expiresAt: string | null;
}

interface Raw {
  person_id: string;
  secret_id: string;
  github_id: number;
  login: string;
  name: string | null;
  signed_in_at: string;
  scopes: string | null;
  expires_at: string | null;
  metadata: string;
}

/**
 * People's GitHub accounts (secrets.md §6). The token is the person's own secret for every space, `GH_TOKEN` with
 * environment delivery, so it reaches every job they start the way their other secrets do, redacted from its events;
 * `github_accounts` remembers only who GitHub knows them as. A person who deletes that secret is signed out.
 */
export class GithubAccounts {
  private readonly seen = new Map<string, Set<string>>();

  rememberToken(personId: string, token: string): void {
    let values = this.seen.get(personId);
    if (!values) {
      values = new Set();
      this.seen.set(personId, values);
    }
    values.add(token);
  }

  redactions(personId: string): { name: string; value: string }[] {
    const current = this.current(personId);
    if (current) this.rememberToken(personId, current.token);
    return [...(this.seen.get(personId) ?? [])].map((value) => ({ name: "GH_TOKEN", value }));
  }

  constructor(
    private readonly db: Database,
    private readonly secrets: PersonSecrets,
    private readonly clock: () => Date = () => new Date(),
    private readonly changed: (personId: string) => void = () => {},
  ) {}

  get(personId: string): GithubAccountRow | undefined {
    const r = this.db.get<Raw>("select * from github_accounts where person_id = ?", [personId]);
    if (!r) return undefined;
    const secret = this.secrets.get(r.secret_id);
    if (secret?.personId !== personId || secret.name !== GITHUB_TOKEN_ENV) return undefined;
    return {
      personId: r.person_id,
      githubId: r.github_id,
      login: r.login,
      name: r.name,
      signedInAt: r.signed_in_at,
      scopes: r.scopes ? JSON.parse(r.scopes) : null,
      expiresAt: r.expires_at,
    };
  }

  /**
   * The signed-in person's token, for their own processes outside a job (a terminal). Internal: never an API
   * output. Undefined when they aren't signed in, or the secret no longer holds the sign-in.
   */
  token(personId: string): { secretId: string; value: string } | undefined {
    const r = this.db.get<Raw>("select * from github_accounts where person_id = ?", [personId]);
    if (!r || !this.get(personId)) return undefined;
    this.secrets.touch(r.secret_id);
    return { secretId: r.secret_id, value: this.secrets.reveal(r.secret_id) };
  }

  /**
   * The token in use and who it belongs to, for moving it aside when the person switches to another of their GitHub
   * accounts. Internal: never an API output, and not a use of the secret.
   */
  current(personId: string): { token: string; user: GithubUser } | undefined {
    const r = this.db.get<Raw>("select * from github_accounts where person_id = ?", [personId]);
    if (!r || !this.get(personId)) return undefined;
    return {
      token: this.secrets.reveal(r.secret_id),
      user: {
        ...JSON.parse(r.metadata),
        id: r.github_id,
        login: r.login,
        name: r.name,
        scopes: r.scopes ? JSON.parse(r.scopes) : null,
        expiresAt: r.expires_at,
      },
    };
  }

  /** Keeps the token as the person's GH_TOKEN (replacing one they set themselves) and who it belongs to. */
  save(input: { personId: string; token: string; user: GithubUser }): GithubAccountRow {
    const { row } = this.secrets.put({
      personId: input.personId,
      name: GITHUB_TOKEN_ENV,
      value: input.token,
      binding: { mode: "env", env: GITHUB_TOKEN_ENV },
    });
    const now = this.clock().toISOString();
    this.db.run(
      `insert into github_accounts (person_id, secret_id, github_id, login, name, signed_in_at)
       values (?, ?, ?, ?, ?, ?)
       on conflict (person_id) do update set secret_id = excluded.secret_id, github_id = excluded.github_id,
         login = excluded.login, name = excluded.name, signed_in_at = excluded.signed_in_at`,
      [input.personId, row.id, input.user.id, input.user.login, input.user.name, now],
    );
    this.db.run("update github_accounts set scopes = ?, expires_at = ? where person_id = ?", [
      input.user.scopes == null ? null : JSON.stringify(input.user.scopes),
      input.user.expiresAt ?? null,
      input.personId,
    ]);
    this.db.run("update github_accounts set metadata = ? where person_id = ?", [
      JSON.stringify({
        host: input.user.host ?? "github.com",
        method: input.user.method ?? "token",
        avatarUrl: input.user.avatarUrl ?? null,
        cliSecretId: input.user.cliSecretId,
      }),
      input.personId,
    ]);
    this.rememberToken(input.personId, input.token);
    this.changed(input.personId);
    return {
      scopes: input.user.scopes ?? null,
      expiresAt: input.user.expiresAt ?? null,
      personId: input.personId,
      githubId: input.user.id,
      login: input.user.login,
      name: input.user.name,
      signedInAt: now,
    };
  }

  /** Forgets the account and its token. True when the person was signed in. */
  remove(personId: string): boolean {
    const r = this.db.get<Raw>("select * from github_accounts where person_id = ?", [personId]);
    if (!r) return false;
    const signedIn = this.get(personId) !== undefined;
    if (signedIn) this.secrets.delete(r.secret_id);
    this.db.run("delete from github_accounts where person_id = ?", [personId]);
    this.changed(personId);
    return signedIn;
  }
}

/**
 * What a job's environment gets on top of its secrets when a GitHub token reaches it (secrets.md §6): git's credential
 * helper for github.com answers with `$GH_TOKEN`, ahead of any helper the home's own config names (the empty value
 * resets the list), and, where `identity` is given, commits are made as the person's GitHub account. Uses git's
 * `GIT_CONFIG_COUNT` variables, appending to any a secret already set. Nothing is written to a home folder.
 */
export function gitEnvFor(
  env: Record<string, string>,
  identity?: { name: string; email: string },
  helper?: string,
  host = "github.com",
): Record<string, string> {
  if (!helper && !env[GITHUB_TOKEN_ENV]) return {};
  const entries: [string, string][] = [
    [`credential.https://${host}.helper`, ""],
    [
      `credential.https://${host}.helper`,
      helper
        ? `!'${helper.replaceAll("'", "'\\''")}'`
        : `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${GITHUB_TOKEN_ENV}"; }; f`,
    ],
  ];
  if (helper) entries.push([`credential.https://${host}.useHttpPath`, "true"]);
  if (identity) entries.push(["user.name", identity.name], ["user.email", identity.email]);
  const start = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(start + entries.length) };
  entries.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key;
    out[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  return out;
}

/** The commit identity GitHub gives an account: its name, and its private no-reply address. */
export function githubIdentity<T extends Pick<GithubAccountRow, "name" | "login" | "githubId">>(
  account: T,
): {
  name: string;
  email: string;
} {
  return {
    name: account.name ?? account.login,
    email: `${account.githubId}+${account.login}@users.noreply.github.com`,
  };
}
