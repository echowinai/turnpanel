import { ApiError, envTools, secretTools } from "@turnpanel/api";

type SecretBinding = secretTools.SecretBinding;

import type { ToolRegistry } from "../registry/registry.js";
import type { PersonSecretRow, PersonSecrets } from "./person-secrets.js";
import { readApkPackages, readEnvFile, withApkPackages, writeEnvFile } from "./space-env-file.js";
import type { SecretRow, SpaceSecrets } from "./store.js";

export interface SecretToolsDeps {
  packageRuntime: ReturnType<typeof import("../compose/packages.js").packageRuntime>;
  onHost(id: string): boolean;
  isContainer(id: string): boolean;
  stores: SpaceSecrets;
  /** People's secrets for every space (secrets.md §1). Without it, `person_workspace` is refused. */
  person?: PersonSecrets;
  isSpaceAdmin(personId: string, spaceId: string): boolean;
  /** A space's name, for messages about copying into it. */
  spaceName?(spaceId: string): string | undefined;
  /** Host path of the space's `space.env.toml` (it lives in the space folder, base-image.md §3). */
  envFilePath(spaceId: string): string;
  /**
   * What jobs get changed: in one space (every space when `spaceId` is absent), for one person's jobs when
   * `personId` is given, otherwise for every job there. Running jobs take it up in a new process (secrets.md §2).
   */
  deliveryChanged?(change: { spaceId?: string; personId?: string }): void;
}

// Names a person must not set: they would break TurnPanel's own wiring of the process (API address,
// token, proxy and certificate trust) or let a variable change how programs load code.
const RESERVED_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
]);

export function checkEnvName(name: string): void {
  if (name.toUpperCase().startsWith("TURNPANEL_") || RESERVED_NAMES.has(name.toUpperCase())) {
    throw new ApiError(
      "invalid_input",
      `${name} is reserved because TurnPanel sets it for every process. Choose another name.`,
    );
  }
}

function bindingEnvName(binding: SecretBinding): string | undefined {
  if (binding.mode === "env") return binding.env;
  if (binding.mode === "proxy") return binding.placeholderEnv;
  return undefined;
}

function toInfo(row: SecretRow) {
  return {
    id: row.id,
    name: row.name,
    owner: row.scope,
    personId: row.userId,
    binding: row.binding,
    createdBy: row.createdBy ?? "system",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUsedAt: row.lastUsedAt,
  };
}

function personInfo(row: PersonSecretRow) {
  return {
    id: row.id,
    name: row.name,
    owner: "person_workspace" as const,
    personId: row.personId,
    binding: row.binding,
    createdBy: row.personId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUsedAt: row.lastUsedAt,
  };
}

function personOf(ctx: { principal: { personId?: string | undefined } }): string {
  const id = ctx.principal.personId;
  if (!id) throw new ApiError("unauthenticated", "Sign in first.");
  return id;
}

export function registerSecretTools(registry: ToolRegistry, deps: SecretToolsDeps): void {
  const space = (id: string | undefined) => id as string;

  registry.implement(secretTools.secretsList, (_input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const me = personOf(ctx);
    const admin = deps.isSpaceAdmin(me, spaceId);
    // Admins also see that other members' personal secrets exist (name only, never a value) so they can delete one.
    const items = deps.stores
      .secrets(spaceId)
      .list()
      .filter((r) => r.scope === "space" || r.userId === me || admin)
      .map(toInfo);
    // The caller's own secrets for every space apply here too; nobody else's are listed in a space.
    const everywhere = (deps.person?.list(me) ?? []).map(personInfo);
    return { items: [...items, ...everywhere] };
  });

  registry.implement(secretTools.secretsSet, (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const me = personOf(ctx);
    const { binding } = input;
    if (binding.mode === "proxy" && !binding.header && !binding.placeholderEnv) {
      throw new ApiError(
        "invalid_input",
        "A proxied secret needs a header template or a placeholder variable. Choose one so the proxy knows how to apply it.",
      );
    }
    const envName = bindingEnvName(binding);
    if (envName) checkEnvName(envName);
    if (input.owner === "person_workspace") {
      if (!deps.person) throw new ApiError("unavailable", "Secrets for every space aren't available here.");
      const { row, replaced } = deps.person.put({
        personId: me,
        name: input.name,
        value: input.value,
        binding,
      });
      ctx.audit({
        action: replaced ? "secret.replaced" : "secret.created",
        outcome: "success",
        target: { type: "secret", id: row.id, name: row.name },
        details: { owner: input.owner, mode: binding.mode },
      });
      deps.deliveryChanged?.({ personId: me });
      return personInfo(row);
    }
    const { row, replaced } = deps.stores.secrets(spaceId).put({
      name: input.name,
      scope: input.owner,
      userId: input.owner === "person" ? me : null,
      binding,
      value: input.value,
      by: me,
    });
    ctx.audit({
      action: replaced ? "secret.replaced" : "secret.created",
      outcome: "success",
      target: { type: "secret", id: row.id, name: row.name, space: spaceId },
      details: { owner: input.owner, mode: binding.mode },
    });
    deps.deliveryChanged?.({ spaceId, ...(input.owner === "person" ? { personId: me } : {}) });
    return toInfo(row);
  });

  registry.implement(secretTools.secretsCopy, (input, ctx) => {
    const from = space(ctx.spaceId);
    const me = personOf(ctx);
    // Copying puts a space secret into each space, which takes its admin, as setting one there would.
    for (const to of input.toSpaces) {
      if (!deps.isSpaceAdmin(me, to))
        throw new ApiError(
          "forbidden",
          `Only an admin of ${deps.spaceName?.(to) ?? to} can add secrets to it.`,
        );
    }
    const source = deps.stores.secrets(from);
    const rows = source.list();
    const results: {
      secretId: string;
      spaceId: string;
      name: string;
      status: "copied" | "replaced" | "skipped";
      note: string | null;
    }[] = [];
    for (const id of input.secretIds) {
      const row = rows.find((r) => r.id === id);
      for (const to of input.toSpaces) {
        if (to === from) continue;
        if (row?.scope !== "space") {
          results.push({
            secretId: id,
            spaceId: to,
            name: row?.name ?? id,
            status: "skipped",
            note: "Only the space's own secrets are copied, not personal ones.",
          });
          continue;
        }
        // A connection's own secrets go with the connection (integrations.copy), never on their own.
        if (row.name.startsWith("integration.")) {
          results.push({
            secretId: id,
            spaceId: to,
            name: row.name,
            status: "skipped",
            note: "It belongs to a connection: copy the connection instead.",
          });
          continue;
        }
        const target = deps.stores.secrets(to);
        const exists = target.list().some((r) => r.scope === "space" && r.name === row.name);
        if (exists && !input.replace) {
          results.push({
            secretId: id,
            spaceId: to,
            name: row.name,
            status: "skipped",
            note: "That space already has a secret with this name. Copy again with replace to overwrite it.",
          });
          continue;
        }
        const put = target.put({
          name: row.name,
          scope: "space",
          userId: null,
          binding: row.binding,
          value: source.reveal(row.id),
          by: me,
        });
        ctx.audit({
          action: put.replaced ? "secret.replaced" : "secret.created",
          outcome: "success",
          target: { type: "secret", id: put.row.id, name: row.name, space: to },
          details: { owner: "space", mode: row.binding.mode, copiedFrom: { space: from, secret: row.id } },
        });
        results.push({
          secretId: id,
          spaceId: to,
          name: row.name,
          status: put.replaced ? "replaced" : "copied",
          note: null,
        });
        deps.deliveryChanged?.({ spaceId: to });
      }
    }
    return { results };
  });

  registry.implement(secretTools.secretsDelete, (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const me = personOf(ctx);
    if (input.owner === "person_workspace") {
      // The broker has already required a workspace admin for someone else's (secretsDelete.accessFor).
      const wanted = input.personId ?? me;
      const row = deps.person?.get(input.secretId);
      if (!row || row.personId !== wanted) {
        throw new ApiError("not_found", "That secret doesn't exist, or it isn't the one you named.");
      }
      deps.person?.delete(row.id);
      ctx.audit({
        action: "secret.deleted",
        outcome: "success",
        target: { type: "secret", id: row.id, name: row.name },
        details: { owner: input.owner, ...(row.personId !== me ? { personId: row.personId } : {}) },
      });
      deps.deliveryChanged?.({ personId: row.personId });
      return { ok: true as const };
    }
    const store = deps.stores.secrets(spaceId);
    const row = store.get(input.secretId);
    const wantedUser = input.owner === "person" ? (input.personId ?? me) : null;
    // One answer for missing and for someone else's, so ids can't be probed.
    if (!row || row.scope !== input.owner || row.userId !== wantedUser) {
      throw new ApiError("not_found", "That secret doesn't exist, or it isn't the one you named.");
    }
    store.delete(row.id);
    ctx.audit({
      action: "secret.deleted",
      outcome: "success",
      target: { type: "secret", id: row.id, name: row.name, space: spaceId },
      details: { owner: row.scope, ...(row.userId && row.userId !== me ? { personId: row.userId } : {}) },
    });
    deps.deliveryChanged?.({ spaceId, ...(row.userId ? { personId: row.userId } : {}) });
    return { ok: true as const };
  });

  // Plain variables

  registry.implement(envTools.envList, (_input, ctx) => {
    const me = personOf(ctx);
    const admin = deps.isSpaceAdmin(me, space(ctx.spaceId));
    return {
      items: deps.stores
        .vars(space(ctx.spaceId))
        .list()
        .filter((r) => r.scope === "space" || r.userId === me || admin)
        .map((r) => ({ name: r.name, value: r.value, owner: r.scope, personId: r.userId })),
    };
  });

  registry.implement(envTools.envSet, (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const me = personOf(ctx);
    checkEnvName(input.name);
    const userId = input.owner === "person" ? me : null;
    const { replaced } = deps.stores
      .vars(spaceId)
      .put({ name: input.name, value: input.value, scope: input.owner, userId });
    ctx.audit({
      action: "space.env_changed",
      outcome: "success",
      target: { type: "space", id: spaceId, space: spaceId },
      details: { kind: "variable", name: input.name, owner: input.owner, replaced },
    });
    deps.deliveryChanged?.({ spaceId, ...(userId ? { personId: userId } : {}) });
    return { name: input.name, value: input.value, owner: input.owner, personId: userId };
  });

  registry.implement(envTools.envDelete, (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const me = personOf(ctx);
    const userId = input.owner === "person" ? (input.personId ?? me) : null;
    if (!deps.stores.vars(spaceId).delete(input.name, input.owner, userId)) {
      throw new ApiError("not_found", `There is no ${input.owner} variable called ${input.name}.`);
    }
    ctx.audit({
      action: "space.env_changed",
      outcome: "success",
      target: { type: "space", id: spaceId, space: spaceId },
      details: { kind: "variable", name: input.name, owner: input.owner, removed: true },
    });
    deps.deliveryChanged?.({ spaceId, ...(userId ? { personId: userId } : {}) });
    return { ok: true as const };
  });

  // System packages in the environment file

  const envInfo = async (spaceId: string, sync = false) => {
    let error: string | undefined;
    const observed = await deps.packageRuntime(spaceId, sync ? "sync" : "inspect").catch((e: unknown) => {
      error = e instanceof Error ? e.message : "Could not check installed packages.";
      return undefined;
    });
    const packages = readApkPackages(readEnvFile(deps.envFilePath(spaceId)));
    const pending = !observed
      ? Boolean(error || sync || packages.length || deps.isContainer(spaceId))
      : observed.applied.some((p) => !observed.installed[p.split(/[~=]/)[0] ?? p]) ||
        [...observed.applied].sort().join("\n") !== [...packages].sort().join("\n");
    return {
      packages,
      pending,
      ...(observed ? { installed: observed.installed, applied: observed.applied } : {}),
      ...(error ? { error } : {}),
    };
  };

  registry.implement(envTools.spaceEnvSearch, async (input, ctx) => {
    const result = await deps.packageRuntime(space(ctx.spaceId), "search", input.query);
    if (!result)
      throw new ApiError(
        "unavailable",
        "Package search requires a running container with a current guest agent.",
      );
    return { matches: result.matches ?? [] };
  });

  const changePackages = (
    spaceId: string,
    change: (current: string[]) => string[],
    audit: (details: Record<string, unknown>) => void,
  ) => {
    if (deps.onHost(spaceId))
      throw new ApiError("unavailable", "System package management requires an isolated space.");
    const path = deps.envFilePath(spaceId);
    const text = readEnvFile(path);
    const before = readApkPackages(text);
    const after = change(before);
    if (after.join("\n") !== before.join("\n")) {
      const updated = withApkPackages(text, after);
      if (readApkPackages(updated).join("\n") !== after.join("\n"))
        throw new ApiError("invalid_input", "Cannot update the package list safely.");
      writeEnvFile(path, updated);
      audit({
        kind: "packages",
        added: after.filter((p) => !before.includes(p)),
        removed: before.filter((p) => !after.includes(p)),
      });
    }
    return envInfo(spaceId, true);
  };

  const auditPackages =
    (spaceId: string, ctx: Parameters<Parameters<ToolRegistry["implement"]>[1]>[1]) =>
    (details: Record<string, unknown>) =>
      ctx.audit({
        action: "space.env_changed",
        outcome: "success",
        target: { type: "space", id: spaceId, space: spaceId },
        details,
      });

  registry.implement(envTools.spaceEnvGet, (_input, ctx) => envInfo(space(ctx.spaceId)));

  const expand = (input: {
    packages?: string[] | undefined;
    sets?: ("browser" | "desktop")[] | undefined;
  }) => [
    ...new Set([
      ...(input.packages ?? []),
      ...(input.sets ?? []).flatMap((set) => envTools.packageSets[set]),
    ]),
  ];

  registry.implement(envTools.spaceEnvAdd, (input, ctx) =>
    changePackages(
      space(ctx.spaceId),
      (cur) => [...new Set([...cur, ...expand(input)])],
      auditPackages(space(ctx.spaceId), ctx),
    ),
  );
  registry.implement(envTools.spaceEnvRemove, (input, ctx) => {
    const remove = expand(input);
    return changePackages(
      space(ctx.spaceId),
      (cur) =>
        cur.filter(
          (p) => !remove.some((name) => p === name || p.startsWith(`${name}~`) || p.startsWith(`${name}=`)),
        ),
      auditPackages(space(ctx.spaceId), ctx),
    );
  });
}
