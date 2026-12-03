import { ApiError, type Person, type Principal, type SpaceRole, workspaceTools } from "@turnpanel/api";
import { actorFor, type ToolRegistry } from "../registry/registry.js";
import { personDisplayName } from "./display-name.js";
import { createKey, revokeKey } from "./keys.js";
import {
  createInvitation,
  type IdentityContext,
  pendingInvitations,
  removePerson,
  renewInvitation,
  revokeInvitation,
  setRole,
  transferOwnership,
  updateProfile,
} from "./people.js";
import { PERSONAL_HAS_NO_PEOPLE } from "./setup-route.js";
import { linkedSubjectOf, turnpanelLinkOf, unlinkTurnpanel } from "./turnpanel-link.js";

export interface PeopleToolsDeps extends IdentityContext {
  /** Sends an invitation email when email is set up; returns false otherwise. `by` is the inviting person's id. */
  sendInvitation?(email: string, link: string, by?: string): Promise<boolean>;
  /** Personal has one person, so it has no invitations (editions.md section 0). */
  variant?(): "personal" | "server" | undefined;
  /** The address invitation links start with (the front door). */
  publicUrl(): string;
  /** Lets live streams re-check what the person may see (api.md §4). */
  accessChanged?(personId: string): void;
  /** A person's role in a space as the broker sees it; undefined when they can't reach it. */
  spaceRole?(personId: string, spaceId: string): SpaceRole | undefined;
  /** The account readout's pages on TurnPanel's website (AccountConnection.pages), for your own TurnPanel link. */
  turnpanelPages?(): { account: string | null; computer: string | null; accountUserId: string | null };
}

interface PersonRow {
  id: string;
  name: string;
  email: string;
  role: Person["role"];
  short_id: string;
  created_at: string;
  removed_at: string | null;
  image: string | null;
}

/** Better Auth's date columns hold ISO text or epoch numbers depending on the path that wrote them. */
function isoOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return new Date(value).toISOString();
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function requirePerson(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

export function registerPeopleTools(registry: ToolRegistry, deps: PeopleToolsDeps): void {
  const { db } = deps;
  const people = (includeRemoved: boolean): Person[] =>
    db
      .all<PersonRow>(
        `select u.id, u.name, u.email, p.role, p.short_id, p.created_at, p.removed_at, u.image
         from people p join "user" u on u.id = p.user_id ${includeRemoved ? "" : "where p.removed_at is null"}
         order by p.created_at`,
      )
      .map((r) => ({
        id: r.id,
        name: personDisplayName(r.name, deps.variant?.() === "personal"),
        email: deps.variant?.() === "personal" ? null : r.email,
        role: r.role,
        shortId: r.short_id,
        createdAt: r.created_at,
        removedAt: r.removed_at,
        image: r.image,
      }));
  const person = (id: string): Person => {
    const found = people(true).find((p) => p.id === id);
    if (!found) throw new ApiError("not_found", "That person isn't in the organization.");
    return found;
  };

  registry.implement(workspaceTools.peopleMe, (_input, ctx) => {
    const caller = ctx.principal.caller;
    if (caller === "node" || caller === "system" || caller === "app") {
      throw new ApiError("forbidden", "people.me answers for people's own credentials only.");
    }
    return { person: person(requirePerson(ctx.principal)), caller };
  });

  // Only the caller's own person: an app sees the person using it, a job the person it acts for.
  registry.implement(workspaceTools.peopleMyProfile, (_input, ctx) => {
    const me = person(requirePerson(ctx.principal));
    return { id: me.id, name: me.name, image: me.image ?? null };
  });

  registry.implement(workspaceTools.peopleInSpace, (_input, ctx) => ({
    items: people(false)
      .filter((p) => deps.spaceRole?.(p.id, ctx.spaceId as string) !== undefined)
      .map((p) => ({ id: p.id, name: p.name, image: p.image ?? null })),
  }));

  registry.implement(workspaceTools.peopleList, (input) => ({ items: people(input.includeRemoved) }));

  registry.implement(workspaceTools.peopleInvite, async (input, ctx) => {
    if (deps.variant?.() === "personal") throw new ApiError("forbidden", PERSONAL_HAS_NO_PEOPLE);
    const invite = createInvitation(deps, {
      by: ctx.principal,
      email: input.email,
      role: input.role,
      spaces: input.spaces,
    });
    const link = `${deps.publicUrl().replace(/\/$/, "")}/invite/${invite.token}`;
    const emailed = (await deps.sendInvitation?.(input.email, link, ctx.principal.personId)) ?? false;
    // Without email the admin shares the link; with email it isn't shown again.
    return { inviteId: invite.id, link: emailed ? null : link, emailed, expiresAt: invite.expiresAt };
  });

  const send = async (email: string, token: string, by?: string) => {
    const link = `${deps.publicUrl().replace(/\/$/, "")}/invite/${token}`;
    const emailed = (await deps.sendInvitation?.(email, link, by)) ?? false;
    return { link: emailed ? null : link, emailed };
  };

  registry.implement(workspaceTools.peopleInvites, () => ({
    items: pendingInvitations(deps).map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      spaceCount: (JSON.parse(i.spaces) as unknown[]).length,
      invitedBy: i.inviter_name ?? "Someone",
      createdAt: i.created_at,
      expiresAt: i.expires_at,
      expired: i.expires_at <= (deps.now ? deps.now() : new Date()).toISOString(),
    })),
  }));

  registry.implement(workspaceTools.peopleResendInvite, async (input, ctx) => {
    if (deps.variant?.() === "personal") throw new ApiError("forbidden", PERSONAL_HAS_NO_PEOPLE);
    const renewed = renewInvitation(deps, { by: ctx.principal, inviteId: input.inviteId });
    const sent = await send(renewed.email, renewed.token, ctx.principal.personId);
    return { inviteId: renewed.id, ...sent, expiresAt: renewed.expiresAt };
  });

  registry.implement(workspaceTools.peopleRevokeInvite, (input, ctx) => {
    revokeInvitation(deps, { by: ctx.principal, inviteId: input.inviteId });
    return { ok: true as const };
  });

  registry.implement(workspaceTools.peopleUpdateProfile, (input, ctx) => {
    const personId = requirePerson(ctx.principal);
    updateProfile(deps, {
      by: ctx.principal,
      personId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.image !== undefined ? { image: input.image } : {}),
    });
    return person(personId);
  });

  registry.implement(workspaceTools.peopleGet, async (input, ctx) => {
    const viewerId = requirePerson(ctx.principal);
    const target = person(input.personId);
    const seesPrivate =
      viewerId === target.id ||
      ctx.principal.workspaceRole === "owner" ||
      ctx.principal.workspaceRole === "admin";
    // The spaces the viewer reaches, narrowed to the ones this person reaches too.
    const mine = (
      (await ctx.call("spaces.list", {})) as { items: { id: string; name: string; icon: string | null }[] }
    ).items;
    const shared = mine.flatMap((s) => {
      const role = deps.spaceRole?.(target.id, s.id);
      return role ? [{ id: s.id, name: s.name, icon: s.icon, role }] : [];
    });
    const recent: { id: string; title: string; spaceId: string; spaceName: string; updatedAt: string }[] = [];
    for (const s of shared) {
      try {
        const jobs = (await ctx.call("jobs.list", { limit: 50 }, s.id)) as {
          items: { id: string; title: string; updatedAt: string; createdBy: { type: string; id: string } }[];
        };
        for (const j of jobs.items) {
          if (j.createdBy.type === "person" && j.createdBy.id === target.id)
            recent.push({
              id: j.id,
              title: j.title,
              spaceId: s.id,
              spaceName: s.name,
              updatedAt: j.updatedAt,
            });
        }
      } catch {
        // A space that can't answer right now (its node is away) is left out.
      }
    }
    recent.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const last = seesPrivate
      ? db.get<{ at: unknown }>(`select max("createdAt") as at from "session" where "userId" = ?`, [
          target.id,
        ])
      : undefined;
    return {
      ...target,
      email: seesPrivate ? target.email : "",
      lastSignInAt: isoOf(last?.at),
      spaces: shared,
      recentJobs: recent.slice(0, 8),
    };
  });

  registry.implement(workspaceTools.peopleSetRole, (input, ctx) => {
    setRole(deps, { by: ctx.principal, personId: input.personId, role: input.role });
    deps.accessChanged?.(input.personId);
    return person(input.personId);
  });

  registry.implement(workspaceTools.peopleRemove, (input, ctx) => {
    if (input.personId === ctx.principal.personId) {
      throw new ApiError("conflict", "You can't remove yourself. Ask another admin.");
    }
    removePerson(deps, { by: ctx.principal, personId: input.personId });
    deps.accessChanged?.(input.personId);
    return { ok: true as const };
  });

  // The broker has already required a workspace admin for someone else's link (accessFor).
  registry.implement(workspaceTools.peopleTurnpanelLink, (input, ctx) => {
    const personId = input.personId ?? requirePerson(ctx.principal);
    person(personId);
    const link = turnpanelLinkOf(deps, personId);
    const pages = deps.turnpanelPages?.();
    if (!link.linked || personId !== ctx.principal.personId || !pages?.account) return link;
    // The computer's page is its owner's to manage: the person linked to the account the connection reads.
    const subject = linkedSubjectOf(deps, personId);
    const owns = pages.accountUserId !== null && subject === pages.accountUserId;
    return { ...link, pages: { account: pages.account, computer: owns ? pages.computer : null } };
  });

  registry.implement(workspaceTools.peopleTurnpanelUnlink, (input, ctx) => {
    const personId = input.personId ?? requirePerson(ctx.principal);
    person(personId);
    if (!unlinkTurnpanel(deps, { personId, actor: actorFor(ctx.principal) })) {
      throw new ApiError("not_found", "No TurnPanel account is linked.");
    }
    return { ok: true as const };
  });

  registry.implement(workspaceTools.peopleTransferOwnership, (input, ctx) => {
    transferOwnership(deps, { by: ctx.principal, toPersonId: input.personId });
    return { ok: true as const };
  });

  registry.implement(workspaceTools.peoplePasskeys, (_input, ctx) => {
    const personId = requirePerson(ctx.principal);
    const rows = db.all<{
      id: string;
      name: string | null;
      createdAt: unknown;
      deviceType: string;
      address: string | null;
    }>(
      `select p."id", p."name", p."createdAt", p."deviceType", a.address
       from "passkey" p left join passkey_addresses a on a.passkey_id = p."id"
       where p."userId" = ? order by p."createdAt" desc, p."id"`,
      [personId],
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        name: r.name ?? "Passkey",
        address: r.address,
        createdAt: isoOf(r.createdAt),
        deviceType: r.deviceType === "multiDevice" ? ("multiDevice" as const) : ("singleDevice" as const),
      })),
    };
  });

  registry.implement(workspaceTools.keysList, (_input, ctx) => {
    const personId = requirePerson(ctx.principal);
    const rows = db.all<{
      id: string;
      name: string | null;
      start: string | null;
      createdAt: unknown;
      expiresAt: unknown;
      lastRequest: unknown;
      scope: "read" | "act" | "manage";
      space_ids: string;
    }>(
      `select k."id", k."name", k."start", k."createdAt", k."expiresAt", k."lastRequest", s.scope, s.space_ids
       from "apikey" k join api_key_scopes s on s.key_id = k."id"
       where k."referenceId" = ? order by k."createdAt" desc`,
      [personId],
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        name: r.name ?? "API key",
        scope: r.scope,
        spaceIds: JSON.parse(r.space_ids) as string[],
        createdAt: isoOf(r.createdAt) ?? "",
        expiresAt: isoOf(r.expiresAt),
        lastUsedAt: isoOf(r.lastRequest),
        start: r.start ?? "tp_key_",
      })),
    };
  });

  registry.implement(workspaceTools.keysCreate, async (input, ctx) => {
    const personId = requirePerson(ctx.principal);
    const created = await createKey(deps, {
      by: ctx.principal,
      personId,
      name: input.name,
      scope: input.scope,
      spaces: input.spaceIds,
      expiresInSeconds: input.expiresInDays * 86_400,
    });
    return {
      key: {
        id: created.id,
        name: input.name,
        scope: input.scope,
        spaceIds: input.spaceIds,
        createdAt: new Date().toISOString(),
        expiresAt: created.expiresAt,
        lastUsedAt: null,
        start: created.key.slice(0, 12),
      },
      value: created.key,
    };
  });

  registry.implement(workspaceTools.keysRevoke, (input, ctx) => {
    const personId = requirePerson(ctx.principal);
    const owned = db.get(`select 1 as x from "apikey" where "id" = ? and "referenceId" = ?`, [
      input.keyId,
      personId,
    ]);
    if (!owned) throw new ApiError("not_found", "You have no key with that id.");
    revokeKey(deps, { by: ctx.principal, keyId: input.keyId });
    return { ok: true as const };
  });
}
