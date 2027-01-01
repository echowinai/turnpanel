import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

function filesUnder(root, dir) {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(root, join(e.parentPath, e.name)))
    .sort();
}

// Only files replaced by the guest's shared installation step may be left out of the template key.
export function devImageInputs(root, goarch) {
  const hash = createHash("sha256").update(goarch);
  function include(files) {
    for (const file of files) {
      const path = join(root, file);
      hash.update(
        `${file}\0${existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "-"}\0`,
      );
    }
  }
  include([
    "images/base/build.sh",
    "images/base/recipe.env",
    "images/base/packages.txt",
    "images/base/vm-packages.txt",
    ...filesUnder(root, "images/base/guest"),
    "packaging/github-cli.lock.json",
    "scripts/bundle-github-cli.mjs",
  ]);
  const recipe = hash.copy().digest("hex");
  include([
    `apps/guest-agent/dist/tp-guest-linux-${goarch}`,
    "apps/cli/dist/turnpanel.mjs",
    "packages/pi-extension/package.json",
    ...filesUnder(root, "packages/pi-extension/src").filter((f) => !/\.test\./.test(f)),
  ]);
  return { recipe, fingerprint: hash.digest("hex") };
}

function checksum(path) {
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) return hash.digest("hex");
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

// Keep one pristine full build per architecture, independent of the image currently booted by spaces.
// COPYFILE_FICLONE falls back to a regular copy on filesystems without copy-on-write.
export function buildDevImage({ image, arch, recipe, build, warn }) {
  const dir = join(dirname(image), "cache", `dev-${arch}`);
  const template = join(dir, "template.img");
  const metadata = join(dir, "template.json");
  const copy = join(dir, "refresh.img");
  if (recipe && existsSync(metadata)) {
    try {
      const cached = JSON.parse(readFileSync(metadata, "utf8"));
      if (cached.recipe === recipe) {
        copyFileSync(template, copy, constants.COPYFILE_FICLONE);
        if (checksum(copy) !== cached.sha256) throw new Error("template checksum mismatch");
        if (build("--refresh-dev")) return true;
        warn("Image refresh failed. Retrying with a full build.");
      }
    } catch (error) {
      warn(`Cannot reuse the dev image (${error.message}). Rebuilding.`);
    } finally {
      rmSync(copy, { force: true });
    }
  }
  if (!build()) return false;
  if (recipe) {
    try {
      const { sha256 } = JSON.parse(readFileSync(image.replace(/\.img$/, ".json"), "utf8"));
      mkdirSync(dir, { recursive: true });
      copyFileSync(image, copy, constants.COPYFILE_FICLONE);
      renameSync(copy, template);
      writeFileSync(metadata, JSON.stringify({ recipe, sha256 }));
    } catch (error) {
      warn(`Built the image but could not cache it (${error.message}).`);
    }
  }
  return true;
}
