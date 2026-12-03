import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { betaVersion, preparePersonalBeta } from "./prepare-personal-beta.mjs";
import { PLATFORMS } from "./write-channel-manifest.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const nightly = "0.0.1-nightly.123";
const beta = "0.0.1-beta.123";
const base = "https://releases.example.org/v2/";

function fixture() {
  const platforms = {};
  const files = [`TurnPanel_${nightly}_aarch64.dmg`];
  for (const [platform, filename] of Object.entries(PLATFORMS)) {
    const name = filename(nightly);
    platforms[platform] = { url: `${base}desktop/${nightly}/${name}`, signature: `signature-${platform}` };
    files.push(name, `${name}.sig`);
  }
  const sums = files.map((file) => `${hash(file)}  ${file}\n`).join("");
  return {
    nightly,
    base,
    sums,
    digest: hash(sums),
    manifest: {
      version: nightly,
      betaPromotion: true,
      notes: `TurnPanel ${nightly} (nightly)\n\nChanges`,
      platforms,
      baseImage: "42",
    },
  };
}

test("promotion keeps the exact checksums and signatures and publishes beta installer names", () => {
  const input = fixture();
  const plan = preparePersonalBeta(input);
  assert.equal(plan.manifest.version, nightly);
  assert.equal(plan.manifest.displayVersion, beta);
  assert.equal(plan.manifest.sourceVersion, nightly);
  assert.equal(plan.manifest.sourceChecksumsSha256, input.digest);
  assert.equal(plan.manifest.baseImage, "42");
  assert.equal(plan.manifest.notes, `TurnPanel ${beta} (beta)\n\nChanges`);
  assert.equal(plan.files.length, 9);
  for (const { source, destination, sha256 } of plan.files) {
    assert.equal(destination, source.replace(nightly, beta));
    assert.equal(sha256, hash(source));
  }
  for (const [platform, entry] of Object.entries(plan.manifest.platforms)) {
    assert.equal(entry.signature, input.manifest.platforms[platform].signature);
    assert.equal(entry.url, input.manifest.platforms[platform].url.replaceAll(nightly, beta));
  }
});

test("a different digest, incomplete target set or external URL cannot produce a promotion", () => {
  const input = fixture();
  assert.throws(() => preparePersonalBeta({ ...input, digest: hash("different") }), /tested nightly digest/);
  delete input.manifest.platforms["linux-aarch64"];
  assert.throws(() => preparePersonalBeta(input), /linux-aarch64/);
  input.manifest.platforms["darwin-aarch64"].url = "https://other.example.org/release.tar.gz";
  assert.throws(() => preparePersonalBeta(input), /darwin-aarch64/);
  assert.throws(() => betaVersion("../nightly"), /exact Personal nightly version/);
});
