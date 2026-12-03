import { settingsTools } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

/** Shared appearance is read from the directory on every request, including after cluster replication. */
export function titleBarColour(db: Database): settingsTools.TitleBarColour {
  const row = db.get<{ settings: string }>("select settings from workspace limit 1");
  try {
    const parsed = settingsTools.titleBarColour.safeParse(JSON.parse(row?.settings ?? "{}").titleBarColour);
    return parsed.success ? parsed.data : "default";
  } catch {
    return "default";
  }
}
