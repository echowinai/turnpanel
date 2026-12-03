import { describe, expect, it } from "vitest";
import {
  consentHashOf,
  groupKeyOf,
  parseDefinition,
  serializeDefinition,
  setEnabledInText,
} from "./definition.js";

const WEEKLY = `
version = 1
name = "Weekly customer report"
description = "Builds the Monday report."
enabled = true

[trigger]
schedule = "0 8 * * MON"
timezone = "America/Chicago"

[action]
type = "job"
harness = "pi"
model = "local/qwen3.6-35b"
workdir = "/work/reports"
instruction = """
Build this week's report.
"""

[run]
as = "space"
overlap = "skip"
missed = "run_once"
timeout_minutes = 60

[notify]
on = ["failure"]
to = ["admins"]
`;

const PROGRAM = `
name = "Sync notes"
[trigger]
every = "15m"
[action]
type = "program"
program = "sync-notes"
args = ["--since", "7d"]
`;

const ok = (text: string) => {
  const r = parseDefinition(text, "UTC");
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const bad = (text: string) => {
  const r = parseDefinition(text, "UTC");
  if (r.ok) throw new Error("expected an error");
  return r.error;
};

describe("definition files", () => {
  it("reads the spec's job example", () => {
    const v = ok(WEEKLY);
    expect(v.triggerKind).toBe("schedule");
    expect(v.triggerSummary).toBe("Every Monday at 8:00, America/Chicago");
    expect(v.definition.action.type).toBe("job");
    expect(v.definition.run.retries).toBe(0);
  });

  it("reads a program automation with defaults", () => {
    const v = ok(PROGRAM);
    expect(v.triggerKind).toBe("every");
    expect(v.definition.run.as).toBe("space");
    expect(v.definition.run.overlap).toBe("skip");
    expect(v.definition.action).toMatchObject({
      type: "program",
      program: "sync-notes",
      args: ["--since", "7d"],
    });
  });

  it("allows webhook, event and manual-only triggers", () => {
    expect(
      ok(`name = "a"\n[trigger]\nwebhook = true\n[action]\ntype="program"\nprogram="x"`).triggerKind,
    ).toBe("webhook");
    expect(
      ok(
        `name = "a"\n[trigger]\non = ["file.created", "app.event:crm-synced"]\npath = "inbox/"\n[action]\ntype="program"\nprogram="x"`,
      ).triggerKind,
    ).toBe("event");
    expect(ok(`name = "a"\n[action]\ntype="program"\nprogram="x"`).triggerSummary).toBe("Manual only");
  });

  it("explains what is wrong, so an invalid file can show it", () => {
    expect(bad("name = ")).toMatch(/TOML/);
    expect(bad(`name = "a"\n[action]\ntype = "job"`)).toMatch(/action/);
    expect(bad(`name = "a"\n[trigger]\nschedule = "nope"\n[action]\ntype="program"\nprogram="x"`)).toMatch(
      /five fields/,
    );
    expect(
      bad(
        `name = "a"\n[trigger]\nschedule = "0 8 * * *"\ntimezone = "Mars/Base"\n[action]\ntype="program"\nprogram="x"`,
      ),
    ).toMatch(/IANA/);
    expect(
      bad(
        `name = "a"\n[trigger]\nschedule = "0 8 * * *"\nwebhook = true\n[action]\ntype="program"\nprogram="x"`,
      ),
    ).toMatch(/one trigger kind/);
    expect(bad(`name = "a"\n[action]\ntype="program"\nprogram="../etc/passwd"`)).toMatch(/file name in/);
    expect(
      bad(`name = "a"\n[action]\ntype="program"\nprogram="x"\n[run]\non_approval="reject_after"`),
    ).toMatch(/reject_after_minutes/);
    expect(bad(`name = "a"\nsurprise = 1\n[action]\ntype="program"\nprogram="x"`)).toMatch(
      /surprise|Unrecognized/i,
    );
    expect(bad(`name = "a"\n[action]\ntype="job"\ninstruction="x"\n[run]\nretries = 2`)).toMatch(/retries/);
  });

  it("refuses a temporary job that would continue an existing one", () => {
    const text = WEEKLY.replace(/\[action\]\n/, '[action]\ntemporary = true\njob_id = "job_1"\n');
    const result = parseDefinition(text, "UTC");
    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? "" : result.error).toContain("can't be combined with job_id");
    expect(
      parseDefinition(WEEKLY.replace(/\[action\]\n/, "[action]\ntemporary = true\n"), "UTC"),
    ).toMatchObject({
      ok: true,
    });
  });

  it("round-trips through the writer", () => {
    const first = ok(WEEKLY);
    const again = ok(serializeDefinition(first.definition));
    expect(again.definition).toEqual(first.definition);
    expect(again.consentHash).toBe(first.consentHash);
  });
});

describe("what a member consents to", () => {
  const asMember = (extra = "", action = "sync-notes") =>
    ok(
      `name = "n"${extra}\n[trigger]\nevery = "15m"\n[action]\ntype = "program"\nprogram = "${action}"\n[run]\nas = "sam"`,
    );

  it("ignores names, descriptions, enabled and policies", () => {
    const base = asMember();
    expect(asMember('\ndescription = "new words"').consentHash).toBe(base.consentHash);
    expect(asMember("\nenabled = false").consentHash).toBe(base.consentHash);
  });

  it("changes with the action, the schedule and who it runs as", () => {
    const base = asMember();
    expect(asMember("", "other").consentHash).not.toBe(base.consentHash);
    expect(
      ok(
        `name = "n"\n[trigger]\nevery = "30m"\n[action]\ntype="program"\nprogram="sync-notes"\n[run]\nas="sam"`,
      ).consentHash,
    ).not.toBe(base.consentHash);
    expect(
      ok(
        `name = "n"\n[trigger]\nevery = "15m"\n[action]\ntype="program"\nprogram="sync-notes"\n[run]\nas="priya"`,
      ).consentHash,
    ).not.toBe(base.consentHash);
  });

  it("depends on the organization zone only when the schedule names none", () => {
    const def = ok(
      `name = "n"\n[trigger]\nschedule = "0 8 * * *"\n[action]\ntype="program"\nprogram="x"`,
    ).definition;
    expect(consentHashOf(def, "UTC")).not.toBe(consentHashOf(def, "Europe/Dublin"));
  });
});

describe("enabled in place", () => {
  it("edits the line and keeps comments", () => {
    const text = `# keep me\nversion = 1\nenabled = true\nname = "a"\n[action]\nenabled_later = 1\n`;
    expect(setEnabledInText(text, false)).toBe(
      `# keep me\nversion = 1\nenabled = false\nname = "a"\n[action]\nenabled_later = 1\n`,
    );
  });
  it("adds it when missing", () => {
    expect(setEnabledInText(`version = 1\nname = "a"\n`, false)).toBe(
      `version = 1\nenabled = false\nname = "a"\n`,
    );
  });
});

const HOOK_WITH = (trigger: string) => `
name = "Desk"
[trigger]
webhook = true
${trigger}
[action]
type = "job"
instruction = "Draft a reply."
[run]
as = "sam"
`;

function hashOf(text: string): string {
  const r = parseDefinition(text, "UTC");
  if (!r.ok) throw new Error(r.error);
  return r.value.consentHash;
}

describe("a webhook trigger's meaning", () => {
  it("keeps a member's consent when the file only spells the sender check or grouping differently", () => {
    const implicit = hashOf(HOOK_WITH('group_by = "conversation.id,id"\n[trigger.verify]\nheader = "X-Sig"'));
    const explicit = hashOf(
      HOOK_WITH(
        'group_by = " conversation.id , id "\ndedupe_body = false\n[trigger.verify]\nkind = "hmac"\nheader = "x-sig"\nalgorithm = "sha256"\nencoding = "hex"\nprefix = ""',
      ),
    );
    expect(explicit).toBe(implicit);
    // A real change still ends it.
    expect(hashOf(HOOK_WITH('[trigger.verify]\nheader = "X-Sig"\nalgorithm = "sha1"'))).not.toBe(
      hashOf(HOOK_WITH('[trigger.verify]\nheader = "X-Sig"')),
    );
    expect(hashOf(HOOK_WITH("dedupe_body = true"))).not.toBe(hashOf(HOOK_WITH("")));
  });
});

describe("group keys", () => {
  const key = (body: string, groupBy = "id", type = "application/json") =>
    groupKeyOf(new TextEncoder().encode(body), type, groupBy);

  it("keeps ids past 2^53 exact, and counts a number the same as its digits", () => {
    expect(key('{"id":12345678901234567}')).toBe("12345678901234567");
    expect(key('{"id":12345678901234568}')).toBe("12345678901234568");
    expect(key('{"id":41}')).toBe(key('{"id":"41"}'));
  });

  it("hashes a long value instead of cutting it, so long values that share a start stay apart", () => {
    const start = "x".repeat(220);
    const one = key(`{"id":"${start}1"}`);
    const two = key(`{"id":"${start}2"}`);
    expect(one).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(one).not.toBe(two);
  });

  it("reads JSON whatever its content type says, form fields as fields, and nothing else", () => {
    expect(key('{"id":7}', "id", "text/plain")).toBe("7");
    expect(key('{"id":7}', "id", "application/octet-stream")).toBe("7");
    expect(key("id=7&subject=Hi", "id", "application/x-www-form-urlencoded")).toBe("7");
    expect(key("<id>7</id>", "id", "text/xml")).toBeUndefined();
    expect(key('{"conversation":{"id":7}}', "conversation.id, id")).toBe("7");
    expect(key('{"id":""}', "id")).toBeUndefined();
  });
});
