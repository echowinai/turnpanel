import { expect, it } from "vitest";
import { accountUsageName, accountUsageTitle, USAGE_OUT_OF_DATE_MS, usageAge } from "./usage-freshness";

const at = Date.parse("2026-11-05T10:00:00Z");

it("says how old a snapshot is, minute by minute, and flags it once it is out of date", () => {
  expect(usageAge(null, at)).toBeNull();
  expect(usageAge("not a time", at)).toBeNull();
  expect(usageAge("2026-11-05T10:00:00Z", at + 30_000)).toMatchObject({
    text: "Updated just now",
    outOfDate: false,
  });
  expect(usageAge("2026-11-05T10:00:00Z", at + 2 * 60_000 + 5_000)?.text).toBe("Updated 2 min ago");
  expect(usageAge("2026-11-05T10:00:00Z", at + USAGE_OUT_OF_DATE_MS)?.outOfDate).toBe(false);
  expect(usageAge("2026-11-05T10:00:00Z", at + USAGE_OUT_OF_DATE_MS + 1)).toMatchObject({
    text: "Updated 15 min ago",
    outOfDate: true,
  });
  expect(usageAge("2026-11-05T10:00:00Z", at + 3 * 3_600_000)?.text).toBe("Updated 3 h ago");
  expect(usageAge("2026-11-05T10:00:00Z", at + 3 * 86_400_000)?.text).toMatch(
    /^Updated \D+ \d+|^Updated \d+ \D+/,
  );
  // A clock a little behind the server's never says "in the future".
  expect(usageAge("2026-11-05T10:00:00Z", at - 5_000)?.text).toBe("Updated just now");
  expect(usageAge("2026-11-05T10:00:00Z", at)?.title).toMatch(/^Fetched /);
});

it("names an account by the person's name for it, else its email, else its place", () => {
  const account = {
    id: "account_1",
    name: "Work",
    account: "sam.work@example.org",
    active: false,
    status: "reported" as const,
    windows: [],
    checkedAt: null,
    stale: false,
    note: null,
    limitedUntil: null,
  };
  expect(accountUsageName(account, 0)).toBe("Work");
  expect(accountUsageTitle(account, 0)).toBe("Work (sam.work@example.org)");
  expect(accountUsageName({ ...account, name: null }, 0)).toBe("sam.work@example.org");
  expect(accountUsageTitle({ ...account, name: null }, 0)).toBe("sam.work@example.org");
  expect(accountUsageName({ ...account, name: " ", account: null }, 2)).toBe("Account 3");
});
