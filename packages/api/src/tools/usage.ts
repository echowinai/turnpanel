import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";
import { usagePrice, usageQueryInput, usageQueryOutput } from "../usage.js";

const exposure = exposedTo("session", "key", "job", "run");
export const query = defineTool({
  name: "usage.query",
  description:
    "Query historical token usage and API cost estimates, filtered and grouped by metadata. Admins see their organization; members only their own usage. No message content.",
  input: usageQueryInput,
  output: usageQueryOutput,
  scope: "workspace",
  access: "self",
  director: "allow",
  exposure,
  annotations: { readOnlyHint: true },
  spaceFrom: (input) => input.filters.space,
});
export const spaceQuery = defineTool({
  name: "usage.spaceQuery",
  description: "Query one space's usage rollups with the same member privacy as usage.query.",
  input: usageQueryInput,
  output: usageQueryOutput,
  scope: "space",
  access: "read",
  exposure,
  internal: true,
  annotations: { readOnlyHint: true },
});
export const setPrice = defineTool({
  name: "usage.setPrice",
  description:
    "Add an immutable, dated API price version. Existing usage estimates never change. Tool/search rates are per call; token rates per million.",
  input: usagePrice,
  output: z.object({ saved: z.literal(true) }),
  scope: "workspace",
  access: "workspace_admin",
  director: "allow",
  exposure,
});
