import type { KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import {
  ApiError,
  type AuditAction,
  type AuditEvent,
  type moveTools,
  type settingsTools,
} from "@turnpanel/api";
import type { AccountConnection } from "../account/account-connection.js";
import type { AuditLog } from "../audit/log.js";
import { collectAuditEvents, renderAuditExport } from "../audit/tools.js";
import type { BackupService } from "../backups/service.js";
import { createBackup, restoreBackup } from "../cluster/backup.js";
import type { ClusterService } from "../cluster/index.js";
import type { HealthService } from "../health/service.js";
import type { BaseImageReadiness } from "../machine/base-images.js";
import type { MoveSource } from "../move/source.js";
import type { MoveTarget } from "../move/target.js";
import type { SpaceRecord } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { AdminHandler } from "./socket.js";

/** The longest name a space takes (`spaces.update`), so a computer's name from `setup --computer` fits too. */
const COMPUTER_NAME_MAX = 80;

/**
 * The host commands the admin socket serves (docs/specs/cli.md section 3). Each is a small function over
 * what the server already has; none of them is a second way to do what the API does, they are for the
 * person at the machine when there is no sign-in yet or the server is the thing being looked after.
 */

export interface HostCommandDeps {
  version: string;
  node: {
    id: string;
    name: string;
  };
  dataDir: string;
  cluster: ClusterService;
  db: Database;
  health: HealthService;
  /**
   * Whether the node has the base image its spaces boot (base-image.md section 5, "Ready"). `status --json` says
   * `ready` only once it has, so a TurnPanel Cloud computer is handed over with its first space able to start.
   */
  baseImage?: () => BaseImageReadiness;
  audit: AuditLog;
  auditPublicKey: KeyObject;
  spaces(): SpaceRecord[];
  vmStatus(spaceId: string): string;
  /** Where people reach this node on the machine itself. */
  directUrl(): string;
  publicUrl(): string;
  /** Which address `publicUrl` is: "local" means no front door (reaching.md §3.1). */
  publicSource(): "domain" | "tunnel" | "local";
  setupLink(): string | null;
  /** The tunnel manager's readout (reaching.md §4), or undefined before it exists. */
  tunnel?(): settingsTools.TunnelStatus | undefined;
  /**/

  /**
   * Creates the owner from the node's shell (identity.md section 6): no setup link, since shell access vouches. With
   * `turnpanel`, the owner has no password and signs in with that TurnPanel account.
   */
  createOwner(input: {
    name: string;
    email: string;
    password?: string;
    turnpanel?: {
      userId: string;
    };
  }): Promise<{
    personId: string;
  }>;
  /** Names the organization, as the wizard's owner page does. */
  setOrganizationName?(name: string): void;
  /** Names this node's computer (its super space, "Computer" until named), as the wizard's owner page does. */
  setComputerName?(name: string): void;
  /** Whether the organization has an owner yet. */
  ownerExists?(): boolean;
  /** A one-time sign-in link's token for a person, valid for an hour (identity.md section 6). */
  signinLink(personId: string): string;
  /** The TurnPanel account connection (config-and-air-gap.md section 4), for `account connect` and `disconnect`. */
  account: Pick<AccountConnection, "info" | "startConnect" | "pollConnect" | "disconnect">;
  /** Waits between polls of an account sign-in; tests make it instant. */
  sleep?(ms: number): Promise<void>;
  /** A password link for a person (identity.md section 5). */
  passwordLink(personId: string): Promise<{
    token: string;
  }>;
  /** Why owner setup on the web is off (only Sign in with TurnPanel, identity.md section 6), or undefined. */
  webSetupOff?(): string | undefined;
  /** Why passwords aren't used here (`sign_in_methods` without `password`), or undefined (identity.md section 3). */
  passwordsOff?(): string | undefined;
  /**
   * Ends every session of the person linked to a TurnPanel account (cloud.md section 5.4): who it was and how many
   * ended, or undefined when nobody here is linked to it.
   */
  revokeTurnpanelSessions?(userId: string):
    | {
        name: string;
        count: number;
      }
    | undefined;
  /** Removes a TurnPanel account's link: whose it was, or undefined when nobody here is linked to it. */
  unlinkTurnpanelUser?(userId: string):
    | {
        name: string;
      }
    | undefined;
  nodeKey(): Buffer;
  dataKey(): Buffer;
  /** Rotates the node key, or explains why it can't be done here. */
  rotateKey(): Promise<{
    lines: string[];
  }>;
  recordAudit(action: AuditAction, details: Record<string, unknown>): void;
  /**
   * The backup engine (backups.md), for `backup paths`, `backups run` and `status --json`. Absent where the server
   * has none (tests).
   */
  backups?: Pick<BackupService, "paths" | "startRun" | "statusSummary" | "targets">;
  /** Moving the organization (migration.md section 10). */
  move?: () => { source: MoveSource; target: MoveTarget };
  logsDir: string;
  readLogs(query: { space?: string; since?: string; limit: number }): {
    time: string;
    level: string;
    component: string;
    message: string;
  }[];
}
const usage = (text: string): never => {
  throw new ApiError("invalid_input", text);
};
function parse<const O extends ParseArgsOptionsConfig>(args: string[], options: O, tool: string) {
  try {
    return parseArgs({
      args,
      options,
      allowPositionals: true,
    });
  } catch (e) {
    return usage(`${(e as Error).message}. See \`turnpanel ${tool} --help\`.`);
  }
}

/** The tunnel as `turnpanel status --json` reports it (cli.md section 3), in the add-on's words (addon.md §7). */
export interface StatusTunnel {
  state: "off" | "connecting" | "connected" | "error";
  address?: string;
  lastError?: string;
}

/**
 * Maps the tunnel manager's state to the add-on's four: a node that isn't the front door doesn't run the tunnel, so
 * it's off here; starting, or on but not yet asked of the add-on, is connecting.
 */
export function statusTunnel(t: settingsTools.TunnelStatus | undefined): StatusTunnel {
  if (!t)
    return {
      state: "off",
    };
  const state: StatusTunnel["state"] =
    t.state === "connected"
      ? "connected"
      : t.state === "error"
        ? "error"
        : t.state === "off" || t.state === "not_front_door"
          ? "off"
          : "connecting";
  return {
    state,
    ...(state !== "off" && t.address
      ? {
          address: t.address,
        }
      : {}),
    ...(state !== "connected" && t.lastError
      ? {
          lastError: t.lastError,
        }
      : {}),
  };
}
function personByEmail(
  db: Database,
  email: string,
):
  | {
      user_id: string;
      name: string;
    }
  | undefined {
  return db.get<{
    user_id: string;
    name: string;
  }>(
    `select p.user_id, u."name" as name from people p join "user" u on u.id = p.user_id
     where lower(u.email) = lower(?) and p.removed_at is null`,
    [email],
  );
}
export function buildHostCommands(d: HostCommandDeps): Map<string, AdminHandler> {
  const commands = new Map<string, AdminHandler>();
  commands.set("status", async (args, io) => {
    const { values } = parse(
      args,
      {
        json: {
          type: "boolean",
        },
      },
      "status",
    );
    if (values.json) {
      // For programs, such as TurnPanel Cloud's fleet agent (decided 2026-11-11): healthy while no Health check is
      // critical. The last readout when there is one, so asking often doesn't run every check each time.
      const readout = d.health.latest() ?? (await d.health.run());
      io.out(
        `${JSON.stringify({
          version: d.version,
          healthy: readout.overall !== "critical",
          // Healthy and able to start a space now: what a new computer waits for before it is handed over.
          ready: readout.overall !== "critical" && (d.baseImage?.().ready ?? true),
          overall: readout.overall,
          baseImage: d.baseImage?.() ?? null,
          node: {
            id: d.node.id,
            name: d.node.name,
          },
          publicUrl: d.publicSource() === "local" ? null : d.publicUrl(),
          account: {
            connected: d.account.info.connected,
          },
          tunnel: statusTunnel(d.tunnel?.()),
          // Each backup target's last run on this node (backups.md section 6; cli.md section 3).
          backups: d.backups?.statusSummary() ?? {
            targets: [],
          },
        })}\n`,
      );
      return 0;
    }
    io.out(`TurnPanel ${d.version} on ${d.node.name} (${d.node.id})\n`);
    io.out(`Address on this machine: ${d.directUrl()}\n`);
    io.out(`Front door: ${d.publicSource() === "local" ? "none, local only" : d.publicUrl()}\n`);
    io.out(`Node links: port ${d.cluster.port}\n`);
    const nodes = d.cluster.nodes();
    const names = new Map(nodes.map((n) => [n.id, n.name]));
    const self = nodes.find((n) => n.self);
    const primary = nodes.find((n) => n.primary);
    io.out(
      `Cluster: ${nodes.filter((n) => !n.removedAt).length} node${nodes.length === 1 ? "" : "s"}, this one is a ${self?.role ?? "voter"}${primary ? `, primary is ${primary.name}` : ", no primary right now"}\n`,
    );
    for (const n of nodes) {
      io.out(
        `  ${n.name}  ${n.role}  ${n.removedAt ? "removed" : n.online ? "online" : "offline"}${n.self ? "  (this node)" : ""}\n`,
      );
    }
    io.out("Spaces:\n");
    for (const s of d.spaces()) {
      const home = names.get(s.homeNodeId) ?? s.homeNodeId;
      const state = s.homeNodeId === d.node.id ? d.vmStatus(s.id) : `on ${home}`;
      io.out(`  ${s.name}  ${s.kind}  ${s.archivedAt ? "archived" : state}  (${s.id})\n`);
    }
    const account = d.account.info;
    io.out(
      `Account: ${account.connected ? `connected${account.email ? ` as ${account.email}` : ""}${account.managed ? " (by the server's configuration)" : ""}` : "not connected"}\n`,
    );
    return 0;
  });
  commands.set("doctor", async (args, io) => {
    const { values } = parse(
      args,
      {
        json: {
          type: "boolean",
        },
      },
      "doctor",
    );
    const readout = await d.health.run({
      verifyAudit: true,
    });
    if (values.json) {
      io.out(
        `${JSON.stringify({
          overall: readout.overall,
          checkedAt: readout.checkedAt,
          checks: readout.checks.map((c) => ({
            id: c.id,
            status: c.status,
            scope: c.scope,
            spaceId: c.spaceId,
            title: c.title,
            detail: c.detail,
          })),
        })}\n`,
      );
      // The answer says how things are, so a program reading it gets 0 whenever the checks ran.
      return 0;
    }
    for (const c of readout.checks) {
      io.out(`${c.status.padEnd(8)}${c.title}: ${c.detail}\n`);
      if (c.fix?.command) io.out(`        Try: ${c.fix.command}\n`);
    }
    io.out(`\nOverall: ${readout.overall}\n`);
    return readout.overall === "critical" ? 1 : 0;
  });
  commands.set("setup-link", async (_args, io) => {
    if (d.webSetupOff?.()) {
      io.out(`${d.webSetupOff()}\n`);
      return 0;
    }
    const link = d.setupLink();
    if (!link) {
      io.out(
        "This organization already has an owner, so there is no setup link. Use `turnpanel users reset <email>` if someone is locked out.\n",
      );
      return 0;
    }
    io.out(`${link}\n`);
    return 0;
  });
  commands.set("setup", async (args, io) => {
    // The CLI asks for these on a terminal (apps/cli/src/host.ts); the password never goes on its command line.
    const { values } = parse(
      args,
      {
        name: {
          type: "string",
        },
        email: {
          type: "string",
        },
        password: {
          type: "string",
        },
        "owner-turnpanel": {
          type: "string",
        },
        organization: {
          type: "string",
        },
        computer: {
          type: "string",
        },
      },
      "setup",
    );
    const turnpanelUser = values["owner-turnpanel"];
    if (turnpanelUser !== undefined) return setupLinked(values, turnpanelUser, io);
    if (!values.name || !values.email || !values.password) {
      return usage("Give the owner's name, email and password: turnpanel setup");
    }
    const { personId } = await d.createOwner({
      name: values.name,
      email: values.email,
      password: values.password,
    });
    if (values.organization?.trim()) d.setOrganizationName?.(values.organization.trim());
    if (values.computer?.trim()) d.setComputerName?.(values.computer.trim().slice(0, COMPUTER_NAME_MAX));
    const token = d.signinLink(personId);
    io.out(
      `Created ${values.email}, the organization owner.\nOpen this link to sign in and finish setting up (it works once, from any computer, for an hour):\n${d.publicUrl()}/sign-in-link?token=${token}&next=/setup\n`,
    );
    return 0;
  });

  /**
   * `turnpanel setup --owner-turnpanel <userId> --email --name --organization --computer` (decided 2026-11-11, for TurnPanel
   * Cloud's fleet agent, which runs it at first boot): the owner is linked to that TurnPanel account, as Sign in with
   * TurnPanel links one, with no password, so nothing is asked and no link is printed. Exit 3 when there is already
   * an owner, which a caller that runs it at every boot reads as done.
   */
  const setupLinked = async (
    values: {
      name?: string | undefined;
      email?: string | undefined;
      organization?: string | undefined;
      computer?: string | undefined;
    },
    userId: string,
    io: Parameters<AdminHandler>[1],
  ): Promise<number> => {
    if (!userId.trim() || !values.name || !values.email) {
      return usage(
        "Give the TurnPanel account's id, the owner's email and name: turnpanel setup --owner-turnpanel <userId> --email <email> --name <name> [--organization <name>] [--computer <name>]",
      );
    }
    if (d.ownerExists?.()) {
      io.err("This organization already has an owner. Nothing was changed.\n");
      return 3;
    }
    try {
      await d.createOwner({
        name: values.name,
        email: values.email,
        turnpanel: {
          userId: userId.trim(),
        },
      });
    } catch (e) {
      // Two runs at once: the other one made the owner.
      if (e instanceof ApiError && e.code === "conflict" && d.ownerExists?.()) {
        io.err("This organization already has an owner. Nothing was changed.\n");
        return 3;
      }
      throw e;
    }
    if (values.organization?.trim()) d.setOrganizationName?.(values.organization.trim());
    if (values.computer?.trim()) d.setComputerName?.(values.computer.trim().slice(0, COMPUTER_NAME_MAX));
    io.out(
      `Created ${values.email}, the organization owner, linked to their TurnPanel account. They sign in with TurnPanel.\n`,
    );
    return 0;
  };
  commands.set("signin-link", async (args, io) => {
    const { positionals } = parse(args, {}, "signin-link");
    const email = positionals[0];
    if (!email) return usage("Say who signs in: turnpanel signin-link <email>");
    const person = personByEmail(d.db, email);
    if (!person) {
      throw new ApiError(
        "not_found",
        `${email} isn't a person in this organization. Run \`turnpanel users list\` to see who is.`,
      );
    }
    const token = d.signinLink(person.user_id);
    io.out(
      `Give ${person.name} this link to sign in (it works once, from any computer, for an hour):\n${d.publicUrl()}/sign-in-link?token=${token}\n`,
    );
    return 0;
  });
  // `turnpanel move owner-link [--json]` (migration.md section 6.3): after a move arrives on this machine, a one-time
  // sign-in link for the organization's owner. A TurnPanel Cloud organization signs in with TurnPanel only, and that
  // setting and its account token belong to the Cloud computer, so on the owner's own machine nothing let them in
  // (found 2026-11-14 moving a Cloud computer out). The link works once, for an hour, as `signin-link`'s; from inside,
  // the owner connects the TurnPanel account again or sets a password.
  commands.set("move owner-link", async (args, io) => {
    const { values } = parse(args, { json: { type: "boolean" } }, "move owner-link");
    const owner = d.db.get<{ user_id: string; name: string; email: string | null }>(
      `select p.user_id, u.name, u.email from people p join "user" u on u.id = p.user_id
       where p.role = 'owner' and p.removed_at is null order by p.created_at limit 1`,
    );
    if (!owner) return usage("This organization has no owner yet.");
    const url = `${d.publicUrl()}/sign-in-link?token=${d.signinLink(owner.user_id)}`;
    if (values.json) io.out(`${JSON.stringify({ name: owner.name, email: owner.email, url })}\n`);
    else
      io.out(
        `${owner.name}, sign in to the moved organization here (the link works once, from any computer, for an hour):\n${url}\nThen connect your TurnPanel account in Settings, or set a password.\n`,
      );
    return 0;
  });
  commands.set("account connect", async (_args, io) => {
    if (d.account.info.connected) {
      io.out(
        `This organization is already connected to ${d.account.info.email ?? "a TurnPanel account"}. Run \`turnpanel account disconnect\` first to use another.\n`,
      );
      return 0;
    }
    // The connection is recorded as made by the owner: shell access to the node stands in for them.
    const owner = d.db.get<{
      user_id: string;
    }>("select user_id from people where role = 'owner' and removed_at is null");
    if (!owner) return usage("Create the organization owner first: turnpanel setup");
    let step = await d.account.startConnect(owner.user_id);
    if (step.status !== "pending") return usage("The sign-in didn't start. Try again.");
    io.out(
      `Open ${step.verificationUriComplete ?? step.verificationUri} and enter the code ${step.userCode} to connect this organization to your TurnPanel account.\nWaiting for you to approve it...\n`,
    );
    const wait = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    for (;;) {
      await wait(step.interval * 1000);
      const next = await d.account.pollConnect(step.attemptId, owner.user_id);
      if (next.status === "pending") {
        step = next;
        continue;
      }
      if (next.status === "connected") {
        d.recordAudit("account_connection.changed", {
          change: "connected",
          plan: next.account.plan,
        });
        io.out(
          `Connected to ${next.account.email ?? "your TurnPanel account"}${next.account.plan ? ` (${next.account.plan})` : ""}.\n`,
        );
        return 0;
      }
      io.err(
        next.status === "denied"
          ? "The connection was declined. Run turnpanel account connect to try again.\n"
          : "The code expired before it was approved. Run turnpanel account connect for a new one.\n",
      );
      return 1;
    }
  });
  commands.set("account disconnect", async (_args, io) => {
    const email = d.account.info.email;
    if (!d.account.info.connected) {
      io.out("This organization isn't connected to a TurnPanel account.\n");
      return 0;
    }
    await d.account.disconnect();
    d.recordAudit("account_connection.changed", {
      change: "disconnected",
    });
    io.out(
      `Disconnected from ${email ?? "the TurnPanel account"}. Its features are off until you connect again.\n`,
    );
    return 0;
  });
  commands.set("users list", async (_args, io) => {
    const rows = d.db.all<{
      email: string;
      name: string;
      role: string;
      removed_at: string | null;
    }>(`select u.email as email, u."name" as name, p.role as role, p.removed_at as removed_at
       from people p join "user" u on u.id = p.user_id order by p.created_at`);
    for (const r of rows) io.out(`${r.email}  ${r.name}  ${r.role}${r.removed_at ? "  removed" : ""}\n`);
    if (rows.length === 0) io.out("Nobody has set this organization up yet. Run `turnpanel setup-link`.\n");
    return 0;
  });
  commands.set("users reset", async (args, io) => {
    const { positionals } = parse(args, {}, "users reset");
    const email = positionals[0];
    if (!email) return usage("Say whose password to reset: turnpanel users reset <email>");
    const person = personByEmail(d.db, email);
    if (!person) {
      throw new ApiError(
        "not_found",
        `${email} isn't a person in this organization. Run \`turnpanel users list\` to see who is.`,
      );
    }
    const off = d.passwordsOff?.();
    if (off) throw new ApiError("forbidden", off);
    const { token } = await d.passwordLink(person.user_id);
    io.out(
      `Give ${person.name} this link to set a new password (it works once and expires in 7 days):\n${d.publicUrl()}/password-link?token=${token}\n`,
    );
    return 0;
  });

  // For the fleet agent of a TurnPanel Cloud computer, when an account is banned, deleted or signs out everywhere
  // (cloud.md section 5.4); anyone at the machine can use them too. Nobody linked is not an error: there is nothing
  // to end, so the agent's retries stay quiet.
  const turnpanelUser = (args: string[], tool: string): string => {
    const { values } = parse(
      args,
      {
        "turnpanel-user": {
          type: "string",
        },
      },
      tool,
    );
    const userId = values["turnpanel-user"]?.trim();
    if (!userId) return usage(`Say which TurnPanel account: turnpanel ${tool} --turnpanel-user <userId>`);
    return userId;
  };
  commands.set("sessions revoke", async (args, io) => {
    const userId = turnpanelUser(args, "sessions revoke");
    const revoke = d.revokeTurnpanelSessions;
    if (!revoke) throw new ApiError("unavailable", "This server can't end sessions from here.");
    const done = revoke(userId);
    if (!done) {
      io.out(`Nobody here is linked to the TurnPanel account ${userId}, so there are no sessions to end.\n`);
      return 0;
    }
    io.out(
      done.count === 0
        ? `${done.name} had no sessions to end.\n`
        : `Ended ${done.count} session${done.count === 1 ? "" : "s"} of ${done.name}. They sign in again to carry on.\n`,
    );
    return 0;
  });
  commands.set("identities unlink", async (args, io) => {
    const userId = turnpanelUser(args, "identities unlink");
    const unlink = d.unlinkTurnpanelUser;
    if (!unlink) throw new ApiError("unavailable", "This server can't unlink accounts from here.");
    const done = unlink(userId);
    if (!done) {
      io.out(`Nobody here is linked to the TurnPanel account ${userId}, so there was nothing to unlink.\n`);
      return 0;
    }
    io.out(
      `Unlinked the TurnPanel account ${userId} from ${done.name}. They can't sign in with it any more; an admin can remove them or invite them again.\n`,
    );
    return 0;
  });
  commands.set("secrets rotate-key", async (_args, io) => {
    const result = await d.rotateKey();
    for (const line of result.lines) io.out(`${line}\n`);
    return 0;
  });
  commands.set("cluster join", async (args, io) => {
    const { positionals } = parse(args, {}, "cluster join");
    const invite = positionals[0];
    if (!invite) return usage("Give the invite from the existing node: turnpanel cluster join <invite>");
    const attempt = await d.cluster.requestToJoin(invite);
    io.out(
      `Ask an admin to approve this node. Both screens must show these words:\n\n  ${attempt.code}\n\nWaiting for approval (up to 15 minutes)...\n`,
    );
    await attempt.complete({
      timeoutMs: 15 * 60_000,
    });
    io.out("Joined. This node now has the organization's people, spaces and settings.\n");
    return 0;
  });
  commands.set("cluster approve", async (args, io) => {
    const { positionals, values } = parse(
      args,
      {
        code: {
          type: "string",
        },
      },
      "cluster approve",
    );
    let target = positionals[0];
    if (!target) {
      const waiting = await d.cluster.pendingJoins();
      if (waiting.length === 0) {
        throw new ApiError(
          "not_found",
          "No node is waiting to join. Make an invite with `nodes.join` and run `turnpanel cluster join <invite>` on the new machine.",
        );
      }
      if (waiting.length > 1) {
        return usage(
          `More than one node is waiting (${waiting.map((w) => `${w.name} ${w.nodeId}`).join(", ")}). Say which: turnpanel cluster approve <node>`,
        );
      }
      target = (
        waiting[0] as {
          nodeId: string;
        }
      ).nodeId;
    }
    const owner = d.db.get<{
      user_id: string;
    }>("select user_id from people where role = 'owner' and removed_at is null");
    const approved = await d.cluster.approve(target, owner?.user_id ?? "system", values.code);
    io.out(`Approved ${approved.name}. Its code was ${approved.code}.\n`);
    return 0;
  });
  commands.set("cluster leave", async (_args, io) => {
    const nodes = d.cluster.nodes().filter((n) => !n.removedAt);
    if (nodes.length <= 1) {
      io.out("This node isn't in a cluster with others, so there is nothing to leave.\n");
      return 0;
    }
    await d.cluster.removeNode(d.node.id, {
      caller: "system",
      scope: "manage",
      spaces: "all",
    } as never);
    io.out(
      "This node left the cluster. Its key is refused from now on; to join again, install TurnPanel afresh on this machine and use a new invite.\n",
    );
    return 0;
  });
  commands.set("audit verify", async (_args, io) => {
    const result = await d.audit.verify(d.auditPublicKey, io.signal);
    io.out(`${result.events} events and ${result.seals} seals checked.\n`);
    if (result.ok) {
      io.out("The local audit log is intact at the verified snapshot.\n");
      return 0;
    }
    const b = result.firstBreak;
    io.err(
      `The audit log has been changed: ${b ? `${b.problem} at event ${b.seq} of node ${b.node}` : "a break was found"}.\n`,
    );
    return 1;
  });
  commands.set("audit export", async (args, io) => {
    const { values } = parse(
      args,
      {
        from: {
          type: "string",
        },
        to: {
          type: "string",
        },
        format: {
          type: "string",
        },
      },
      "audit export",
    );
    const format = (values.format ?? "jsonl") as "jsonl" | "ocsf" | "csv";
    if (!["jsonl", "ocsf", "csv"].includes(format)) return usage("--format is jsonl, ocsf or csv.");
    const events: AuditEvent[] = collectAuditEvents(d.audit, {
      ...(values.from
        ? {
            from: values.from,
          }
        : {}),
      ...(values.to
        ? {
            to: values.to,
          }
        : {}),
    });
    io.out(renderAuditExport(d.audit, events, format).body);
    d.recordAudit("audit.exported", {
      format,
      count: events.length,
      via: "admin socket",
    });
    return 0;
  });
  commands.set("backup create", async (args, io) => {
    const { values } = parse(
      args,
      {
        space: {
          type: "string",
        },
        out: {
          type: "string",
        },
        passphrase: {
          type: "string",
        },
      },
      "backup create",
    );
    const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
    const out = resolve(
      values.out ?? join(d.dataDir, "backups", `turnpanel-${values.space ?? "data"}-${stamp}.tpbk`),
    );
    const result = await createBackup({
      dataDir: d.dataDir,
      out,
      nodeSecretKey: d.nodeKey(),
      dataKey: d.dataKey(),
      directory: d.cluster.directory,
      ...(values.space
        ? {
            space: values.space,
          }
        : {}),
      ...(values.passphrase
        ? {
            passphrase: values.passphrase,
          }
        : {}),
    });
    d.recordAudit("backup.created", {
      kind: result.kind,
      bytes: result.bytes,
      key: result.keyKind,
    });
    io.out(
      `Backed up ${result.files} files (${result.bytes} bytes) to ${result.path}, encrypted with ${result.keyKind === "passphrase" ? "your passphrase" : "the organization's key"}.\n`,
    );
    return 0;
  });
  commands.set("backup restore", async (args, io) => {
    const { positionals, values } = parse(
      args,
      {
        passphrase: {
          type: "string",
        },
      },
      "backup restore",
    );
    const file = positionals[0];
    if (!file) return usage("Say which backup: turnpanel backup restore <file>");
    const path = resolve(file);
    if (!existsSync(path)) throw new ApiError("not_found", `${path} doesn't exist.`);
    const header = readHeaderKind(path);
    if (header === "data") {
      throw new ApiError(
        "conflict",
        "This backup holds a whole data folder, which can only be restored into an empty one before the server starts. Stop the server, then run `turnpanel-server restore <file>` on the machine.",
      );
    }
    const result = await restoreBackup({
      file: path,
      dataDir: d.dataDir,
      nodeSecretKey: d.nodeKey(),
      dataKey: d.dataKey(),
      directory: d.cluster.directory,
      selfId: d.node.id,
      ...(values.passphrase
        ? {
            passphrase: values.passphrase,
          }
        : {}),
    });
    d.recordAudit("backup.restored", {
      kind: result.kind,
      spaces: result.spaces,
    });
    io.out(
      `Restored ${result.spaces.length} space${result.spaces.length === 1 ? "" : "s"} onto this node. It is now their home; restart the server to open them.\n`,
    );
    return 0;
  });

  // `turnpanel backup paths --json` (backups.md section 4): what a restore point holds and where, for programs.
  commands.set("backup paths", async (args, io) => {
    const { values } = parse(
      args,
      {
        json: {
          type: "boolean",
        },
      },
      "backup paths",
    );
    if (!d.backups) throw new ApiError("unavailable", "Backups aren't running on this server.");
    const paths = d.backups.paths();
    if (values.json) {
      io.out(`${JSON.stringify(paths)}\n`);
      return 0;
    }
    for (const i of paths.include) io.out(`${i.path} -> ${i.as}\n`);
    for (const db of paths.databases) io.out(`${db.path} -> ${db.as} (copied)\n`);
    if (paths.exclude.length) io.out(`Left out:\n${paths.exclude.map((x) => `  ${x}\n`).join("")}`);
    return 0;
  });

  // `turnpanel move ...` (migration.md section 10): the move from the machine's own shell. The shell is the machine's
  // administrator, so it acts for the organization's owner, as `setup` does.
  const mover = () => {
    const m = d.move?.();
    if (!m) throw new ApiError("unavailable", "Moving isn't available on this server.");
    return m;
  };
  const ownerId = (): string => {
    const o = d.db.get<{ user_id: string }>(
      "select user_id from people where role = 'owner' and removed_at is null",
    );
    if (!o)
      throw new ApiError("conflict", "This organization has no owner yet, so there is nothing to move.");
    return o.user_id;
  };
  const printMove = (io: Parameters<AdminHandler>[1], json: boolean | undefined, m: moveTools.Move) => {
    if (json) io.out(`${JSON.stringify(m)}\n`);
    else
      io.out(
        `Move ${m.id}: ${m.state.replace(/_/g, " ")}${m.target ? ` to ${m.target.platform}/${m.target.arch} (${m.target.fingerprint})` : ""}${m.snapshots.length ? `, ${m.snapshots.length} snapshot${m.snapshots.length === 1 ? "" : "s"}` : ""}${m.error ? `: ${m.error.message}` : ""}\n`,
      );
  };
  commands.set("move start", async (args, io) => {
    const { values } = parse(
      args,
      {
        transport: { type: "string" },
        target: { type: "string" },
        "undo-hours": { type: "string" },
        json: { type: "boolean" },
      },
      "move start",
    );
    const transport = (values.transport ?? "direct") as moveTools.MoveTransport;
    const r = await mover().source.start(
      {
        transport,
        ...(values.target ? { targetId: values.target } : {}),
        ...(values["undo-hours"] ? { undoHours: Number(values["undo-hours"]) } : {}),
      },
      ownerId(),
    );
    if (values.json) io.out(`${JSON.stringify(r)}\n`);
    else
      io.out(
        `Move ${r.move.id} started. On the other machine, use Setup > Move from another TurnPanel, or run:\n  turnpanel move receive --code ${r.code}\nThe code works once, for 24 hours. Keep it to yourself.\n`,
      );
    return 0;
  });
  commands.set("move confirm", async (args, io) => {
    const { values, positionals } = parse(args, { json: { type: "boolean" } }, "move confirm");
    const [moveId, ...words] = positionals;
    if (!moveId || words.length === 0)
      return usage("Give the move and the six words: turnpanel move confirm <moveId> <words>");
    printMove(io, values.json === true, mover().source.confirm(moveId, words.join(" "), ownerId()));
    return 0;
  });
  commands.set("move status", async (args, io) => {
    const { values, positionals } = parse(
      args,
      { json: { type: "boolean" }, follow: { type: "boolean" } },
      "move status",
    );
    const src = mover().source;
    const id = positionals[0];
    if (!id) {
      const all = src.list();
      if (values.json) io.out(`${JSON.stringify(all)}\n`);
      else if (!all.length) io.out("No moves.\n");
      else for (const m of all) printMove(io, false, m);
      return 0;
    }
    for (;;) {
      const m = src.get(id);
      printMove(io, values.json, m);
      if (!values.follow || ["switched", "finished", "rolled_back", "failed", "cancelled"].includes(m.state))
        break;
      await new Promise((r) => setTimeout(r, 5000));
    }
    return 0;
  });
  // `turnpanel move plan [--transport <t>] --json`: what would move and its size (cloud-migration.md section 4.1).
  commands.set("move plan", async (args, io) => {
    const { values } = parse(args, { transport: { type: "string" }, json: { type: "boolean" } }, "move plan");
    const plan = mover().source.plan(
      values.transport ? { transport: values.transport as moveTools.MoveTransport } : {},
    );
    if (values.json) io.out(`${JSON.stringify(plan)}\n`);
    else
      io.out(
        `${plan.sizeBytes} bytes to move${plan.blockers.length ? `; can't move: ${plan.blockers.map((b) => b.detail).join("; ")}` : ""}\n`,
      );
    return 0;
  });
  // `turnpanel move target-status --json`: this machine as a move's target (cloud-migration.md section 4.4).
  commands.set("move target-status", async (args, io) => {
    const { values } = parse(args, { json: { type: "boolean" } }, "move target-status");
    const st = mover().target.status();
    if (values.json) io.out(`${JSON.stringify(st)}\n`);
    else io.out(`${st.state}${st.error ? `: ${st.error}` : ""}\n`);
    return 0;
  });
  commands.set("move switch", async (args, io) => {
    const { values, positionals } = parse(
      args,
      { at: { type: "string" }, json: { type: "boolean" } },
      "move switch",
    );
    if (!positionals[0]) return usage("Say which move: turnpanel move switch <moveId> [--at <time>]");
    printMove(io, values.json === true, mover().source.switch(positionals[0], values.at, ownerId()));
    return 0;
  });
  commands.set("move cancel", async (args, io) => {
    const { values, positionals } = parse(args, { json: { type: "boolean" } }, "move cancel");
    if (!positionals[0]) return usage("Say which move: turnpanel move cancel <moveId>");
    printMove(io, values.json === true, await mover().source.cancel(positionals[0], ownerId()));
    return 0;
  });
  commands.set("move undo", async (args, io) => {
    const { values, positionals } = parse(
      args,
      { "target-off": { type: "boolean" }, json: { type: "boolean" } },
      "move undo",
    );
    if (!positionals[0]) return usage("Say which move: turnpanel move undo <moveId> [--target-off]");
    printMove(
      io,
      values.json === true,
      await mover().source.undo(positionals[0], values["target-off"] === true, ownerId()),
    );
    return 0;
  });
  commands.set("move finish", async (args, io) => {
    const { values, positionals } = parse(args, { json: { type: "boolean" } }, "move finish");
    if (!positionals[0]) return usage("Say which move: turnpanel move finish <moveId>");
    printMove(io, values.json === true, await mover().source.finish(positionals[0], ownerId()));
    return 0;
  });
  commands.set("move cleanup", async (args, io) => {
    const { values, positionals } = parse(args, { "confirm-name": { type: "string" } }, "move cleanup");
    if (!positionals[0] || !values["confirm-name"])
      return usage("turnpanel move cleanup <moveId> --confirm-name <organization name>");
    const r = mover().source.cleanup(positionals[0], values["confirm-name"], ownerId());
    io.out(`The old organization (${r.removedBytes} bytes) is deleted when the server next starts.\n`);
    return 0;
  });
  commands.set("move address-done", async (args, io) => {
    const { positionals } = parse(args, {}, "move address-done");
    if (!positionals[0]) return usage("Say which move: turnpanel move address-done <moveId>");
    printMove(io, false, mover().source.addressDone(positionals[0]));
    return 0;
  });
  commands.set("move export", async (args, io) => {
    const { values, positionals } = parse(args, { out: { type: "string" } }, "move export");
    if (!positionals[0] || !values.out) return usage("turnpanel move export <moveId> --out <path>");
    const r = await mover().source.exportFile(positionals[0], values.out, ownerId());
    io.out(
      `Wrote ${r.file} (${r.bytes} bytes). This organization is now moved; load the file on the other machine.\n`,
    );
    return 0;
  });
  commands.set("move receive", async (args, io) => {
    const { values } = parse(
      args,
      {
        code: { type: "string" },
        file: { type: "string" },
        follow: { type: "boolean" },
        json: { type: "boolean" },
      },
      "move receive",
    );
    if (!values.code) return usage("turnpanel move receive --code <code> [--file <path>] [--follow]");
    const tgt = mover().target;
    if (values.file) {
      const checked = await tgt.openFile(values.code, values.file);
      io.out(`Importing ${checked.organization.name} from ${checked.source}.\n`);
      tgt.importFile();
      io.out("Restored the move's file. TurnPanel restarts as the moved organization.\n");
      return 0;
    }
    const opened = await tgt.open(values.code);
    if (values.json) {
      // For programs (TurnPanel Cloud's fleet agent, cloud-migration.md section 4.3): the move and its check phrase.
      io.out(`${JSON.stringify(opened)}\n`);
      return 0;
    }
    io.out(
      `Receiving ${opened.organization.name} from ${opened.source}.\nConfirm on the other machine that it shows these words:\n  ${opened.checkPhrase}\n`,
    );
    while (values.follow) {
      await new Promise((r) => setTimeout(r, 5000));
      const st = tgt.status();
      io.out(
        `${st.state}${st.bytesTotal ? ` ${st.bytesDone}/${st.bytesTotal} bytes` : ""}${st.error ? `: ${st.error}` : ""}\n`,
      );
      if (["switched", "cancelled", "failed", "rolled_back"].includes(st.state)) break;
    }
    return 0;
  });

  // `turnpanel backups run --target <id> [--wait] [--json]` (cli.md section 3): a backup now, from the machine's own
  // shell with no API token, as TurnPanel Cloud's fleet agent runs it. Answers `{ runId, state, snapshotId?, error? }`.
  commands.set("backups run", async (args, io) => {
    const { values } = parse(
      args,
      {
        target: {
          type: "string",
        },
        wait: {
          type: "boolean",
        },
        json: {
          type: "boolean",
        },
      },
      "backups run",
    );
    if (!d.backups) throw new ApiError("unavailable", "Backups aren't running on this server.");
    if (!values.target)
      return usage("Say which target: turnpanel backups run --target <id> [--wait] [--json]");
    const started = d.backups.startRun(values.target, "manual");
    const run = values.wait ? await started.wait : started.run;
    d.recordAudit("backup.run_started", {
      targetId: values.target,
      runId: run.id,
      via: "admin socket",
    });
    const answer = {
      runId: run.id,
      state: run.state,
      ...(run.snapshotId
        ? {
            snapshotId: run.snapshotId,
          }
        : {}),
      ...(run.error
        ? {
            error: run.error,
          }
        : {}),
    };
    if (values.json) io.out(`${JSON.stringify(answer)}\n`);
    else
      io.out(
        values.wait
          ? `Backup ${run.id}: ${run.state}${run.error ? `: ${run.error}` : ""}${run.snapshotId ? ` (restore point ${run.snapshotId})` : ""}\n`
          : `Backup ${run.id} started. Follow it in Settings > Backups.\n`,
      );
    return values.wait && (run.state === "failed" || run.state === "cancelled") ? 1 : 0;
  });
  commands.set("logs", async (args, io) => {
    const { values } = parse(
      args,
      {
        space: {
          type: "string",
        },
        follow: {
          type: "boolean",
        },
        lines: {
          type: "string",
        },
      },
      "logs",
    );
    const limit = Math.min(1000, Math.max(1, Number(values.lines ?? 100) || 100));
    const show = (l: { time: string; level: string; component: string; message: string }) =>
      io.out(`${l.time} ${l.level.padEnd(5)} ${l.component}: ${l.message}\n`);
    let last = "";
    for (const l of d.readLogs({
      limit,
      ...(values.space
        ? {
            space: values.space,
          }
        : {}),
    })) {
      show(l);
      last = l.time;
    }
    if (!values.follow) return 0;
    await new Promise<void>((done) => {
      const timer = setInterval(() => {
        for (const l of d.readLogs({
          limit: 500,
          ...(values.space
            ? {
                space: values.space,
              }
            : {}),
          ...(last
            ? {
                since: last,
              }
            : {}),
        })) {
          if (l.time <= last) continue;
          show(l);
          last = l.time;
        }
      }, 500);
      io.signal.addEventListener("abort", () => {
        clearInterval(timer);
        done();
      });
    });
    return 0;
  });
  commands.set("report", async (args, io) => {
    const { positionals, values } = parse(
      args,
      {
        hours: {
          type: "string",
        },
        space: {
          type: "string",
        },
      },
      "report",
    );
    const readout = await d.health.run({
      verifyAudit: true,
    });
    const built = d.health.reports.create({
      description: positionals.join(" ") || "Report made with turnpanel report.",
      space: values.space,
      hours: Math.min(168, Math.max(1, Number(values.hours ?? 24) || 24)),
      checks: readout.checks,
      createdBy: undefined,
    });
    io.out(`The report is saved in ${built.path}\n`);
    for (const f of built.files) io.out(`  ${f.name}  ${f.summary}\n`);
    io.out("Nothing was sent. Share the folder with support if you want them to look at it.\n");
    return 0;
  });
  return commands;
}

/** Whether a backup file is of the data folder or one space, read from its plain header. */
function readHeaderKind(path: string): "data" | "space" | undefined {
  const magic = Buffer.from("TPBK1\n");
  const head = readFileSync(path).subarray(0, 4096);
  if (!head.subarray(0, magic.length).equals(magic)) return undefined;
  const len = head.readUInt32LE(magic.length);
  try {
    const text = readFileSync(path)
      .subarray(magic.length + 4, magic.length + 4 + len)
      .toString("utf8");
    return (
      JSON.parse(text) as {
        kind?: "data" | "space";
      }
    ).kind;
  } catch {
    return undefined;
  }
}
