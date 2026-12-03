import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig, type ServerConfig } from "@turnpanel/config";
import {
  type ExtensionManifestDraft,
  type PackageFile,
  packExtension,
  signManifest,
} from "@turnpanel/extension-contract";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "../addon/testing/fake-addon.js";
import { Database } from "../storage/database.js";
import { ExtensionCatalogue } from "./catalogue.js";
import { MarketplaceClient } from "./marketplace.js";
import { ExtensionService } from "./service.js";

/** Test doubles for extensions: temp folders, in-memory databases and a fake marketplace. Data is fictional. */

export const text = (s: string): Uint8Array => new TextEncoder().encode(s);

export const REGISTRY_VERSION = "0.1.0";

export function draft(over: Partial<ExtensionManifestDraft> = {}): ExtensionManifestDraft {
  return {
    schemaVersion: 2,
    extensionId: "org.example.sales-desk",
    version: "1.0.0",
    name: "Sales desk",
    description: "A working setup for a small sales team.",
    license: "MIT",
    compatibility: { registry: "^0.1.0" },
    resources: [
      { id: "crm-notes", kind: "skill", path: "skills/crm-notes/" },
      { id: "pull-leads", kind: "program", path: "bin/pull-leads" },
      { id: "weekly", kind: "automation", path: "automations/weekly.toml", requires: ["pull-leads"] },
      { id: "house-rules", kind: "instructions", path: "instructions/house-rules.md" },
      { id: "extra-notes", kind: "skill", path: "skills/extra-notes/", optional: true },
    ],
    ...over,
  };
}

const AUTOMATION = `version = 1
name = "Weekly leads"
enabled = true

[trigger]
schedule = "0 8 * * MON"
timezone = "Europe/Dublin"

[action]
type = "program"
program = "pull-leads"
`;

export function files(over: Record<string, string | null> = {}): PackageFile[] {
  const base: Record<string, string | null> = {
    "skills/crm-notes/SKILL.md":
      "---\nname: crm-notes\ndescription: Keep CRM notes tidy.\n---\nUse the template for Sam Rivera's accounts.\n",
    "skills/crm-notes/template.md": "# Notes\n",
    "bin/pull-leads": "#!/bin/sh\n# Pull this week's leads\necho leads\n",
    "automations/weekly.toml": AUTOMATION,
    "instructions/house-rules.md": "Always cc priya@example.org on proposals.\n",
    "skills/extra-notes/SKILL.md": "---\nname: extra-notes\ndescription: More notes.\n---\nExtra.\n",
    ...over,
  };
  return Object.entries(base)
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([path, content]) => ({
      path,
      data: text(content),
      ...(path.startsWith("bin/") ? { executable: true } : {}),
    }));
}

export function pack(
  manifest: Partial<ExtensionManifestDraft> = {},
  fileOver: Record<string, string | null> = {},
  signer?: {
    privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
    keyId: string;
    publisher: string;
  },
): Uint8Array {
  const first = packExtension({ manifest: draft(manifest), files: files(fileOver) });
  if (!signer) return first.bytes;
  return packExtension({
    manifest: draft(manifest),
    files: files(fileOver),
    signature: signManifest(first.manifest, signer),
  }).bytes;
}

export const marketplaceKeys = generateKeyPairSync("ed25519");
export const MARKETPLACE_SIGNER = {
  privateKey: marketplaceKeys.privateKey,
  keyId: "mk1",
  publisher: "Example Marketplace Publisher",
};
const TRUSTED = [
  { keyId: "mk1", publicKey: marketplaceKeys.publicKey.export({ type: "spki", format: "pem" }).toString() },
];

export interface Kit {
  root: string;
  dataDir: string;
  service: ExtensionService;
  catalogue: ExtensionCatalogue;
  cluster: Database;
  config: ServerConfig;
  folder(spaceId: string): string;
  db(spaceId: string): Database;
  /** Requests the fake marketplace saw. */
  requests: string[];
  /** What the fake marketplace serves, by path under its base. */
  served: Map<string, Uint8Array | string>;
  /** The fake add-on the default marketplace is reached through, unless the kit plays a build without one. */
  addon: FakeAddon | undefined;
  close(): Promise<void>;
}

export async function setup(env: Record<string, string> = {}, o: { noAddon?: boolean } = {}): Promise<Kit> {
  const root = mkdtempSync(join(tmpdir(), "tp-ext-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const config = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: dataDir, ...env },
    platform: "linux",
    home: root,
  });
  const cluster = Database.openMemory("cluster");
  const spaces = new Map<string, { folder: string; db: Database }>();
  const requests: string[] = [];
  const served = new Map<string, Uint8Array | string>();
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    const path = new URL(url).pathname + new URL(url).search;
    const body = [...served.entries()].find(([key]) => path.endsWith(key))?.[1];
    if (body === undefined) return new Response("no", { status: 404 });
    return new Response(typeof body === "string" ? body : Buffer.from(body));
  };
  // The default marketplace is the add-on's (addon.md §8); it serves the same paths.
  const addon: FakeAddon | undefined = o.noAddon
    ? undefined
    : await startFakeAddon({
        state: {
          marketplace: (path) => {
            requests.push(`addon:/${path}`);
            const [pathname, search] = path.split("?");
            const key = `/${pathname}${search ? `?${search}` : ""}`;
            const body = [...served.entries()].find(([k]) => key.endsWith(k))?.[1];
            if (body === undefined) return undefined;
            return { body: typeof body === "string" ? body : Buffer.from(body) };
          },
        },
      });
  const space = (spaceId: string) => {
    let s = spaces.get(spaceId);
    if (!s) {
      const folder = join(dataDir, "spaces", spaceId, "folder");
      mkdirSync(folder, { recursive: true });
      s = { folder, db: Database.openMemory("space") };
      spaces.set(spaceId, s);
    }
    return s;
  };
  const catalogue = new ExtensionCatalogue(cluster);
  const service = new ExtensionService({
    config,
    dataDir,
    catalogue,
    marketplace: new MarketplaceClient(config, fakeAddonClient(addon), fakeFetch),
    registryVersion: REGISTRY_VERSION,
    trustedKeys: TRUSTED,
    fetch: fakeFetch,
    space,
  });
  return {
    root,
    dataDir,
    service,
    catalogue,
    cluster,
    config,
    folder: (id) => space(id).folder,
    db: (id) => space(id).db,
    requests,
    served,
    addon,
    async close() {
      await addon?.close();
      cluster.close();
      for (const s of spaces.values()) s.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
