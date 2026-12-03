import type { Database } from "../storage/database.js";

/** Members' uids start here, clear of system accounts and the space-runner (guest-agent.md §4). */
const FIRST_UID = 2000;

/** A member's stable Linux account in one space. */
export function linuxUserFor(
  db: Database,
  personId: string,
  username: string,
): { uid: number; username: string } {
  return db.transaction(() => {
    const existing = db.get<{ uid: number; username: string }>(
      "select uid, username from linux_users where user_id = ?",
      [personId],
    );
    if (existing) return existing;
    const max = db.get<{ m: number | null }>("select max(uid) as m from linux_users")?.m ?? FIRST_UID - 1;
    const uid = Math.max(max + 1, FIRST_UID);
    db.run("insert into linux_users (user_id, uid, username) values (?, ?, ?)", [personId, uid, username]);
    return { uid, username };
  });
}
