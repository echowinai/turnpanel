# Extensions and the marketplace

An **extension** is a package of things a space can use: skills, `bin` programs, apps, automations, integration templates and harness recipes, with optional setup steps. It is how teams share a working setup, and how the marketplace distributes them. The contract is v1's `@turnpanel/extension-contract`, revised for v2.

## 1. The package

```ts
interface ExtensionManifest {
  schemaVersion: 2;
  extensionId: string;            // reverse-DNS style, "com.acme.sales-desk"
  version: string;                // semver
  name: string; description: string; license: string;   // SPDX
  compatibility: { registry: string };                   // semver range of the registry version
  resources: ExtensionResource[];
  onboarding?: { steps: OnboardingStep[] };
  requirements?: { capabilities?: string[]; integrations?: string[]; models?: string[] };
}
interface ExtensionResource {
  id: string;
  kind: "skill" | "program" | "app" | "automation" | "integration_template" | "harness_recipe" | "instructions";
  path: string;                   // inside the package
  hash: string;                   // sha256
  optional?: boolean;
  requires?: string[];            // other resource ids
}
interface OnboardingStep {
  id: string; name: string;
  kind: "job";                    // a job the person runs after install, such as "connect your CRM"
  instructions: string;
  required: boolean;
  dependsOn?: string[];
}
```

Changes from v1: `script` becomes `program` (a `bin` file, 9.20 in the proposal); `space` targets go, because an extension always installs into one chosen space; `integration_template`, `harness_recipe` and `instructions` (text appended to the space's `AGENTS.md` under a marked heading) are new. Limits stay: 512 files, 512 KB per file, 8 MB per package.

## 2. Installing

- **Into one space,** by a space admin, from the marketplace, a file, a URL or a `turnpanel://extensions/install?…` link.
- **The install plan** shows, before anything changes: every resource and where it lands, apps' capabilities and dependencies, automations with their schedules and who they run as, integrations it needs, and a diff against the installed version on update. The person can leave out optional resources.
- Resources are written as files into the space folder (`skills/`, `bin/`, `apps/`, `automations/`, and an extension's block in `AGENTS.md`), where the module that owns each kind picks them up: the skill watcher records a revision, the automation watcher reads the definition, and the apps module reviews an app before it runs. Writing is all-or-nothing: if any resource fails, everything written is put back. The install is audited as one event with the resources it wrote. A link anywhere on a resource's path in the space folder stops the install, because the folder is shared with the VM.
- **Sources:** `marketplace` (an extension id), `catalogue` (the organization's private one), `file` (a package on this server, only from the space's folder or `<data>/imports/`), `url` (https only, never an address on this machine or a private network, off in air-gapped mode) and `upload`. Packages are read with the limits of §1, every file is checked against its resource's hash, and nothing in one runs.
- **Signatures:** a marketplace package carries an Ed25519 signature over the publisher's name and the manifest's digest, checked against the keys in `packages/config` (`MARKETPLACE_PUBLIC_KEYS`). A signature that doesn't match blocks the install. A package that is unsigned or signed with an unknown key installs with a warning, except from the organization catalogue, which is trusted because an admin published it.
- **Ownership:** `extensions_installed` records each resource's hash as it was on disk right after install; a different hash later means the space changed it (an automation's `enabled` line doesn't count, and a skill's third-party marker isn't hashed). Updating replaces only unmodified resources; a resource the space changed is kept, and the new version is saved beside it under `extensions/<id>/proposed/<version>/` (or offered as a skill revision where the skills module takes proposals, memory-and-skills.md §5). A resource a person deleted stays deleted. New required resources are added; new optional ones are not. Removing an extension deletes its unmodified resources and keeps the rest unless the admin says to remove those too, and the install record is dropped either way.
- **Where kinds land:** a package's folders mirror the space folder (`skills/<name>/`, `bin/<file>`, `apps/<id>/`, `automations/<name>.toml`). `instructions` go into `AGENTS.md` between marker comments for the extension and resource, under a heading naming the extension. `integration_template` and `harness_recipe` files go to `extensions/<id>/integration-templates/` and `extensions/<id>/harness-recipes/` for the integrations and harness modules to adopt. Skills are marked third-party until a person reviews them.
- **Onboarding steps** run as jobs in the space, in dependency order, each started by the person.

## 3. The marketplace

- An optional catalogue run by TurnPanel, reached only through the TurnPanel add-on (`GET /v1/marketplace/<path>`, addon.md §8), with an off switch (`marketplace=off`). Air-gapped mode turns it off. An organization can point it at its own catalogue URL instead (`marketplace=<url>`), which core calls directly through the config module and which works without the add-on. Without the add-on and without a custom URL, the Marketplace tab says "This needs the TurnPanel add-on, which comes with TurnPanel's official builds." (addon.md §9).
- **Listings** carry the manifest, a preview, the publisher, licence, and install count. Publishing needs a TurnPanel account and happens on the marketplace's website; packages are signed by the marketplace on publish, and the install plan shows the publisher and whether the signature checks.
- **Private catalogues:** an organization admin can publish extensions to the organization only (`extensions.publish`, Settings → Extensions → Organization catalogue), stored in the cluster directory (`extension_catalog`), for sharing setups between spaces. Nothing leaves the organization.
- **Making one:** `extensions.export` packs chosen skills, programs, apps and automations from a space into a package, with the hashes filled in, returned or saved under the space's `exports/` folder. It refuses files that hold keys or tokens and warns about paths on one computer.
- **The marketplace's API,** as the client expects it: `GET <marketplace>/extensions?q=` returns `{ items: listing[] }` and `GET <marketplace>/extensions/<id>/<version or latest>/package` returns the package. Through the add-on these are `GET /v1/marketplace/extensions?q=` and `GET /v1/marketplace/extensions/<id>/<version or latest>/package`; a custom catalogue URL serves the same two paths. TurnPanel's own service serves them from 2026-11-12 (before that its route was missing and every read was a 404); `extensions/marketplace-contract.test.ts` holds a recording of its answer, which the service's own tests also check, and `marketplace-live.e2e.test.ts` runs list, plan and install against a live add-on when `<tmpdir>/turnpanel-marketplace-e2e.json` names one.

## 4. Safety

- Nothing in a package runs at install time. Programs run only when a job or automation calls them; apps install through the app review (apps.md §4).
- Automations from an extension install **disabled** and are turned on by a person after reading them (automations.md).
- Skill text and instructions are agent instructions from a third party: the install plan shows them in full, and marketplace extensions are labelled with their publisher in the skill list.

## 5. Tools

`extensions.list { from: installed | catalogue | marketplace }`, `extensions.plan { source }`, `extensions.install { source, include, replaceExisting, expectedDigest }`, `extensions.update { extensionId, source? }`, `extensions.remove { extensionId, removeModified }`, `extensions.export`, `extensions.publish { source }`. Install, update and remove need `space_admin`, sessions only (people confirm the plan). Publish needs `workspace_admin`. `expectedDigest` is the plan's digest, so what was reviewed is what installs. A resource that already exists in the space and isn't from this extension is a conflict that blocks the install until the person leaves it out or names it in `replaceExisting`.

## 6. Audit

`extension.installed`, `extension.updated`, `extension.removed`, `extension.published`, each with the version, the space and the resources written.

## 7. From v1

Installed v1 extensions are recorded against the imported space they targeted; their scripts are converted to `bin` programs where the importer can (v1-migration.md). Marketplace listings using schema version 1 are converted on download.
