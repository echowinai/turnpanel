import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Harness, PRIYA, SAM } from "../identity/harness.js";
import { acceptInvitation, createInvitation, createOwner } from "../identity/people.js";
import { revokeTurnpanelSessions, unlinkTurnpanelUser } from "../identity/turnpanel-admin.js";
import { linkTurnpanel, personLinkedTo } from "../identity/turnpanel-link.js";
import { buildHostCommands, type HostCommandDeps } from "./commands.js";

// `turnpanel sessions revoke` and `turnpanel identities unlink --turnpanel-user <userId>` over the admin socket
// (cli.md section 3), as a TurnPanel Cloud computer's fleet agent runs them (cloud.md section 5.4).

const PRIYA_ACCOUNT = { userId: "tpu_priya_2", email: "priya@example.org", name: "Priya Shah" };

let h: Harness;
let priya: string;
let commands: ReturnType<typeof buildHostCommands>;
beforeEach(async () => {
  h = new Harness();
  const owner = (await createOwner(h.ctx, SAM)).personId;
  const inv = createInvitation(h.ctx, { by: h.asPerson(owner), email: PRIYA.email, role: "member" });
  priya = (await acceptInvitation(h.ctx, { token: inv.token, name: PRIYA.name, password: PRIYA.password }))
    .personId;
  linkTurnpanel(h.ctx, {
    personId: priya,
    account: PRIYA_ACCOUNT,
    actor: { type: "person", id: priya },
    how: "profile",
  });
  commands = buildHostCommands({
    db: h.db,
    revokeTurnpanelSessions: (userId: string) => revokeTurnpanelSessions(h.ctx, userId),
    unlinkTurnpanelUser: (userId: string) => unlinkTurnpanelUser(h.ctx, userId),
  } as unknown as HostCommandDeps);
});
afterEach(() => h.close());

async function run(name: string, args: string[]) {
  const out: string[] = [];
  const handler = commands.get(name);
  if (!handler) throw new Error(`no ${name}`);
  const code = await handler(args, {
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    signal: new AbortController().signal,
  });
  return { code, out: out.join("") };
}

const sessions = (personId: string) =>
  h.db.get<{ n: number }>(`select count(*) as n from "session" where "userId" = ?`, [personId])?.n ?? 0;

describe("sessions revoke --turnpanel-user", () => {
  it("ends every session of the linked person, and only theirs", async () => {
    await h.signIn(PRIYA.email, PRIYA.password);
    await h.signIn(PRIYA.email, PRIYA.password);
    await h.signIn(SAM.email, SAM.password);
    expect(sessions(priya)).toBe(2);
    const r = await run("sessions revoke", ["--turnpanel-user", PRIYA_ACCOUNT.userId]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Ended 2 sessions of Priya Shah (priya@example.org)");
    expect(sessions(priya)).toBe(0);
    expect(h.db.get<{ n: number }>(`select count(*) as n from "session"`)?.n).toBe(1);
    expect(h.audit.events.at(-1)).toMatchObject({
      action: "session.revoked",
      actor: { type: "system" },
      target: { id: priya },
    });
    // The link stays: they can sign in again.
    expect(personLinkedTo(h.ctx, PRIYA_ACCOUNT.userId)).toBe(priya);
  });

  it("succeeds with nothing to do when nobody is linked to the account", async () => {
    const r = await run("sessions revoke", ["--turnpanel-user", "tpu_nobody"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Nobody here is linked to the TurnPanel account tpu_nobody");
    expect((await run("sessions revoke", ["--turnpanel-user", PRIYA_ACCOUNT.userId])).out).toContain(
      "had no sessions to end",
    );
  });

  it("needs the account", async () => {
    await expect(run("sessions revoke", [])).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("identities unlink --turnpanel-user", () => {
  it("removes the link and keeps the person", async () => {
    const r = await run("identities unlink", ["--turnpanel-user", PRIYA_ACCOUNT.userId]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Unlinked the TurnPanel account tpu_priya_2 from Priya Shah");
    expect(personLinkedTo(h.ctx, PRIYA_ACCOUNT.userId)).toBeUndefined();
    expect(h.db.get("select removed_at from people where user_id = ?", [priya])).toEqual({
      removed_at: null,
    });
    expect(h.audit.actions()).toContain("turnpanel_account.unlinked");
    const again = await run("identities unlink", ["--turnpanel-user", PRIYA_ACCOUNT.userId]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("nothing to unlink");
  });
});
