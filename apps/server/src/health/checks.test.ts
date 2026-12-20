import { describe, expect, it } from "vitest";
import {
  addonState,
  airGapState,
  auditChain,
  auditLogWritable,
  backupsRecent,
  clockInSync,
  dataFolderPermissions,
  diskFree,
  type HealthFacts,
  httpsCertificate,
  mailSending,
  modelEngine,
  overallStatus,
  runChecks,
  secretKeySource,
  signInPossible,
  sortChecks,
  spaceVm,
  virtualisation,
} from "./checks.js";

const GIB = 1024 ** 3;
const NOW = new Date("2026-06-01T12:00:00Z");

function facts(over: Partial<HealthFacts> = {}): HealthFacts {
  return {
    now: NOW,
    platform: "linux",
    dataDir: "/srv/turnpanel-data",
    disk: { freeBytes: 200 * GIB, totalBytes: 500 * GIB },
    dataFolder: { exists: true, readable: true, writable: true, mode: 0o40700 },
    secretKey: { source: "key-file", fileTooOpen: undefined },
    audit: {
      writable: true,
      chain: {
        progress: 120,
        mode: "full",
        completedAt: NOW.getTime(),
        result: { ok: true, events: 120, seals: 3, firstBreak: null },
      },
    },
    clock: { offsetMs: 40 },
    certificate: { mode: "acme", expiresAt: new Date("2026-08-01T00:00:00Z"), problem: undefined },
    vm: { available: true, reason: "The hypervisor is available." },
    spaces: [{ id: "spc_alpha", name: "Sales", status: "running", stoppedOnPurpose: false }],
    modelEngine: { expected: true, running: true, detail: undefined },
    smtp: { configured: true, host: "mail.example.org", port: 587, reachable: true, error: undefined },
    backups: {
      targets: [
        {
          id: "bkt_1",
          name: "Office bucket",
          status: "pass",
          detail: "The newest restore point is from today.",
        },
      ],
      problem: null,
    },
    signIn: {
      methods: ["password", "code", "passkey", "turnpanel"],
      turnpanelProblem: null,
      codes: false,
      passkeys: 0,
    },
    addon: {
      state: "running",
      version: "1.0.0",
      unsigned: false,
      path: "/srv/turnpanel-data/node/addon/turnpanel-addon-1.0.0",
      reason: null,
      updateProblem: null,
    },
    airGap: false,
    ...over,
  };
}

describe("health rules", () => {
  it("passes everything on a healthy node", () => {
    const checks = runChecks(facts());
    expect(checks.every((c) => c.status === "pass")).toBe(true);
    expect(overallStatus(checks)).toBe("pass");
    // Ids are stable and unique per space.
    expect(checks.map((c) => c.id)).toContain("space.vm_running");
    expect(new Set(checks.map((c) => `${c.id}/${c.spaceId}`)).size).toBe(checks.length);
  });

  it("grades disk space and says how much is left", () => {
    expect(diskFree(facts({ disk: { freeBytes: 3 * GIB, totalBytes: 500 * GIB } })).status).toBe("warn");
    expect(diskFree(facts({ disk: { freeBytes: 0.5 * GIB, totalBytes: 500 * GIB } })).status).toBe(
      "critical",
    );
    expect(diskFree(facts({ disk: { freeBytes: 20 * GIB, totalBytes: 1000 * GIB } })).status).toBe("warn");
    expect(diskFree(facts({ disk: null })).status).toBe("unknown");
    expect(diskFree(facts()).detail).toBe("200 GiB free of 500 GiB where the data folder is.");
  });

  it("checks the data folder's permissions, and gives a fix when it is open to others", () => {
    expect(dataFolderPermissions(facts()).status).toBe("pass");
    const open = dataFolderPermissions(
      facts({ dataFolder: { exists: true, readable: true, writable: true, mode: 0o40755 } }),
    );
    expect(open.status).toBe("warn");
    expect(open.fix?.command).toBe("chmod 700 /srv/turnpanel-data");
    expect(
      dataFolderPermissions(
        facts({ dataFolder: { exists: true, readable: true, writable: false, mode: 0o40700 } }),
      ).status,
    ).toBe("critical");
    expect(
      dataFolderPermissions(
        facts({ dataFolder: { exists: false, readable: false, writable: false, mode: undefined } }),
      ).status,
    ).toBe("critical");
    expect(
      dataFolderPermissions(
        facts({
          platform: "win32",
          dataFolder: { exists: true, readable: true, writable: true, mode: undefined },
        }),
      ).status,
    ).toBe("info");
  });

  it("names the secret key's source and warns about an open key file", () => {
    expect(
      secretKeySource(facts({ secretKey: { source: "keychain", fileTooOpen: undefined } })).detail,
    ).toMatch(/keychain/);
    expect(secretKeySource(facts({ secretKey: { source: undefined, fileTooOpen: undefined } })).status).toBe(
      "unknown",
    );
    const open = secretKeySource(facts({ secretKey: { source: "key-file", fileTooOpen: "/etc/tp/key" } }));
    expect(open.status).toBe("warn");
    expect(open.fix?.command).toBe("chmod 600 /etc/tp/key");
  });

  it("is critical when the audit log can't be written or its chain breaks", () => {
    expect(auditLogWritable(facts({ audit: { writable: false, chain: { progress: 0 } } })).status).toBe(
      "critical",
    );
    expect(auditChain(facts({ audit: { writable: true, chain: { progress: 0 } } })).status).toBe("unknown");
    const broken = auditChain(
      facts({
        audit: {
          writable: true,
          chain: {
            progress: 7,
            mode: "full",
            completedAt: NOW.getTime(),
            result: {
              ok: false,
              events: 7,
              seals: 1,
              firstBreak: { node: "node_test", seq: 8, problem: "Event 8 is missing." },
            },
          },
        },
      }),
    );
    expect(broken.status).toBe("critical");
    expect(broken.detail).toContain("Event 8 is missing.");
  });

  it("warns past five seconds of clock offset, and says so plainly on a single node", () => {
    expect(clockInSync(facts({ clock: { offsetMs: null } })).status).toBe("info");
    expect(clockInSync(facts({ clock: { offsetMs: 6000 } })).status).toBe("warn");
    expect(clockInSync(facts({ clock: { offsetMs: -6000 } })).detail).toMatch(/behind/);
    expect(clockInSync(facts({ clock: { offsetMs: 400_000 } })).status).toBe("critical");
  });

  it("grades certificate expiry differently when renewal is automatic", () => {
    const at = (days: number, mode: "acme" | "files") => ({
      certificate: { mode, expiresAt: new Date(NOW.getTime() + days * 86_400_000), problem: undefined },
    });
    expect(httpsCertificate(facts(at(40, "acme"))).status).toBe("pass");
    expect(httpsCertificate(facts(at(10, "acme"))).status).toBe("warn");
    expect(httpsCertificate(facts(at(18, "files"))).status).toBe("warn");
    expect(httpsCertificate(facts(at(18, "acme"))).status).toBe("pass");
    expect(httpsCertificate(facts(at(3, "files"))).status).toBe("critical");
    expect(httpsCertificate(facts(at(-2, "files"))).detail).toMatch(/expired 2 days ago/);
    expect(
      httpsCertificate(facts({ certificate: { mode: "off", expiresAt: null, problem: undefined } })).status,
    ).toBe("info");
    expect(
      httpsCertificate(
        facts({ certificate: { mode: "files", expiresAt: null, problem: "The file is missing." } }),
      ).detail,
    ).toBe("The file is missing.");
  });

  it("reports the reason virtualisation is missing, and how serious that is", () => {
    const missing = { available: false, reason: "/dev/kvm isn't there." };
    const empty = virtualisation(facts({ vm: missing, spaces: [] }));
    expect(empty.status).toBe("warn");
    expect(empty.detail).toContain("/dev/kvm isn't there.");
    expect(virtualisation(facts({ vm: missing })).status).toBe("critical");
  });

  it("describes each space's VM", () => {
    const space = (status: HealthFacts["spaces"][number]["status"], stoppedOnPurpose = false) =>
      spaceVm(facts(), { id: "spc_alpha", name: "Sales", status, stoppedOnPurpose });
    expect(space("running").status).toBe("pass");
    expect(space("stopped", true).status).toBe("info");
    expect(space("stopped").status).toBe("warn");
    expect(space("restarting").status).toBe("info");
    expect(space("crashed")).toMatchObject({ status: "critical", spaceId: "spc_alpha", scope: "space" });
    expect(space("unavailable").status).toBe("warn");
    expect(space("crashed").fix?.route).toBe("/spaces/spc_alpha/runtime");
  });

  it("checks the model engine only when models are placed", () => {
    expect(modelEngine(facts({ modelEngine: null })).status).toBe("info");
    expect(
      modelEngine(facts({ modelEngine: { expected: false, running: false, detail: undefined } })).status,
    ).toBe("info");
    expect(
      modelEngine(facts({ modelEngine: { expected: true, running: false, detail: undefined } })).status,
    ).toBe("warn");
  });

  it("checks SMTP only when it is set", () => {
    const smtp = (over: Partial<HealthFacts["smtp"]>) => facts({ smtp: { ...facts().smtp, ...over } });
    expect(
      mailSending(smtp({ configured: false, host: undefined, port: undefined, reachable: null })).status,
    ).toBe("info");
    expect(mailSending(smtp({ reachable: false, error: "ECONNREFUSED" })).detail).toMatch(
      /can't be reached \(ECONNREFUSED\)/,
    );
    expect(mailSending(smtp({ reachable: null })).status).toBe("unknown");
  });

  it("names the check workspace.mail and reports TurnPanel's mail bridge in place of SMTP", () => {
    expect(mailSending(facts()).id).toBe("workspace.mail");
    const bridge = (over: Partial<NonNullable<HealthFacts["mailBridge"]>>) =>
      facts({
        mailBridge: { unavailable: null, limitedUntil: null, problem: null, lastSentAt: null, ...over },
      });
    expect(mailSending(bridge({}))).toMatchObject({ status: "pass" });
    expect(mailSending(bridge({})).detail).toMatch(/mail bridge as the connected account/);
    const off = mailSending(
      bridge({ unavailable: "Sending email through TurnPanel needs the TurnPanel add-on." }),
    );
    expect(off.status).toBe("warn");
    expect(off.detail).toMatch(/needs the TurnPanel add-on/);
    const limited = mailSending(bridge({ limitedUntil: "2026-06-02T00:00:00Z" }));
    expect(limited.status).toBe("warn");
    expect(limited.detail).toMatch(/used up until 2026-06-02T00:00:00Z/);
    expect(mailSending(bridge({ problem: "only for TurnPanel Cloud computers" })).status).toBe("warn");
  });

  it("is critical when nobody can sign in with the listed methods, and names the sign-in link", () => {
    const signIn = (over: Partial<NonNullable<HealthFacts["signIn"]>>) =>
      facts({ signIn: { ...(facts().signIn as NonNullable<HealthFacts["signIn"]>), ...over } });
    expect(signInPossible(facts())).toMatchObject({ id: "workspace.sign_in", status: "pass" });
    const locked = signInPossible(
      signIn({
        methods: ["turnpanel"],
        turnpanelProblem: "Sign in with TurnPanel needs the TurnPanel add-on.",
      }),
    );
    expect(locked.status).toBe("critical");
    expect(locked.detail).toMatch(
      /only Sign in with TurnPanel.*needs the TurnPanel add-on.*Nobody can sign in/,
    );
    expect(locked.fix?.command).toBe("turnpanel signin-link <email>");
    // Passkeys count only once someone has one.
    expect(signInPossible(signIn({ methods: ["passkey"], passkeys: 0 })).status).toBe("critical");
    expect(signInPossible(signIn({ methods: ["passkey"], passkeys: 2 })).status).toBe("pass");
    // Another way in is enough, and the one that is off is named.
    const partly = signInPossible(
      signIn({ methods: ["password", "turnpanel"], turnpanelProblem: "Not connected." }),
    );
    expect(partly.status).toBe("pass");
    expect(partly.detail).toMatch(/Not right now: Sign in with TurnPanel \(Not connected\.\)/);
  });

  it("shows the air-gap state", () => {
    expect(airGapState(facts({ airGap: true })).status).toBe("info");
    expect(airGapState(facts({ airGap: true })).detail).toMatch(/no outside calls/);
    expect(airGapState(facts()).status).toBe("pass");
  });

  it("shows the add-on's state, warning while an unsigned one from addon_path runs", () => {
    const addon = (over: Partial<NonNullable<HealthFacts["addon"]>>) =>
      facts({ addon: { ...(facts().addon as NonNullable<HealthFacts["addon"]>), ...over } });
    expect(addonState(facts())).toMatchObject({ id: "node.addon", status: "pass" });
    const none = addonState(addon({ state: "not_installed", version: null, path: null }));
    expect(none.status).toBe("info");
    expect(none.detail).toMatch(/official builds/);
    const dev = addonState(addon({ unsigned: true, path: "/home/sam/addon/turnpanel-addon" }));
    expect(dev.status).toBe("warn");
    expect(dev.detail).toMatch(/without a signature check/);
    const crashed = addonState(addon({ state: "failed", reason: "It stopped three times in five minutes." }));
    expect(crashed.status).toBe("warn");
    expect(crashed.detail).toMatch(/three times/);
    expect(addonState(addon({ state: "refused", reason: "Refused." })).status).toBe("warn");
    expect(addonState(addon({ state: "air_gap" })).status).toBe("info");
    const ignored = addonState(
      addon({ bundledProblem: "The add-on bundled with this build was ignored: bad signature." }),
    );
    expect(ignored.status).toBe("warn");
    expect(ignored.detail).toMatch(/bundled with this build was ignored/);
  });

  it("sorts failing checks first and takes the worst as the overall status", () => {
    const checks = runChecks(
      facts({
        disk: { freeBytes: 0.2 * GIB, totalBytes: 500 * GIB },
        clock: { offsetMs: 9000 },
        modelEngine: null,
      }),
    );
    const sorted = sortChecks(checks);
    expect(sorted.slice(0, 2).map((c) => c.status)).toEqual(["critical", "warn"]);
    expect(overallStatus(checks)).toBe("critical");
    expect(overallStatus(runChecks(facts({ modelEngine: null, airGap: true })))).toBe("pass");
  });
});

describe("workspace.backups", () => {
  const t = (status: "pass" | "warn" | "critical" | "info", name = "Office bucket") => ({
    id: name,
    name,
    status,
    detail: `${name}: ${status}.`,
  });
  it("is info without a target, and the worst target's state otherwise", () => {
    expect(backupsRecent(facts({ backups: { targets: [], problem: null } })).status).toBe("info");
    expect(backupsRecent(facts({ backups: { targets: [t("pass")], problem: null } })).status).toBe("pass");
    const worst = backupsRecent(
      facts({
        backups: { targets: [t("pass"), t("critical", "Old disk"), t("warn", "Cloud")], problem: null },
      }),
    );
    expect(worst).toMatchObject({ status: "critical", fix: { route: "/settings/backups" } });
    expect(worst.detail).toContain("Old disk: critical.");
    expect(worst.detail).toContain("Cloud: warn.");
    expect(
      backupsRecent(facts({ backups: { targets: [], problem: "The managed target file is missing." } }))
        .status,
    ).toBe("warn");
  });
});
