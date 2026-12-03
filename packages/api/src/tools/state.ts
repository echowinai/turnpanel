import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Small durable state for programs in a space's `bin` folder (cli.md §2, `turnpanel state`). A
 * namespace is `shared:<program>`: shared by every run of that program in this space, and by nobody
 * else's. App storage is a different thing (apps.md).
 */

export const STATE_NAMESPACE = /^shared:[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
export const STATE_KEY = /^[A-Za-z0-9._:/-]{1,200}$/;

const namespace = z
  .string()
  .regex(STATE_NAMESPACE, "A namespace looks like shared:<program>.")
  .optional()
  .describe("Defaults to shared:<program> when the caller is a program run by an automation.");
const key = z.string().regex(STATE_KEY, "Keys are 1 to 200 letters, digits and . _ : / -.");

export const stateGet = defineTool({
  name: "state.get",
  description:
    "Read a value a program saved earlier with state.set. Returns found: false when there is none.",
  input: z.object({ namespace, key }),
  output: z.object({ found: z.boolean(), value: z.unknown().optional(), updatedAt: z.string().nullable() }),
  access: "read",
  exposure: exposedTo("job", "run"),
  scope: "space",
  auditInput: ["namespace", "key"],
});

export const stateSet = defineTool({
  name: "state.set",
  annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  description:
    "Save a JSON value (up to 64 KiB) under a key so the program's next run can read it, for example the time it last synced.",
  input: z.object({ namespace, key, value: z.unknown() }),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  exposure: exposedTo("job", "run"),
  scope: "space",
  auditInput: ["namespace", "key"],
});

export const stateDelete = defineTool({
  name: "state.delete",
  description: "Remove a saved value.",
  input: z.object({ namespace, key }),
  output: z.object({ removed: z.boolean() }),
  access: "manage",
  exposure: exposedTo("job", "run"),
  scope: "space",
  auditInput: ["namespace", "key"],
});
