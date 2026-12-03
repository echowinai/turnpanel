import { ApiError } from "@turnpanel/api";
import type { SavedAccounts } from "../saved-accounts/store.js";
import type { Database } from "../storage/database.js";
import type { GithubAccounts } from "./accounts.js";

interface Binding {
  account_id: string;
  owner_id: string;
  member_id: string;
}
/** Per-member choices override the optional admin-published shared bot. No selection changes a person's default. */
export class GithubSelections {
  constructor(
    private readonly db: Database,
    private readonly accounts: GithubAccounts,
    private readonly saved: SavedAccounts,
    private readonly changed: (spaceId: string, personId?: string) => void = () => {},
  ) {}
  private binding(spaceId: string, personId: string): Binding | undefined {
    return this.db.get<Binding>(
      "select * from github_space_accounts where space_id = ? and member_id in (?, '') order by member_id desc limit 1",
      [spaceId, personId],
    );
  }
  accountId(spaceId: string, personId: string): string | undefined {
    return this.binding(spaceId, personId)?.account_id;
  }
  get(spaceId: string, personId: string): { accountId: string | null; shared: boolean } {
    const row = this.binding(spaceId, personId);
    // Shared credentials belong to their publisher; their account identifiers aren't exposed to other members.
    return { accountId: row?.owner_id === personId ? row.account_id : null, shared: row?.member_id === "" };
  }
  set(spaceId: string, personId: string, accountId: string | null, shared: boolean): void {
    const memberId = shared ? "" : personId;
    if (accountId) {
      if (!this.saved.list(personId, "github").items.some((a) => a.id === accountId))
        throw new ApiError("not_found", "Choose one of your own connected GitHub accounts.");
      this.db.run(
        `insert into github_space_accounts (space_id, member_id, owner_id, account_id) values (?, ?, ?, ?)
        on conflict (space_id, member_id) do update set owner_id = excluded.owner_id, account_id = excluded.account_id`,
        [spaceId, memberId, personId, accountId],
      );
    } else {
      this.db.run("delete from github_space_accounts where space_id = ? and member_id = ?", [
        spaceId,
        memberId,
      ]);
    }
    this.changed(spaceId, shared ? undefined : personId);
  }
  /** Notify consumers of a kept account too, including jobs using an admin-published bot. */
  changedOwner(personId: string): void {
    const rows = this.db.all<{ space_id: string; member_id: string }>(
      "select distinct space_id, member_id from github_space_accounts where owner_id = ?",
      [personId],
    );
    // Shared bots are an admin-published default, not a member's explicit choice. Removing one restores personal defaults.
    this.db.run(
      "delete from github_space_accounts where owner_id = ? and member_id = '' and account_id not in (select id from saved_accounts where person_id = ? and service = 'github')",
      [personId, personId],
    );
    const sharedSpaces = new Set(rows.filter((row) => row.member_id === "").map((row) => row.space_id));
    for (const spaceId of sharedSpaces) this.changed(spaceId);
    for (const row of rows)
      if (row.member_id && !sharedSpaces.has(row.space_id)) this.changed(row.space_id, row.member_id);
  }

  /** Undefined means there is no binding; an explicitly selected but removed account fails closed. */
  resolve(
    spaceId: string,
    personId: string,
  ): { secretId: string; value: string; ownerId: string } | undefined {
    const row = this.binding(spaceId, personId);
    if (!row) return undefined;
    const item = this.saved.list(row.owner_id, "github").items.find((a) => a.id === row.account_id);
    if (!item && row.member_id === "") return undefined;
    if (!item)
      throw new ApiError(
        "unauthenticated",
        "The GitHub account selected for this space was removed. Choose an account in Integrations.",
      );
    const live = item.active ? this.accounts.token(row.owner_id) : undefined;
    const bytes = item.active ? undefined : this.saved.keptCredential(row.owner_id, "github", item.id);
    const value = live?.value ?? (bytes ? Buffer.from(bytes).toString("utf8") : undefined);
    if (!value)
      throw new ApiError("unauthenticated", "Reconnect the GitHub account selected for this space.");
    return { secretId: live?.secretId ?? item.id, value, ownerId: row.owner_id };
  }
  metadata(spaceId: string, personId: string): Record<string, unknown> | undefined {
    const row = this.binding(spaceId, personId);
    if (!row) return undefined;
    try {
      return this.saved.metadata(row.owner_id, "github", row.account_id);
    } catch {
      return row.member_id === "" ? undefined : {};
    }
  }
}
