import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { newId } from "@turnpanel/api";

export interface NodeIdentity {
  id: string;
  name: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** The public key as base64 DER (SPKI), as stored in the nodes table. */
  publicKeyText: string;
}

/**
 * This node's own identity, kept in `<data>/node/` and never replicated:
 * `node.key` (Ed25519, 0600) and `node.json` (id and name).
 */
export function loadOrCreateNodeIdentity(dataDir: string, name = defaultNodeName()): NodeIdentity {
  const dir = join(dataDir, "node");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, "node.key");
  const infoPath = join(dir, "node.json");

  let privateKey: KeyObject;
  if (existsSync(keyPath)) {
    privateKey = createPrivateKey(readFileSync(keyPath));
    if (privateKey.asymmetricKeyType !== "ed25519") {
      throw new Error(`${keyPath} isn't an Ed25519 key. Move it aside to let TurnPanel create a new one.`);
    }
  } else {
    privateKey = generateKeyPairSync("ed25519").privateKey;
    writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    // writeFileSync's mode is ignored when the file exists; be explicit.
    chmodSync(keyPath, 0o600);
  }

  let info: { id: string; name: string };
  if (existsSync(infoPath)) {
    info = JSON.parse(readFileSync(infoPath, "utf8")) as { id: string; name: string };
  } else {
    info = { id: newId("node"), name };
    writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  }

  const publicKey = createPublicKey(privateKey);
  return {
    ...info,
    privateKey,
    publicKey,
    publicKeyText: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

function defaultNodeName(): string {
  return (
    hostname()
      .replace(/\.local$/, "")
      .toLowerCase() || "node"
  );
}
