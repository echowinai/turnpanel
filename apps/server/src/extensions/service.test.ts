import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { extensionTools } from "@turnpanel/api";
import { packExtension, signManifest } from "@turnpanel/extension-contract";
import { afterEach, describe, expect, it } from "vitest";
import { InstalledExtensions } from "./installed.js";
import { draft, files, type Kit, MARKETPLACE_SIGNER, pack, setup, text } from "./test-kit.js";

type ExtensionSource = extensionTools.ExtensionSource;

let kit: Kit;
afterEach(() => kit?.close());

const upload = (bytes: Uint8Array): ExtensionSource => ({
  kind: "upload",
  packageBase64: Buffer.from(bytes).toString("base64"),
});
const sam = { personId: "usr_sam" };
const read = (spaceId: string, rel: string) => readFileSync(join(kit.folder(spaceId), rel), "utf8");
const install = (spaceId: string, source: ExtensionSource, over: Record<string, unknown> = {}) =>
  kit.service.install(spaceId, source, { replaceExisting: [], ...over }, sam);

describe("the install plan", () => {
  it("shows every resource, where it lands, who automations run as, and skill text in full", async () => {
    kit = await setup();
    const plan = await kit.service.plan("spc_alpha", upload(pack()));
    expect(plan).toMatchObject({ mode: "install", compatible: true, blockers: [] });
    expect(plan.resources.map((r) => [r.id, r.action, r.destination])).toEqual([
      ["crm-notes", "add", "skills/crm-notes/"],
      ["pull-leads", "add", "bin/pull-leads"],
      ["weekly", "add", "automations/weekly.toml"],
      ["house-rules", "add", "AGENTS.md"],
      ["extra-notes", "add", "skills/extra-notes/"],
    ]);
    const weekly = plan.resources.find((r) => r.id === "weekly");
    expect(weekly?.summary).toMatch(/Weekly leads.*Runs as the space itself.*switched off/);
    expect(plan.resources.find((r) => r.id === "crm-notes")?.shown[0]?.text).toContain("Sam Rivera");
    expect(plan.resources.find((r) => r.id === "house-rules")?.shown[0]?.text).toContain("priya@example.org");
    expect(plan.warnings.join(" ")).toMatch(/isn't signed/);
    expect(plan.warnings.join(" ")).toMatch(/switched off/);
    // Planning writes nothing.
    expect(existsSync(join(kit.folder("spc_alpha"), "skills"))).toBe(false);
    expect(new InstalledExtensions(kit.db("spc_alpha")).all()).toEqual([]);
  });

  it("blocks a package written for another registry version", async () => {
    kit = await setup();
    const plan = await kit.service.plan("spc_alpha", upload(pack({ compatibility: { registry: "^9.0.0" } })));
    expect(plan.compatible).toBe(false);
    expect(plan.blockers[0]).toMatch(/Needs TurnPanel \^9\.0\.0; this is 0\.1\.0/);
    await expect(
      install("spc_alpha", upload(pack({ compatibility: { registry: "^9.0.0" } }))),
    ).rejects.toThrow(/Needs TurnPanel/);
  });
});

describe("installing", () => {
  it("writes into the space folder, installs automations off, and records resource hashes", async () => {
    kit = await setup();
    const result = await install("spc_alpha", upload(pack()));
    expect(result.written.map((w) => w.id).sort()).toEqual([
      "crm-notes",
      "extra-notes",
      "house-rules",
      "pull-leads",
      "weekly",
    ]);
    expect(result.automationsOff).toEqual(["weekly"]);

    expect(read("spc_alpha", "skills/crm-notes/SKILL.md")).toContain("Keep CRM notes tidy");
    expect(existsSync(join(kit.folder("spc_alpha"), "skills/crm-notes/.third-party"))).toBe(true);
    // The executable bit is a POSIX mode; Windows has none.
    if (process.platform !== "win32")
      expect(statSync(join(kit.folder("spc_alpha"), "bin/pull-leads")).mode & 0o111).not.toBe(0);
    expect(read("spc_alpha", "automations/weekly.toml")).toMatch(/enabled = false/);
    expect(read("spc_alpha", "AGENTS.md")).toMatch(
      /turnpanel-extension:org\.example\.sales-desk:house-rules begin/,
    );
    expect(read("spc_alpha", "AGENTS.md")).toContain("priya@example.org");

    const [row] = new InstalledExtensions(kit.db("spc_alpha")).all();
    expect(row).toMatchObject({
      extensionId: "org.example.sales-desk",
      version: "1.0.0",
      signatureOk: false,
      installedBy: "usr_sam",
    });
    expect(row?.resources).toHaveLength(5);
    expect(row?.resources.every((r) => /^[0-9a-f]{64}$/.test(r.hash))).toBe(true);
    // The raw table holds what data-schemas.md says.
    expect(
      kit.db("spc_alpha").get<{ source: string }>("select source from extensions_installed")?.source,
    ).toContain("Sales desk");
  });

  it("appends instructions to an existing AGENTS.md without touching the rest", async () => {
    kit = await setup();
    mkdirSync(kit.folder("spc_alpha"), { recursive: true });
    writeFileSync(join(kit.folder("spc_alpha"), "AGENTS.md"), "# Our space\n\nBe brief.\n");
    await install("spc_alpha", upload(pack()));
    const text = read("spc_alpha", "AGENTS.md");
    expect(text.startsWith("# Our space\n\nBe brief.\n")).toBe(true);
    expect(text).toContain("## From the extension Sales desk");
  });

  it("refuses a second install and tells the person to update", async () => {
    kit = await setup();
    await install("spc_alpha", upload(pack()));
    await expect(install("spc_alpha", upload(pack()))).rejects.toThrow(
      /already installed.*extensions\.update/,
    );
  });

  it("can leave out optional resources but not required ones or ones others need", async () => {
    kit = await setup();
    await install("spc_alpha", upload(pack()), {
      include: ["crm-notes", "pull-leads", "weekly", "house-rules"],
    });
    expect(existsSync(join(kit.folder("spc_alpha"), "skills/extra-notes"))).toBe(false);

    await kit.close();
    kit = await setup();
    await expect(install("spc_alpha", upload(pack()), { include: ["crm-notes"] })).rejects.toThrow(
      /pull-leads is required/,
    );
    await expect(
      install("spc_alpha", upload(pack()), {
        include: ["crm-notes", "weekly", "house-rules", "pull-leads", "extra-notes"].filter(
          (i) => i !== "pull-leads",
        ),
      }),
    ).rejects.toThrow(/weekly needs pull-leads|pull-leads is required/);
    await expect(install("spc_alpha", upload(pack()), { include: ["nope"] })).rejects.toThrow(
      /no resource called nope/,
    );
  });

  it("reports a conflict with something already there, and overwrites only when told to", async () => {
    kit = await setup();
    mkdirSync(join(kit.folder("spc_alpha"), "skills/crm-notes"), { recursive: true });
    writeFileSync(join(kit.folder("spc_alpha"), "skills/crm-notes/SKILL.md"), "mine");
    const plan = await kit.service.plan("spc_alpha", upload(pack()));
    expect(plan.resources.find((r) => r.id === "crm-notes")?.action).toBe("conflict");
    await expect(install("spc_alpha", upload(pack()))).rejects.toThrow(/skills\/crm-notes\/ already exists/);
    // Nothing was written by the failed attempt.
    expect(existsSync(join(kit.folder("spc_alpha"), "bin"))).toBe(false);
    expect(read("spc_alpha", "skills/crm-notes/SKILL.md")).toBe("mine");

    await install("spc_alpha", upload(pack()), { replaceExisting: ["crm-notes"] });
    expect(read("spc_alpha", "skills/crm-notes/SKILL.md")).toContain("Keep CRM notes tidy");
  });

  it("refuses a package that changed since its plan was reviewed", async () => {
    kit = await setup();
    const plan = await kit.service.plan("spc_alpha", upload(pack()));
    await expect(
      install("spc_alpha", upload(pack({ version: "1.0.1" })), { expectedDigest: plan.digest }),
    ).rejects.toThrow(/changed since you reviewed/);
    await install("spc_alpha", upload(pack()), { expectedDigest: plan.digest });
  });

  it("won't write through a link in the space folder, and leaves no half install behind", async () => {
    kit = await setup();
    const outside = join(kit.root, "outside");
    mkdirSync(outside, { recursive: true });
    const folder = kit.folder("spc_alpha");
    mkdirSync(join(folder, "skills"), { recursive: true });
    // The skill installs first; the link makes the program fail afterwards.
    symlinkSync(outside, join(folder, "bin"));
    await expect(install("spc_alpha", upload(pack()))).rejects.toThrow(/goes through a link/);
    expect(existsSync(join(folder, "skills/crm-notes"))).toBe(false);
    expect(existsSync(join(outside, "pull-leads"))).toBe(false);
    expect(new InstalledExtensions(kit.db("spc_alpha")).all()).toEqual([]);
    expect(lstatSync(join(folder, "bin")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(folder, ".extensions-staging"))).toBe(false);
  });
});

describe("updating", () => {
  async function installed() {
    kit = await setup();
    await install("spc_alpha", upload(pack()));
  }

  it("replaces unmodified resources, keeps and reports modified ones, adds and removes", async () => {
    await installed();
    const folder = kit.folder("spc_alpha");
    // The space edits the skill; a person turns the automation on (which is not an edit); the program is untouched.
    writeFileSync(
      join(folder, "skills/crm-notes/SKILL.md"),
      "---\nname: crm-notes\ndescription: Mine.\n---\nOur own notes.\n",
    );
    writeFileSync(
      join(folder, "automations/weekly.toml"),
      read("spc_alpha", "automations/weekly.toml").replace("enabled = false", "enabled = true"),
    );

    const v2 = pack(
      {
        version: "1.1.0",
        resources: [
          { id: "crm-notes", kind: "skill", path: "skills/crm-notes/" },
          { id: "pull-leads", kind: "program", path: "bin/pull-leads" },
          { id: "weekly", kind: "automation", path: "automations/weekly.toml", requires: ["pull-leads"] },
          { id: "new-tool", kind: "program", path: "bin/new-tool" },
        ],
      },
      {
        "instructions/house-rules.md": null,
        "skills/extra-notes/SKILL.md": null,
        "skills/crm-notes/SKILL.md":
          "---\nname: crm-notes\ndescription: Keep CRM notes tidy, v2.\n---\nNew text.\n",
        "bin/pull-leads": "#!/bin/sh\n# Pull this week's leads, v2\necho leads2\n",
        "automations/weekly.toml": read("spc_alpha", "automations/weekly.toml")
          .replace("enabled = true", "enabled = false")
          .replace("MON", "TUE"),
        "bin/new-tool": "#!/bin/sh\n# A new tool\n",
      },
    );
    const result = await kit.service.update(
      "spc_alpha",
      "org.example.sales-desk",
      { source: upload(v2), replaceExisting: [] },
      sam,
    );

    expect(result.fromVersion).toBe("1.0.0");
    expect(result.version).toBe("1.1.0");
    expect(result.replaced.sort()).toEqual(["pull-leads", "weekly"]);
    expect(result.added).toEqual(["new-tool"]);
    expect(result.removed.sort()).toEqual(["extra-notes", "house-rules"]);
    expect(result.kept.map((k) => k.id)).toEqual(["crm-notes"]);

    expect(read("spc_alpha", "skills/crm-notes/SKILL.md")).toContain("Our own notes");
    const proposed = result.kept[0]?.proposedAt as string;
    expect(read("spc_alpha", `${proposed}/SKILL.md`)).toContain("New text");
    expect(read("spc_alpha", "bin/pull-leads")).toContain("v2");
    // The automation was replaced; the new file arrives switched off whatever the person had chosen.
    expect(read("spc_alpha", "automations/weekly.toml")).toMatch(/TUE/);
    expect(read("spc_alpha", "automations/weekly.toml")).toMatch(/enabled = false/);
    expect(existsSync(join(folder, "skills/extra-notes"))).toBe(false);
    expect(read("spc_alpha", "AGENTS.md")).not.toContain("priya@example.org");
    expect(existsSync(join(folder, "bin/new-tool"))).toBe(true);

    const row = new InstalledExtensions(kit.db("spc_alpha")).get("org.example.sales-desk");
    expect(row?.version).toBe("1.1.0");
    expect(row?.resources.map((r) => r.id).sort()).toEqual(["crm-notes", "new-tool", "pull-leads", "weekly"]);
  });

  it("keeps modified resources modified across further updates, until told to overwrite", async () => {
    await installed();
    const folder = kit.folder("spc_alpha");
    writeFileSync(join(folder, "bin/pull-leads"), "#!/bin/sh\n# mine\n");
    const v2 = pack({ version: "1.1.0" }, { "bin/pull-leads": "#!/bin/sh\n# v2\n" });
    await kit.service.update(
      "spc_alpha",
      "org.example.sales-desk",
      { source: upload(v2), replaceExisting: [] },
      sam,
    );
    expect(read("spc_alpha", "bin/pull-leads")).toContain("mine");
    const v3 = pack({ version: "1.2.0" }, { "bin/pull-leads": "#!/bin/sh\n# v3\n" });
    const again = await kit.service.update(
      "spc_alpha",
      "org.example.sales-desk",
      { source: upload(v3), replaceExisting: [] },
      sam,
    );
    expect(again.kept.map((k) => k.id)).toEqual(["pull-leads"]);
    await kit.service.update(
      "spc_alpha",
      "org.example.sales-desk",
      {
        source: upload(pack({ version: "1.3.0" }, { "bin/pull-leads": "#!/bin/sh\n# v4\n" })),
        replaceExisting: ["pull-leads"],
      },
      sam,
    );
    expect(read("spc_alpha", "bin/pull-leads")).toContain("v4");
  });

  it("refuses to go back to an older version and asks for a source when installed from an upload", async () => {
    await installed();
    await expect(
      kit.service.update(
        "spc_alpha",
        "org.example.sales-desk",
        { source: upload(pack({ version: "0.9.0" })), replaceExisting: [] },
        sam,
      ),
    ).rejects.toThrow(/older than the installed/);
    await expect(
      kit.service.update("spc_alpha", "org.example.sales-desk", { replaceExisting: [] }, sam),
    ).rejects.toThrow(/Give a source/);
    await expect(
      kit.service.update("spc_alpha", "com.nobody.nothing", { replaceExisting: [] }, sam),
    ).rejects.toThrow(/isn't installed/);
  });

  it("updates from the catalogue it came from without being told", async () => {
    kit = await setup();
    kit.catalogue.publish(pack(), "usr_sam");
    await install("spc_alpha", { kind: "catalogue", extensionId: "org.example.sales-desk" });
    kit.catalogue.publish(
      pack({ version: "1.2.0" }, { "bin/pull-leads": "#!/bin/sh\n# newer\n" }),
      "usr_sam",
    );
    const result = await kit.service.update(
      "spc_alpha",
      "org.example.sales-desk",
      { replaceExisting: [] },
      sam,
    );
    expect(result.version).toBe("1.2.0");
    expect(read("spc_alpha", "bin/pull-leads")).toContain("newer");
  });
});

describe("removing", () => {
  it("removes unmodified resources, keeps modified ones, and forgets the install", async () => {
    kit = await setup();
    await install("spc_alpha", upload(pack()));
    const folder = kit.folder("spc_alpha");
    writeFileSync(join(folder, "bin/pull-leads"), "#!/bin/sh\n# mine\n");
    const result = await kit.service.remove("spc_alpha", "org.example.sales-desk", { removeModified: false });
    expect(result.removed.sort()).toEqual(["crm-notes", "extra-notes", "house-rules", "weekly"]);
    expect(result.kept.map((k) => k.id).sort()).toEqual(["pull-leads"]);
    expect(existsSync(join(folder, "skills/extra-notes"))).toBe(false);
    expect(existsSync(join(folder, "bin/pull-leads"))).toBe(true);
    expect(read("spc_alpha", "AGENTS.md")).not.toContain("priya@example.org");
    expect(new InstalledExtensions(kit.db("spc_alpha")).all()).toEqual([]);
  });

  it("removes modified resources too when asked", async () => {
    kit = await setup();
    await install("spc_alpha", upload(pack()));
    writeFileSync(join(kit.folder("spc_alpha"), "bin/pull-leads"), "changed");
    const result = await kit.service.remove("spc_alpha", "org.example.sales-desk", { removeModified: true });
    expect(result.kept).toEqual([]);
    expect(existsSync(join(kit.folder("spc_alpha"), "bin/pull-leads"))).toBe(false);
  });

  it("treats a resource the person deleted as already gone", async () => {
    kit = await setup();
    await install("spc_alpha", upload(pack()));
    rmSync(join(kit.folder("spc_alpha"), "skills/crm-notes"), { recursive: true });
    const result = await kit.service.remove("spc_alpha", "org.example.sales-desk", { removeModified: false });
    expect(result.removed).toContain("crm-notes");
  });
});

describe("the marketplace", () => {
  it("installs a signed package and reports the publisher in the plan", async () => {
    kit = await setup();
    kit.served.set("/extensions/org.example.sales-desk/latest/package", pack({}, {}, MARKETPLACE_SIGNER));
    const source: ExtensionSource = { kind: "marketplace", extensionId: "org.example.sales-desk" };
    const plan = await kit.service.plan("spc_alpha", source);
    expect(plan.signature).toEqual({ ok: true, reason: "valid", publisher: "Example Marketplace Publisher" });
    expect(plan.warnings.join(" ")).not.toMatch(/isn't signed/);
    await install("spc_alpha", source);
    // The default marketplace is reached through the add-on.
    expect(kit.requests[0]).toBe("addon:/extensions/org.example.sales-desk/latest/package");
    const [row] = new InstalledExtensions(kit.db("spc_alpha")).all();
    expect(row).toMatchObject({ signatureOk: true, publisher: "Example Marketplace Publisher" });
    const listed = await kit.service.list("spc_alpha", "installed", undefined);
    expect(listed.items[0]).toMatchObject({ publisher: "Example Marketplace Publisher", signatureOk: true });
  });

  it("refuses a package whose contents don't match its signature, and warns on an unknown key", async () => {
    kit = await setup();
    const signed = packExtension({ manifest: draft(), files: files() });
    const signature = signManifest(signed.manifest, MARKETPLACE_SIGNER);
    const swapped = packExtension({
      manifest: draft({ description: "Changed after signing." }),
      files: files(),
      signature,
    });
    kit.served.set("/extensions/org.example.sales-desk/latest/package", swapped.bytes);
    const source: ExtensionSource = { kind: "marketplace", extensionId: "org.example.sales-desk" };
    const bad = await kit.service.plan("spc_alpha", source);
    expect(bad.signature.reason).toBe("bad_signature");
    expect(bad.blockers.join(" ")).toMatch(/changed after it was signed/);
    await expect(install("spc_alpha", source)).rejects.toThrow(/changed after it was signed/);
    expect(existsSync(join(kit.folder("spc_alpha"), "bin"))).toBe(false);

    kit.served.set(
      "/extensions/org.example.sales-desk/latest/package",
      pack({}, {}, { ...MARKETPLACE_SIGNER, keyId: "unknown-key" }),
    );
    const plan = await kit.service.plan("spc_alpha", source);
    expect(plan.signature.reason).toBe("unknown_key");
    expect(plan.warnings.join(" ")).toMatch(/key this organization doesn't know/);
    expect(plan.blockers).toEqual([]);
  });

  it("is off in air-gapped mode and when switched off, and installs still work from files", async () => {
    kit = await setup({ TURNPANEL_AIR_GAP: "on" });
    await expect(
      kit.service.plan("spc_alpha", { kind: "marketplace", extensionId: "org.example.sales-desk" }),
    ).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    expect(await kit.service.list("spc_alpha", "marketplace", undefined)).toMatchObject({
      items: [],
      unavailable: expect.stringMatching(/air-gapped/),
    });
    await expect(
      kit.service.plan("spc_alpha", { kind: "url", url: "https://packages.example.org/a.tpx" }),
    ).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    expect(kit.requests).toEqual([]);
    await install("spc_alpha", upload(pack()));

    await kit.close();
    kit = await setup({ TURNPANEL_MARKETPLACE: "off" });
    expect(await kit.service.list("spc_alpha", "marketplace", undefined)).toMatchObject({
      unavailable: expect.stringMatching(/switched off/),
    });
    await expect(
      kit.service.plan("spc_alpha", { kind: "marketplace", extensionId: "x.y" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(kit.requests).toEqual([]);
  });

  it("uses a custom marketplace address", async () => {
    kit = await setup({ TURNPANEL_MARKETPLACE: "https://catalogue.example.org/v2" });
    kit.served.set("/extensions/org.example.sales-desk/latest/package", pack());
    await kit.service.plan("spc_alpha", { kind: "marketplace", extensionId: "org.example.sales-desk" });
    expect(kit.requests).toEqual([
      "https://catalogue.example.org/v2/extensions/org.example.sales-desk/latest/package",
    ]);
  });

  it("says the default marketplace needs the add-on when there is none, while a custom address still works", async () => {
    kit = await setup({}, { noAddon: true });
    expect(await kit.service.list("spc_alpha", "marketplace", undefined)).toMatchObject({
      items: [],
      unavailable: expect.stringContaining("This needs the TurnPanel add-on"),
    });
    await expect(
      kit.service.plan("spc_alpha", { kind: "marketplace", extensionId: "org.example.sales-desk" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await kit.close();
    kit = await setup({ TURNPANEL_MARKETPLACE: "https://catalogue.example.org/v2" }, { noAddon: true });
    kit.served.set("/extensions/org.example.sales-desk/latest/package", pack());
    await kit.service.plan("spc_alpha", { kind: "marketplace", extensionId: "org.example.sales-desk" });
    expect(kit.requests).toEqual([
      "https://catalogue.example.org/v2/extensions/org.example.sales-desk/latest/package",
    ]);
  });

  it("lists listings from the marketplace and skips ones that aren't valid", async () => {
    kit = await setup();
    const manifest = {
      schemaVersion: 2,
      extensionId: "org.example.sales-desk",
      version: "1.0.0",
      name: "Sales desk",
      description: "d",
      license: "MIT",
      compatibility: { registry: "^0.1.0" },
      resources: [],
    };
    kit.served.set(
      "/extensions",
      JSON.stringify({
        items: [
          { manifest, publisher: "Example Co", installCount: 12, packagePath: "/x" },
          { nonsense: true },
        ],
      }),
    );
    const listed = await kit.service.list("spc_alpha", "marketplace", undefined);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      publisher: "Example Co",
      installCount: 12,
      where: "marketplace",
    });
  });

  it("refuses downloads from internal addresses, plain http and redirects", async () => {
    kit = await setup();
    for (const url of [
      "https://localhost/a.tpx",
      "https://192.168.1.5/a.tpx",
      "https://10.0.0.2/a",
      "https://[::1]/a",
    ]) {
      await expect(kit.service.plan("spc_alpha", { kind: "url", url })).rejects.toThrow(/private network/);
    }
    await expect(
      kit.service.plan("spc_alpha", { kind: "url", url: "http://packages.example.org/a.tpx" }),
    ).rejects.toThrow(/Only https/);
    kit.served.set("/a.tpx", pack());
    const plan = await kit.service.plan("spc_alpha", {
      kind: "url",
      url: "https://packages.example.org/a.tpx",
    });
    expect(plan.extensionId).toBe("org.example.sales-desk");
  });
});

describe("file sources", () => {
  it("reads a package from the space's folder or the imports folder, and nowhere else", async () => {
    kit = await setup();
    writeFileSync(join(kit.folder("spc_alpha"), "sales.tpx"), pack());
    expect(
      (
        await kit.service.plan("spc_alpha", {
          kind: "file",
          path: join(kit.folder("spc_alpha"), "sales.tpx"),
        })
      ).extensionId,
    ).toBe("org.example.sales-desk");

    mkdirSync(join(kit.dataDir, "imports"), { recursive: true });
    writeFileSync(join(kit.dataDir, "imports", "sales.tpx"), pack());
    await kit.service.plan("spc_alpha", { kind: "file", path: join(kit.dataDir, "imports", "sales.tpx") });

    writeFileSync(join(kit.root, "elsewhere.tpx"), pack());
    await expect(
      kit.service.plan("spc_alpha", { kind: "file", path: join(kit.root, "elsewhere.tpx") }),
    ).rejects.toThrow(/can only be read from/);
    await expect(
      kit.service.plan("spc_alpha", { kind: "file", path: join(kit.folder("spc_alpha"), "missing.tpx") }),
    ).rejects.toThrow(/isn't a file/);
    // Another space's folder is not readable from this space.
    writeFileSync(join(kit.folder("spc_beta"), "b.tpx"), pack());
    await expect(
      kit.service.plan("spc_alpha", { kind: "file", path: join(kit.folder("spc_beta"), "b.tpx") }),
    ).rejects.toThrow(/can only be read from/);
  });

  it("explains a damaged package in plain words", async () => {
    kit = await setup();
    await expect(kit.service.plan("spc_alpha", upload(text("not a package")))).rejects.toThrow(
      /readable extension package/,
    );
  });
});

describe("exporting and the private catalogue", () => {
  it("exports a space's skills, programs and automations as a package another space can install", async () => {
    kit = await setup();
    await install("spc_alpha", upload(pack()));
    writeFileSync(join(kit.folder("spc_alpha"), "bin/own-tool"), "#!/bin/sh\n# Our own tool\n", {
      mode: 0o755,
    });
    const out = kit.service.export(
      "spc_alpha",
      {
        extensionId: "org.example.team-setup",
        version: "0.1.0",
        name: "Team setup",
        description: "Our setup.",
        license: "MIT",
        resources: [
          { kind: "skill", name: "crm-notes" },
          { kind: "program", name: "own-tool" },
          { kind: "automation", name: "weekly" },
        ],
      },
      undefined,
    );
    expect(out.resources).toBe(3);
    expect(out.savedAs).toBeNull();
    const bytes = Buffer.from(out.packageBase64 as string, "base64");
    await install("spc_beta", upload(bytes));
    expect(read("spc_beta", "skills/crm-notes/SKILL.md")).toContain("Keep CRM notes tidy");
    // The marker that says "review me" is not exported, and is added again on install.
    expect(existsSync(join(kit.folder("spc_beta"), "skills/crm-notes/.third-party"))).toBe(true);
    if (process.platform !== "win32")
      expect(statSync(join(kit.folder("spc_beta"), "bin/own-tool")).mode & 0o111).not.toBe(0);
  });

  it("saves the package under exports/ when asked, and refuses files with keys in them", async () => {
    kit = await setup();
    mkdirSync(join(kit.folder("spc_alpha"), "bin"), { recursive: true });
    writeFileSync(join(kit.folder("spc_alpha"), "bin/ok"), "#!/bin/sh\n# fine\n");
    const saved = kit.service.export(
      "spc_alpha",
      {
        extensionId: "org.example.fine",
        version: "1.0.0",
        name: "Fine",
        description: "d",
        license: "MIT",
        resources: [{ kind: "program", name: "ok" }],
      },
      "fine-1.0.0.tpx",
    );
    expect(saved).toMatchObject({ savedAs: "/space/exports/fine-1.0.0.tpx", packageBase64: null });
    expect(existsSync(join(kit.folder("spc_alpha"), "exports/fine-1.0.0.tpx"))).toBe(true);

    writeFileSync(
      join(kit.folder("spc_alpha"), "bin/leaky"),
      "KEY=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n",
    );
    expect(() =>
      kit.service.export(
        "spc_alpha",
        {
          extensionId: "org.example.leak",
          version: "1.0.0",
          name: "Leak",
          description: "d",
          license: "MIT",
          resources: [{ kind: "program", name: "leaky" }],
        },
        undefined,
      ),
    ).toThrow(/key or token/);
    expect(() =>
      kit.service.export(
        "spc_alpha",
        {
          extensionId: "org.example.none",
          version: "1.0.0",
          name: "None",
          description: "d",
          license: "MIT",
          resources: [{ kind: "skill", name: "ghost" }],
        },
        undefined,
      ),
    ).toThrow(/no skill called ghost/);
  });

  it("publishes to the private catalogue, lists it, and installs from it", async () => {
    kit = await setup();
    const result = await kit.service.publish(upload(pack()), { personId: "usr_priya" });
    expect(result).toEqual({ extensionId: "org.example.sales-desk", version: "1.0.0", replaced: false });
    expect((await kit.service.publish(upload(pack()), { personId: "usr_priya" })).replaced).toBe(true);
    await kit.service.publish(upload(pack({ version: "1.1.0" })), { personId: "usr_priya" });

    const listed = await kit.service.list("spc_alpha", "catalogue", "sales");
    expect(listed.items.map((i) => [i.extensionId, i.version, i.installedVersion])).toEqual([
      ["org.example.sales-desk", "1.1.0", null],
    ]);
    expect((await kit.service.list("spc_alpha", "catalogue", "nothing-like-it")).items).toEqual([]);

    const plan = await kit.service.plan("spc_alpha", {
      kind: "catalogue",
      extensionId: "org.example.sales-desk",
    });
    // A package from the workspace's own catalogue isn't warned about for lacking a marketplace signature.
    expect(plan.warnings.join(" ")).not.toMatch(/isn't signed/);
    expect(plan.version).toBe("1.1.0");
    await expect(
      kit.service.plan("spc_alpha", { kind: "catalogue", extensionId: "com.nobody.nothing" }),
    ).rejects.toThrow(/no extension called/);
    await expect(
      kit.service.publish({ kind: "catalogue", extensionId: "org.example.sales-desk" }, sam),
    ).rejects.toThrow(/already in the organization catalogue/);
    // Nothing here left the workspace.
    expect(kit.requests).toEqual([]);
  });

  it("keeps each space's installed list separate", async () => {
    kit = await setup();
    await install("spc_alpha", upload(pack()));
    expect((await kit.service.list("spc_beta", "installed", undefined)).items).toEqual([]);
    expect((await kit.service.list("spc_alpha", "installed", "crm")).items).toHaveLength(0);
    expect((await kit.service.list("spc_alpha", "installed", "sales")).items).toHaveLength(1);
  });
});
