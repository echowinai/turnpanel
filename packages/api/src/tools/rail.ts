import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

const layout = z.object({
  /** Space ids in the order the person put them on the rail. Spaces missing here follow, in the server's order. */
  order: z.array(z.string()),
  /** Space ids the person moved into More. */
  more: z.array(z.string()),
});

export const railLayoutGet = defineTool({
  name: "rail.layout.get",
  annotations: { readOnlyHint: true },
  description: "Get your own rail layout: the order of your spaces and which ones you moved into More.",
  input: z.object({}),
  output: layout,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const railLayoutSet = defineTool({
  name: "rail.layout.set",
  description:
    "Save your own rail layout: the order of your spaces and which ones sit in More. Spaces you can't reach are ignored.",
  input: layout.extend({
    order: z.array(z.string()).max(500),
    more: z.array(z.string()).max(500),
  }),
  output: layout,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});
