import { readFileSync } from "node:fs";
import { marketplacePage, unpackExtension } from "@turnpanel/extension-contract";
import { afterEach, describe, expect, it } from "vitest";
import { type Kit, setup } from "./test-kit.js";

/**
 * TurnPanel's marketplace as its service serves it (extensions.md section 3, addon.md section 8), from a
 * recording: fixtures/marketplace-v2/listing.json is what the service's `extensions` path answered for the two
 * packages beside it, which this repository's packExtension wrote. The service's own tests (turnpanel-private)
 * check it still answers exactly this, so a change on either side breaks a test. Until 2026-11-12 the service
 * had no such route and every marketplace read through the add-on was a 404. Everything here is fictional.
 */

const fixture = (name: string) => readFileSync(new URL(`./fixtures/marketplace-v2/${name}`, import.meta.url));
const listing = fixture("listing.json").toString("utf8");

let kit: Kit;
afterEach(() => kit?.close());

describe("TurnPanel's marketplace service, as recorded", () => {
  it("is a listing page core reads in full, not item by item", () => {
    const page = marketplacePage.safeParse(JSON.parse(listing));
    expect(page.success).toBe(true);
  });

  it("lists through the add-on, and each listing's packagePath is the path core downloads from", async () => {
    kit = await setup();
    kit.served.set("/extensions", listing);
    const listed = await kit.service.list("spc_alpha", "marketplace", undefined);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      publisher: "Example Tides",
      installCount: 0,
      where: "marketplace",
    });
    expect(kit.requests[0]).toBe("addon:/extensions");
    const [item] = JSON.parse(listing).items;
    const { extensionId, version } = item.manifest;
    expect(item.packagePath).toBe(
      `extensions/${encodeURIComponent(extensionId)}/${encodeURIComponent(version)}/package`,
    );
  });

  it("plans and installs the package it serves, unsigned with a warning", async () => {
    kit = await setup();
    const bytes = fixture("tide-notes-1.2.0.tar.gz");
    expect(unpackExtension(bytes).manifest.version).toBe("1.2.0");
    kit.served.set("/extensions/com.example.tide-notes/latest/package", bytes);
    const source = { kind: "marketplace" as const, extensionId: "com.example.tide-notes" };
    const plan = await kit.service.plan("spc_alpha", source);
    expect(kit.requests[0]).toBe("addon:/extensions/com.example.tide-notes/latest/package");
    expect(plan.blockers).toEqual([]);
    expect(plan.signature.ok).toBe(false);
    expect(plan.warnings.join(" ")).toMatch(/isn't signed/);
    await kit.service.install("spc_alpha", source, { replaceExisting: [] }, { personId: "usr_sam" });
    expect(readFileSync(`${kit.folder("spc_alpha")}/bin/tides`, "utf8")).toContain("High tide 06:12");
  });
});
