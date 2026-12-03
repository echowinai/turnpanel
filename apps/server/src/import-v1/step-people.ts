import { randomBytes } from "node:crypto";
import { ApiError } from "@turnpanel/api";
import { acceptInvitation, createInvitation, createOwner, linkIdentity } from "../identity/people.js";
import { defaultResources } from "../spaces/space-store.js";
import type { Ctx } from "./context.js";
import { ownerPrincipal } from "./deps.js";
import type { V1Space, V1User } from "./v1-read.js";

/** People, then spaces and who may reach them (docs/specs/v1-migration.md, "People and access" and "Spaces"). */

const randomPassword = () => randomBytes(33).toString("base64url");

function emailOf(db: Ctx["deps"]["cluster"], personId: string): string {
  return db.get<{ email: string }>(`select email from "user" where id = ?`, [personId])?.email ?? "";
}

function nameOf(db: Ctx["deps"]["cluster"], personId: string): string {
  return db.get<{ name: string }>(`select name from "user" where id = ?`, [personId])?.name ?? "";
}

async function noteNeedsPassword(ctx: Ctx, personId: string): Promise<void> {
  const { journal, deps } = ctx;
  if (journal.data.needsPassword.some((p) => p.personId === personId)) return;
  journal.data.needsPassword.push({
    personId,
    email: emailOf(deps.cluster, personId),
    name: nameOf(deps.cluster, personId),
    link: (await deps.passwordLink?.(personId)) ?? null,
  });
  journal.save();
}

export async function peopleStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  const db = deps.cluster;
  const existingOwner = db.get<{ user_id: string; created_at: string }>(
    "select user_id, created_at from people where role = 'owner' and removed_at is null",
  );
  const unitsTotal = 1 + v1.users.filter((u) => u.status === "active" && u.email).length;
  ctx.total(unitsTotal);

  // The owner: whoever the machine was signed in as. A wizard that already made one is kept.
  if (!journal.fact<string>("ownerId")) {
    let ownerId: string;
    let created = false;
    if (existingOwner) {
      ownerId = existingOwner.user_id;
      // An owner made by an interrupted run of this import still needs its password noted.
      created = existingOwner.created_at >= journal.data.startedAt;
    } else {
      const email = journal.data.input.ownerEmail ?? v1.account.email;
      if (!email) {
        throw new ApiError(
          "invalid_input",
          "v1 wasn't signed in to a TurnPanel account, so the import can't tell who the owner is. Start the import again with the owner's email address.",
        );
      }
      const made = await createOwner(deps.identity, {
        name: journal.data.input.ownerName ?? v1.account.name ?? email.split("@")[0] ?? "Owner",
        email,
        // v1 kept only a hash of its web password, in a scheme Better Auth can't read, so the owner sets a new one.
        password: randomPassword(),
      });
      ownerId = made.personId;
      created = true;
    }
    if (v1.account.userId)
      linkIdentity(deps.identity, ownerId, { provider: "turnpanel-v1", subject: v1.account.userId });
    journal.setFact("ownerId", ownerId);
    if (created) {
      await noteNeedsPassword(ctx, ownerId);
      journal.attend({
        kind: "set_password",
        spaceId: null,
        spaceName: null,
        title: "Set the owner's password",
        detail:
          "v1 stored its web password in a form v2 can't read, so the owner signs in with a new password or passkey. Use the owner's setup link, or `turnpanel users reset` on this machine.",
      });
    }
  }
  await ctx.unit("owner");

  for (const u of v1.users) {
    if (u.status !== "active" || !u.email) continue;
    await importMember(ctx, u);
    await ctx.unit(u.email);
  }
  for (const u of v1.users) {
    if (!u.email)
      journal.skip(
        `Person ${u.id}`,
        "v1 had no email address for them, so they can't be matched to an account. Invite them again.",
      );
  }
  journal.moved("people", journal.count("people") + 1);
  journal.save();
}

async function importMember(ctx: Ctx, u: V1User): Promise<void> {
  const { deps, journal } = ctx;
  if (journal.id("people", u.id)) return;
  const email = u.email as string;
  const db = deps.cluster;
  const existing = db.get<{ id: string }>(
    `select u.id from "user" u join people p on p.user_id = u.id where u.email = ? and p.removed_at is null`,
    [email],
  );
  let personId: string;
  if (existing) {
    personId = existing.id;
  } else {
    const invite = createInvitation(deps.identity, {
      by: ownerPrincipal(ctx.ownerId),
      email,
      role: u.role,
    });
    const made = await acceptInvitation(deps.identity, {
      token: invite.token,
      name: u.name ?? email.split("@")[0] ?? email,
      password: randomPassword(),
    });
    personId = made.personId;
    await noteNeedsPassword(ctx, personId);
  }
  if (!u.id.startsWith("invite_"))
    linkIdentity(deps.identity, personId, { provider: "turnpanel-v1", subject: u.id });
  journal.setId("people", u.id, personId);
}

// ---- spaces --------------------------------------------------------------------------------------

function descendants(spaces: V1Space[], key: string): string[] {
  const out: string[] = [];
  for (const s of spaces) {
    if (s.parentKey === key) out.push(s.key, ...descendants(spaces, s.key));
  }
  return out;
}

export async function spacesStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  const store = deps.spaces;
  ctx.total(v1.spaces.length + 1);
  const claimed = () => new Set(Object.values(journal.data.ids.spaces ?? {}));

  for (const s of v1.spaces) {
    if (!journal.id("spaces", s.key)) {
      if (s.isRoot && s.profileId === "default") {
        store.update(deps.superSpaceId, { name: s.name, ...(s.icon ? { icon: s.icon } : {}) });
        journal.setId("spaces", s.key, deps.superSpaceId);
      } else {
        // A crash between creating the space and journalling it leaves a space made after this run began.
        const adopt = store
          .all({ includeArchived: true })
          .find(
            (x) =>
              x.kind === "regular" &&
              x.name === s.name &&
              x.createdBy === ctx.ownerId &&
              x.createdAt >= journal.data.startedAt &&
              !claimed().has(x.id),
          );
        const record =
          adopt ??
          store.create({
            name: s.name,
            ...(s.icon ? { icon: s.icon } : {}),
            homeNodeId: deps.nodeId,
            createdBy: ctx.ownerId,
            resources: defaultResources(),
            networkPolicy: { mode: "open", extraPorts: [] },
            sandbox: deps.sandbox ?? "vm",
          });
        journal.setId("spaces", s.key, record.id);
      }
    }
    const spaceId = ctx.spaceId(s.key) as string;
    if (s.isRoot && s.profileId === "default") {
      journal.attend({
        kind: "super_space",
        spaceId,
        spaceName: s.name,
        title: `${s.name} became the Computer space`,
        detail:
          "It ran on this computer in v1, so it still does, and only admins can use it. You can turn it into a regular space from its settings if nothing relies on that.",
      });
    } else if (!deps.canRunSpaces) {
      journal.attend({
        kind: "parked_space",
        spaceId,
        spaceName: s.name,
        title: `${s.name} is parked`,
        detail:
          "This computer can't run space VMs, so the space's data is stored and visible but it can't run. An admin can move it to a computer that can.",
      });
    }
    if (s.dropped.length > 0) {
      journal.attend({
        kind: "other",
        spaceId,
        spaceName: s.name,
        title: "Some v1 space settings have no v2 equivalent",
        detail: `Dropped: ${s.dropped.join(", ")}. v2 spaces take their rules from the person's role and the harness's own permission mode.`,
      });
    }
    await ctx.unit(s.name);
  }

  // People's access: a v1 grant covered the space and its sub-spaces.
  for (const u of v1.users) {
    const personId = journal.id("people", u.id);
    if (!personId) continue;
    for (const granted of u.spaces) {
      const key = `default:${granted}`;
      for (const k of [key, ...descendants(v1.spaces, key)]) {
        const spaceId = ctx.spaceId(k);
        if (spaceId && spaceId !== deps.superSpaceId)
          store.setMember(spaceId, personId, "member", ctx.ownerId);
      }
    }
  }

  await inviteWaiting(ctx);
  journal.moved("spaces", v1.spaces.length);
  await ctx.unit("access");
}

/** v1 people who never signed in become invitations, carrying the spaces they were granted. */
async function inviteWaiting(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  for (const u of v1.users) {
    if (u.status === "active" || !u.email || journal.id("invitations", u.id)) continue;
    const spaces: { spaceId: string; role: "member" }[] = [];
    for (const granted of u.spaces) {
      const key = `default:${granted}`;
      for (const k of [key, ...descendants(v1.spaces, key)]) {
        const spaceId = ctx.spaceId(k);
        if (spaceId && spaceId !== deps.superSpaceId) spaces.push({ spaceId, role: "member" });
      }
    }
    try {
      const invite = createInvitation(deps.identity, {
        by: ownerPrincipal(ctx.ownerId),
        email: u.email,
        role: u.role,
        spaces,
      });
      journal.data.invitations.push({ email: u.email, token: invite.token, expiresAt: invite.expiresAt });
      journal.setId("invitations", u.id, invite.id);
    } catch (err) {
      // Already a member under that email, or an address v2 refuses: say so rather than stop the import.
      journal.skip(`Invitation for ${u.email}`, ApiError.from(err).message);
    }
  }
}
