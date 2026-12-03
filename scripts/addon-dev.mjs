// Finding the TurnPanel add-on's repository for `pnpm dev` (docs/specs/addon.md section 2, "Development").
// Kept apart from dev.mjs, which runs everything when imported, so the detection can be tested.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The add-on's Cargo project to build for development: the folder in TURNPANEL_ADDON_REPO, else the `addon`
 * folder of the private repository beside this one (`turnpanel-private/addon`), else an older `turnpanel-addon`
 * checkout beside this one. Undefined when there is none (a folder without a Cargo.toml doesn't count).
 * `addon_path` already set means the developer chose a binary, so nothing is built.
 */
export function findAddonRepo({ root, env, exists = existsSync }) {
  if (env.TURNPANEL_ADDON_PATH) return undefined;
  const chosen = env.TURNPANEL_ADDON_REPO?.trim();
  const dirs = chosen
    ? [resolve(root, chosen)]
    : [resolve(root, "..", "turnpanel-private", "addon"), resolve(root, "..", "turnpanel-addon")];
  return dirs.find((dir) => exists(join(dir, "Cargo.toml")));
}

/** Where `cargo build` leaves the debug binary. */
export function addonBinaryPath(repo, platform) {
  return join(repo, "target", "debug", platform === "win32" ? "turnpanel-addon.exe" : "turnpanel-addon");
}
