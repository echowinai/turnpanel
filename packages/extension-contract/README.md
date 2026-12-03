# @turnpanel/extension-contract

The format of a TurnPanel extension: a package of skills, `bin` programs, apps, automations, integration templates, harness recipes and instructions that a space admin can install into a space. The contract is described in `docs/specs/extensions.md`.

This package defines the format and nothing else. It never runs anything in a package and never touches a space; installing lives in the server (`apps/server/src/extensions`).

## What is in it

- **Schemas** (`zod`): `extensionManifest`, `extensionResource`, `onboardingStep`, `extensionSignature`, `marketplaceListing`, and the limits (512 files, 512 KB per file, 8 MB per package).
- **Packing**: `packExtension({ manifest, files, signature? })` fills each resource's hash and returns the bytes of a gzipped tar. `unpackExtension(bytes)` reads untrusted bytes, enforces the limits, refuses links and unsafe paths, and checks every resource's hash.
- **Hashes**: `resourceHash` and `hashResourceFiles`. A resource's hash covers its files' paths relative to the resource and their SHA-256, so the server can compare a resource installed in a space with the one in the package and tell whether anyone changed it.
- **Signatures**: Ed25519 over the publisher's name and the manifest's digest. `signManifest` and `verifyManifestSignature(manifest, signature, trustedKeys)`.
- **Ranges**: `satisfiesRange(version, range)` for `compatibility.registry`.
- **Privacy check**: `inspectForPrivacy(files)` flags credentials and machine-specific paths before an export is shared.

## The package

```
manifest.json
signature.json          optional
files/
  skills/<name>/...     skill
  bin/<file>            program
  apps/<id>/...         app
  automations/<n>.toml  automation
  integration-templates/<n>.json
  harness-recipes/<n>.json
  instructions/<n>.md   text added to the space's AGENTS.md
```

The folders under `files/` mirror the space folder, so installing is copying and exporting is the reverse. Every file must belong to a resource, so nothing rides along unlisted.

## Example

```ts
import { packExtension, unpackExtension } from "@turnpanel/extension-contract";

const { bytes } = packExtension({
  manifest: {
    schemaVersion: 2,
    extensionId: "org.example.sales-desk",
    version: "1.0.0",
    name: "Sales desk",
    description: "A working setup for a small sales team.",
    license: "MIT",
    compatibility: { registry: "^0.1.0" },
    resources: [{ id: "crm-notes", kind: "skill", path: "skills/crm-notes/" }],
  },
  files: [{ path: "skills/crm-notes/SKILL.md", data: new TextEncoder().encode("...") }],
});
const pkg = unpackExtension(bytes);
```
