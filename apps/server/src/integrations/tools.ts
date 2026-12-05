import { ApiError, actionLink, checkAction, type Principal, integrationTools as tools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import { CATALOGUE } from "./catalogue.js";
import type { IntegrationService } from "./service.js";
import type { TemplateStore } from "./store.js";

export interface IntegrationToolsDeps {
  service: IntegrationService;
  templates: TemplateStore;
  /** Whether the person administers the space, for copying connections into it; and whether it takes them. */
  copyTargets?: {
    isSpaceAdmin(personId: string, spaceId: string): boolean;
    space(id: string): { id: string; name: string; kind: string } | undefined;
  };
  /** Revoke personal keys when removing a legacy link. */
  revokeLegacyLinkKey?(by: Principal, keyId: string): void;
}

function spaceOf(id: string | undefined): string {
  if (!id) throw new ApiError("invalid_input", "This tool works on a space. Say which one.");
  return id;
}

type ConnectInput = {
  target: string;
  route: string;
  owner: "space" | "person";
  settings: { name?: string | undefined; url?: string | undefined; transport?: "http" | "sse" | undefined };
  credential?: string | undefined;
  secretHeaders?: Record<string, string> | undefined;
};

/**
 * What a job is told when it tried to pass a secret (integrations.md section 5): nothing is saved, and the
 * setup form comes filled in with everything but the secret, as an action the job can open in the person's
 * window (`actions.run`) or a link to show. The person checks the address and types the key.
 */
export function personEntersSecret(spaceId: string, input: ConnectInput): ApiError {
  const custom = input.target === "custom";
  const header = input.secretHeaders ? Object.keys(input.secretHeaders)[0] : undefined;
  const wanted: Record<string, string | undefined> = {
    service: input.target,
    owner: input.owner,
    ...(custom && input.route === "remote"
      ? {
          url: input.settings.url,
          transport: input.settings.transport,
          name: input.settings.name,
          header: header ?? (input.credential ? "Authorization" : undefined),
        }
      : {}),
  };
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(wanted)) if (v) params[k] = v;
  // A value the form wouldn't take (an address that isn't one) is left for the person to type.
  let check = checkAction("integrations.connect", params);
  for (const k of ["url", "name", "header", "transport", "owner", "service"]) {
    if (check.ok) break;
    delete params[k];
    check = checkAction("integrations.connect", params);
  }
  const action = handoff("integrations.connect", check.ok ? check.params : {}, spaceId);
  return new ApiError(
    "invalid_input",
    "A job can't pass a key, so nothing was saved. Open the setup form for the person instead: call actions.run with details.action (or show them details.link). It is filled in with everything but the secret, so they check the address and type the key. Once they have saved it, integrations.list shows the connection, its state and its tools.",
    { reason: "person_enters_secret", ...action },
  );
}

/**
 * An action for a job to open in the person's window, and its link. The space is checked on its own: the link is
 * built for it either way, and it rides along in the params when it is one the action takes.
 */
function handoff(
  id: string,
  params: Record<string, string>,
  spaceId: string,
): { action: { id: string; params: Record<string, string> }; link?: string } {
  const check = checkAction(id, params);
  const link = check.ok ? actionLink(check.action, check.params, spaceId) : undefined;
  const withSpace = checkAction(id, { ...params, spaceId }).ok ? { spaceId, ...params } : params;
  return { action: { id, params: withSpace }, ...(link ? { link } : {}) };
}

/**
 * Registers the tools that manage connections and hooks the connected servers' own tools into the
 * registry (`implementDynamic`). Connection ownership is checked by the service: the broker has
 * already decided from `owner` whether this caller may act on a space or a personal connection.
 */
export function registerIntegrationTools(registry: ToolRegistry, deps: IntegrationToolsDeps): void {
  const { service, templates } = deps;
  registry.implementDynamic(service);

  registry.implement(tools.integrationsCatalogue, () => ({
    targets: CATALOGUE.map((t) => ({
      id: t.id,
      label: t.label,
      category: t.category,
      routes: t.routes.map((r) => ({ ...r })),
    })),
  }));

  registry.implement(tools.integrationsList, (_input, ctx) => ({
    items: service.connections(spaceOf(ctx.spaceId), ctx.principal.personId),
  }));

  registry.implement(tools.integrationsConnect, (input, ctx) => {
    // Secrets are entered in forms, never in chat (integrations.md section 5): a key never goes through an agent.
    if (
      ctx.principal.caller === "job" &&
      (input.credential || input.secretHeaders || input.oauthClientSecret)
    ) {
      throw personEntersSecret(spaceOf(ctx.spaceId), input);
    }
    return service.connect(spaceOf(ctx.spaceId), { personId: ctx.principal.personId }, input, ctx.audit);
  });

  registry.implement(tools.integrationsUpdate, (input, ctx) => {
    if (
      ctx.principal.caller === "job" &&
      (input.credential || input.secretHeaders || input.oauthClientSecret)
    ) {
      throw new ApiError(
        "invalid_input",
        "A job can't pass a key or a secret header, so nothing was changed. Open the connection's page for the person: call actions.run with details.action (or show them details.link), where they type it.",
        {
          reason: "person_enters_secret",
          ...handoff("integrations.open", { connectionId: input.connectionId }, spaceOf(ctx.spaceId)),
        },
      );
    }
    return service.update(spaceOf(ctx.spaceId), { personId: ctx.principal.personId }, input, ctx.audit);
  });

  registry.implement(tools.integrationsCopy, async (input, ctx) => {
    const from = spaceOf(ctx.spaceId);
    const me = ctx.principal.personId;
    if (!me || !deps.copyTargets)
      throw new ApiError("unavailable", "Copying connections isn't available here.");
    // Copying is connecting in the other space too: the caller must administer every one (the broker checked this one).
    for (const to of input.toSpaces) {
      const space = deps.copyTargets.space(to);
      if (!space) throw new ApiError("not_found", `There is no space ${to}.`);
      if (!deps.copyTargets.isSpaceAdmin(me, to))
        throw new ApiError("forbidden", `Only an admin of ${space.name} can add connections to it.`);
    }
    const results = await service.copy(from, { personId: me }, input, ctx.audit);
    return { results };
  });

  registry.implement(tools.integrationsAuthorize, async (input, ctx) => {
    const space = spaceOf(ctx.spaceId);
    const caller = { personId: ctx.principal.personId };
    if (input.callback && ctx.principal.caller === "job") {
      throw new ApiError(
        "invalid_input",
        "A job only starts authorization. Give the person the address to open: TurnPanel finishes when their browser comes back.",
      );
    }
    if (input.callback) {
      const connection = await service.finishAuthorization(
        space,
        caller,
        input.connectionId,
        input.owner,
        input.callback,
        ctx.audit,
      );
      return { status: "authorized" as const, connection };
    }
    return service.startAuthorization(space, caller, input.connectionId, input.owner);
  });

  registry.implement(tools.integrationsDisconnect, async (input, ctx) => {
    const row = await service.disconnect(
      spaceOf(ctx.spaceId),
      { personId: ctx.principal.personId },
      input.connectionId,
      input.owner,
      ctx.audit,
    );
    // A link to another space takes its key with it.
    if (row.settings.keyId) {
      try {
        deps.revokeLegacyLinkKey?.(ctx.principal, row.settings.keyId);
      } catch {
        // Already revoked from the Keys page.
      }
    }
    return { ok: true as const };
  });

  registry.implement(tools.integrationsTools, async (input, ctx) => ({
    items: await service.describeTools(
      spaceOf(ctx.spaceId),
      { personId: ctx.principal.personId },
      input.connectionId,
      input.owner,
    ),
  }));

  registry.implement(tools.integrationsResources, async (input, ctx) => ({
    items: await service.resources(spaceOf(ctx.spaceId), ctx.principal, input.connection),
  }));

  registry.implement(tools.integrationsReadResource, (input, ctx) =>
    service.readResource(spaceOf(ctx.spaceId), ctx.principal, input.connection, input.uri),
  );

  registry.implement(tools.integrationsPrompts, async (input, ctx) => ({
    items: await service.prompts(spaceOf(ctx.spaceId), ctx.principal, input.connection),
  }));

  registry.implement(tools.integrationsGetPrompt, (input, ctx) =>
    service.getPrompt(spaceOf(ctx.spaceId), ctx.principal, input.connection, input.name, input.arguments),
  );

  registry.implement(tools.integrationsAppView, (input, ctx) =>
    service.appView(spaceOf(ctx.spaceId), ctx.principal, input.tool, input.read),
  );

  registry.implement(tools.integrationsRun, (input, ctx) =>
    service.run(ctx, input.connectionId, input.owner, input.tool, input.input),
  );

  registry.implement(tools.integrationsTemplatesList, () => ({ items: templates.list() }));

  registry.implement(tools.integrationsTemplatesSet, (input, ctx) => {
    if (input.delete) {
      if (!input.id) throw new ApiError("invalid_input", "Say which template to delete with its id.");
      if (!templates.delete(input.id))
        throw new ApiError("not_found", "There is no such template. List the templates to see them.");
      return { id: input.id, deleted: true };
    }
    if (!input.target || !input.route) {
      throw new ApiError(
        "invalid_input",
        "A template needs a target and a route, such as linear and remote.",
      );
    }
    const settings = input.settings;
    const id = templates.set({
      id: input.id,
      target: input.target,
      route: input.route,
      settings,
      by: ctx.principal.personId ?? "unknown",
    });
    return { id, deleted: false };
  });
}
