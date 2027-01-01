import { createHash } from "node:crypto";
import {
  type AnyTool,
  harnessTools,
  type Principal,
  type RequestSubject,
  toolPresentation,
} from "@turnpanel/api";

/** What the card says about a job's permission mode (director.md section 5.2). */
export type PermissionAsk = NonNullable<Extract<RequestSubject, { kind: "director_confirm" }>["permission"]>;

/**
 * What the registry needs from elsewhere to apply a tool's Director rule (director.md §4): opening a confirmation
 * on the person's Director job. The Director module provides it; the registry never imports requests itself.
 */
export interface DirectorConfirmHook {
  /**
   * Checks a call before its person is asked, and answers the exact input and words to record. It throws when asking
   * would be pointless or a repeat, so the person never sees that card. Undefined: nothing special about the call.
   */
  prepare?(call: {
    principal: Principal;
    tool: AnyTool;
    spaceId: string | undefined;
    input: unknown;
  }): Promise<{ input: unknown; summary: string; permission: PermissionAsk } | undefined>;
  /** Records a `director_confirm` request for this exact call and answers its id. */
  confirm(call: {
    principal: Principal;
    tool: AnyTool;
    spaceId: string | undefined;
    input: unknown;
    inputHash: string;
    summary: string;
    permission?: PermissionAsk;
  }): string | Promise<string>;
}

/** JSON with object keys sorted, so the same input always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** The hash a confirmation is recorded and checked against (director.md §4.1). */
export function inputHash(tool: string, spaceId: string | undefined, input: unknown): string {
  return createHash("sha256")
    .update(canonicalJson({ tool, space: spaceId ?? null, input }))
    .digest("hex");
}

/** One plain line for the person's confirmation card. */
export function confirmSummary(tool: AnyTool, input: unknown): string {
  try {
    if (tool.name === harnessTools.harnessesEnsure.name) {
      const { harness, spaces } = harnessTools.harnessesEnsure.input.parse(input);
      const targets = [...new Set(spaces)];
      return `Prepare ${harness} in ${targets.length} spaces and install it where missing (${targets.join(", ")})`;
    }
    const p = toolPresentation({ name: tool.name, status: "pending", input });
    const line = p.meta ? `${p.title}: ${p.meta}` : p.title;
    if (line) return line;
  } catch {
    /* Fall back to the tool's own name. */
  }
  return tool.name;
}

/**
 * Where a person does what Director may never do (director.md §4.2): the action Director offers instead, as an
 * `<action>` button or through `actions.run`.
 */
const HANDOFF: Readonly<Record<string, { id: string; params?: Record<string, string> }>> = {
  "harnesses.login": { id: "settings.open", params: { section: "profile" } },
  "github.useToken": { id: "settings.open", params: { section: "profile" } },
  "people.turnpanelLink": { id: "settings.open", params: { section: "profile" } },
  "account.connect": { id: "settings.open", params: { section: "account" } },
  "keys.create": { id: "settings.open", params: { section: "keys" } },
  "providers.set": { id: "settings.open", params: { section: "models" } },
  "automations.consent": { id: "automations.open" },
  "automations.setWebhookSecret": { id: "automations.open" },
  "services.reviewUpdate": { id: "director.open" },
  "services.consent": { id: "automations.open" },
  "integrations.connect": { id: "integrations.connect" },
  "people.transferOwnership": { id: "settings.open", params: { section: "people" } },
};

export function directorHandoff(
  toolName: string,
): { id: string; params?: Record<string, string> } | undefined {
  if (toolName.startsWith("director.")) return { id: "settings.open", params: { section: "director" } };
  return HANDOFF[toolName];
}
