import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { AddonClient, checkHello } from "../addon/client.js";
import { MarketplaceClient } from "./marketplace.js";
import { type Kit, setup } from "./test-kit.js";

/**
 * The marketplace end to end, by hand: a real add-on (turnpanel-private addon, `serve --listen`) whose service
 * base is TurnPanel's service, or a local dev server of it holding the fixtures/marketplace-v2 packages. Write
 * `<tmpdir>/turnpanel-marketplace-e2e.json` as `{ "listen": "127.0.0.1:<port>", "token": "<control token>" }`
 * to run it; skipped otherwise. Lists, plans and installs com.example.tide-notes into a space through exactly
 * the client a node uses (addon.md section 8). Everything is fictional.
 */

const E2E_FILE = join(tmpdir(), "turnpanel-marketplace-e2e.json");
const live = existsSync(E2E_FILE)
  ? (JSON.parse(readFileSync(E2E_FILE, "utf8")) as { listen: string; token: string })
  : undefined;
if (!live) console.warn(`Skipping the live marketplace test: no ${E2E_FILE}.`);

let kit: Kit;
afterEach(() => kit?.close());

describe.skipIf(!live)("the marketplace through a running add-on", () => {
  it("lists, plans and installs a package the service serves", async () => {
    const { listen, token } = live as { listen: string; token: string };
    const [host, port] = listen.split(":");
    const endpoint = { host, port: Number(port), token };
    let hello = checkHello({ protocol: 1, features: [] });
    const addon = new AddonClient({
      target: () => ({ endpoint, hello, begin: () => () => undefined }),
      presence: () => "present",
      missing: () => new ApiError("unavailable", "No add-on at the address in the e2e file."),
    });
    hello = checkHello(await addon.hello());
    expect(hello.features).toContain("marketplace");

    kit = await setup();
    const marketplace = new MarketplaceClient(kit.config, addon);
    (kit.service as unknown as { deps: { marketplace: MarketplaceClient } }).deps.marketplace = marketplace;

    const listed = await kit.service.list("spc_alpha", "marketplace", undefined);
    expect(listed.items.map((i) => (i as { extensionId: string }).extensionId)).toContain(
      "com.example.tide-notes",
    );
    const source = { kind: "marketplace" as const, extensionId: "com.example.tide-notes" };
    const plan = await kit.service.plan("spc_alpha", source);
    expect(plan.blockers).toEqual([]);
    await kit.service.install("spc_alpha", source, { replaceExisting: [] }, { personId: "usr_sam" });
    expect(readFileSync(join(kit.folder("spc_alpha"), "bin/tides"), "utf8")).toContain("High tide 06:12");
    await expect(
      kit.service.plan("spc_alpha", { kind: "marketplace", extensionId: "com.example.harbour" }),
    ).rejects.toThrow(/no such extension/);
  });
});
