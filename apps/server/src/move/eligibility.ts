import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { moveTools } from "@turnpanel/api";
import { builtinSkills } from "../skills/builtin.js";
import type { Database } from "../storage/database.js";

/** Receiving replaces the empty setup shell only, including its single owner and setup preferences. */
export function receiveEligibility(d: {
  cluster: Database;
  computer: Database;
  computerDir: string;
  personal: boolean;
}): moveTools.SetupMoveEligibility {
  const blocked = (reason: string) => ({ eligible: false, personal: d.personal, reason });
  if ((d.cluster.get<{ n: number }>("select count(*) as n from nodes where removed_at is null")?.n ?? 0) > 1)
    return blocked("This installation has other cluster nodes.");
  if (d.cluster.get("select 1 from spaces where kind != 'super'"))
    return blocked("This installation has spaces, including any archived spaces.");
  if (d.cluster.get("select 1 from people where role != 'owner' or removed_at is not null"))
    return blocked("This installation has other people or previous accounts.");
  for (const table of [
    "invitations",
    "apikey",
    "account_connection",
    "model_providers",
    "github_accounts",
    "person_secrets",
    "harness_accounts",
    "saved_accounts",
  ]) {
    if (d.cluster.get(`select 1 from ${table} limit 1`))
      return blocked("This installation has connections, credentials or invitations.");
  }
  if (
    d.cluster.get("select 1 from sqlite_master where type = 'table' and name = 'backup_targets'") &&
    d.cluster.get("select 1 from backup_targets where managed is null limit 1")
  )
    return blocked(
      "This installation has backup destinations. Receive on a separate fresh installation to keep them.",
    );
  for (const table of [
    "jobs",
    "secrets",
    "env_vars",
    "automations",
    "apps",
    "host_folders",
    "integrations",
    "extensions_installed",
  ]) {
    if (d.computer.get(`select 1 from ${table} limit 1`))
      return blocked("Computer has work or connected tools.");
  }
  if (d.cluster.get("select 1 from workspace_secrets where name != 'push.vapid' limit 1"))
    return blocked("This installation has saved secrets.");
  const builtins = builtinSkills();
  if (
    d.computer
      .all<{ name: string }>("select name from skills")
      .some((skill) => !builtins.some((b) => b.name === skill.name))
  )
    return blocked("Computer has saved skills.");
  // Compare shipped content, never just a directory name: edited or additional files are still work.
  const defaults = new Map<string, string>([["memory/MEMORY.md", ""]]);
  for (const skill of builtins) {
    defaults.set(`skills/${skill.name}/.builtin`, "Shipped with TurnPanel; restored on start.\n");
    for (const [path, content] of skill.files) defaults.set(`skills/${skill.name}/${path}`, content);
  }
  const hasWork = (dir: string, prefix: string, allowDefaults: boolean): boolean => {
    if (!existsSync(dir)) return false;
    return readdirSync(dir).some((name) => {
      const path = join(dir, name);
      const key = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return true;
      if (stat.isDirectory()) return hasWork(path, key, allowDefaults);
      return !allowDefaults || !defaults.has(key) || readFileSync(path, "utf8") !== defaults.get(key);
    });
  };
  if (hasWork(join(d.computerDir, "work"), "", false) || hasWork(join(d.computerDir, "folder"), "", true))
    return blocked("Computer has files. A move never replaces existing work.");
  return { eligible: true, personal: d.personal, reason: null };
}
