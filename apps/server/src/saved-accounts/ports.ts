import { accountScopeOf, findHarness } from "@turnpanel/api";
import type { GithubAccounts } from "../github/accounts.js";
import type { CredentialBroker } from "../harnesses/accounts/broker.js";
import type { HarnessAccounts } from "../harnesses/accounts/store.js";
import type { LiveAccountPort } from "./store.js";

/**
 * Where each service keeps the account in use: a harness's sign-in in `harness_accounts`, handed out by the
 * credential broker; GitHub's token in the person's GH_TOKEN secret. Undefined for a service whose sign-in can't be
 * moved aside (pi needs none; an API key is a secret of its own).
 */
export function accountPorts(deps: {
  harnessAccounts: HarnessAccounts;
  broker: CredentialBroker;
  github?: GithubAccounts;
  forgetGithub?: (personId: string, secretId: string) => void;
}): (service: string) => LiveAccountPort | undefined {
  return (service) => {
    if (service === "github") {
      const github = deps.github;
      if (!github) return undefined;
      return {
        label: "GitHub",
        forget: (personId, meta) => {
          if (typeof meta.cliSecretId === "string") deps.forgetGithub?.(personId, meta.cliSecretId);
        },
        read: (personId) => {
          const current = github.current(personId);
          if (!current) return undefined;
          return {
            bytes: new TextEncoder().encode(current.token),
            accountLabel: current.user.login,
            meta: { ...current.user },
          };
        },
        write: (personId, c) => {
          const meta = c.meta ?? {};
          github.save({
            personId,
            token: Buffer.from(c.bytes).toString("utf8"),
            user: {
              cliSecretId: typeof meta.cliSecretId === "string" ? meta.cliSecretId : undefined,
              host: typeof meta.host === "string" ? meta.host : "github.com",
              method: meta.method === "device" ? "device" : "token",
              avatarUrl: typeof meta.avatarUrl === "string" ? meta.avatarUrl : null,
              scopes: Array.isArray(meta.scopes)
                ? meta.scopes.filter((s): s is string => typeof s === "string")
                : null,
              expiresAt: typeof meta.expiresAt === "string" ? meta.expiresAt : null,
              id: Number(meta.id),
              login: typeof meta.login === "string" ? meta.login : (c.accountLabel ?? ""),
              name: typeof meta.name === "string" ? meta.name : null,
            },
          });
        },
        clear: (personId) => {
          github.remove(personId);
        },
      };
    }
    const entry = findHarness(service);
    // Only a sign-in TurnPanel keeps for every space can be moved aside and back.
    if (!entry?.login.credential || accountScopeOf(entry) !== "person") return undefined;
    const { harnessAccounts: accounts, broker } = deps;
    return {
      label: entry.label,
      read: (personId) => {
        const kept = accounts.credential(personId, entry.id);
        if (!kept) return undefined;
        return { bytes: kept.bytes, accountLabel: accounts.get(personId, entry.id)?.accountLabel ?? null };
      },
      write: (personId, c) => {
        accounts.saveSignIn({
          personId,
          harness: entry.id,
          credential: c.bytes,
          accountLabel: c.accountLabel,
        });
      },
      clear: async (personId) => {
        accounts.remove(personId, entry.id);
        await broker.signedOut(personId, entry);
      },
      exclusive: (personId, fn) => broker.exclusive(personId, entry, fn),
    };
  };
}
