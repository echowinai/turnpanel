import type { integrationTools } from "@turnpanel/api";

type IntegrationSettings = integrationTools.IntegrationSettings;

/**
 * The public catalogue of targets and routes (integrations.md §1). Adding a target that an existing
 * route reaches is an entry here, not code. Addresses are the services' own and can be overridden in
 * a connection's settings; none is a TurnPanel address.
 */
export type RouteKind = "remote_mcp" | "stdio_mcp" | "hub" | "cli";

export interface RecipeStep {
  /** `open_url`, `paste_field`, `add_server`, `authorize` or `install_skill`. */
  type: "open_url" | "paste_field" | "add_server" | "authorize" | "install_skill";
  text: string;
}

export interface Route {
  id: string;
  kind: RouteKind;
  label: string;
  summary: string;
  difficulty: "easy" | "medium" | "hard";
  auth: "oauth" | "key" | "either";
  /** Settings the route fills in; a connection's own settings win. */
  settings: IntegrationSettings;
  steps: RecipeStep[];
}

export interface Target {
  id: string;
  label: string;
  /** Where the page files it: a filter on the catalogue, nothing more. */
  category: integrationTools.IntegrationCategory;
  routes: Route[];
}

const authorize: RecipeStep = {
  type: "authorize",
  text: "Sign in when the service asks, then come back here.",
};

export const CATALOGUE: readonly Target[] = [
  {
    id: "linear",
    label: "Linear",
    category: "dev",
    routes: [
      {
        id: "remote",
        kind: "remote_mcp",
        label: "Linear's own server",
        summary: "Runs at Linear. You sign in once; TurnPanel keeps the token and never gives it to the VM.",
        difficulty: "easy",
        auth: "oauth",
        settings: { url: "https://mcp.linear.app/mcp" },
        steps: [{ type: "add_server", text: "TurnPanel connects to Linear's MCP server." }, authorize],
      },
    ],
  },
  {
    id: "notion",
    label: "Notion",
    category: "docs",
    routes: [
      {
        id: "remote",
        kind: "remote_mcp",
        label: "Notion's own server",
        summary: "Runs at Notion. You sign in once and choose what to share.",
        difficulty: "easy",
        auth: "oauth",
        settings: { url: "https://mcp.notion.com/mcp" },
        steps: [{ type: "add_server", text: "TurnPanel connects to Notion's MCP server." }, authorize],
      },
    ],
  },
  {
    id: "sentry",
    label: "Sentry",
    category: "dev",
    routes: [
      {
        id: "remote",
        kind: "remote_mcp",
        label: "Sentry's own server",
        summary: "Runs at Sentry. You sign in once.",
        difficulty: "easy",
        auth: "oauth",
        settings: { url: "https://mcp.sentry.dev/mcp" },
        steps: [{ type: "add_server", text: "TurnPanel connects to Sentry's MCP server." }, authorize],
      },
    ],
  },
  {
    id: "github",
    label: "GitHub",
    category: "dev",
    routes: [
      {
        id: "remote",
        kind: "remote_mcp",
        label: "GitHub's server with an access token",
        summary: "Runs at GitHub. Uses a personal access token you create, with only the scopes you choose.",
        difficulty: "medium",
        auth: "key",
        settings: {
          url: "https://api.githubcopilot.com/mcp/",
          header: { name: "Authorization", template: "Bearer {value}" },
        },
        steps: [
          { type: "open_url", text: "Create a fine-grained access token in your GitHub settings." },
          { type: "paste_field", text: "Paste the token here. It can't be read back." },
        ],
      },
    ],
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    category: "other",
    routes: [
      {
        id: "remote",
        kind: "remote_mcp",
        label: "ElevenLabs' own server",
        summary:
          "Runs at ElevenLabs. You sign in once. It doesn't register apps itself: it reads TurnPanel's client details from TurnPanel's public HTTPS address, or takes a client you registered with it.",
        difficulty: "easy",
        auth: "oauth",
        settings: { url: "https://api.elevenlabs.io/v1/mcp" },
        steps: [{ type: "add_server", text: "TurnPanel connects to ElevenLabs' MCP server." }, authorize],
      },
    ],
  },
  {
    id: "filesystem",
    label: "Local files (reference server)",
    category: "files",
    routes: [
      {
        id: "stdio",
        kind: "stdio_mcp",
        label: "Run inside the space",
        summary: "Started in the space's VM. Nothing leaves the space.",
        difficulty: "easy",
        auth: "either",
        settings: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/space"] },
        steps: [{ type: "add_server", text: "TurnPanel starts the server in the space when it's needed." }],
      },
    ],
  },
  {
    id: "composio",
    label: "Composio (hub)",
    category: "hubs",
    routes: [hub("Composio", "x-api-key", "{value}")],
  },
  {
    id: "zapier",
    label: "Zapier (hub)",
    category: "hubs",
    routes: [hub("Zapier", "Authorization", "Bearer {value}")],
  },
  {
    id: "pipedream",
    label: "Pipedream (hub)",
    category: "hubs",
    routes: [hub("Pipedream", "Authorization", "Bearer {value}")],
  },
  {
    id: "custom",
    label: "Another MCP server",
    category: "other",
    routes: [
      {
        id: "remote",
        kind: "remote_mcp",
        label: "A server on the internet or your network",
        summary:
          "Give its address. If it asks you to sign in, TurnPanel walks you through it; or paste an API key.",
        difficulty: "medium",
        auth: "either",
        settings: {},
        steps: [
          { type: "paste_field", text: "The server's address." },
          { type: "add_server", text: "TurnPanel connects to it." },
        ],
      },
      {
        id: "stdio",
        kind: "stdio_mcp",
        label: "A program run inside the space",
        summary: "Started in the space's VM as a local MCP server, with the environment you give it.",
        difficulty: "hard",
        auth: "either",
        settings: {},
        steps: [
          { type: "paste_field", text: "The command and its arguments." },
          { type: "add_server", text: "TurnPanel starts it in the space when it's needed." },
        ],
      },
    ],
  },
];

/** A hub is one remote MCP server that serves many apps; its address is the person's own. */
function hub(label: string, headerName: string, template: string): Route {
  return {
    id: "hub",
    kind: "hub",
    label: `${label} MCP server`,
    summary: `One connection can serve many apps. Signing in to an app through ${label} gives you a link to open.`,
    difficulty: "medium",
    auth: "key",
    settings: { header: { name: headerName, template } },
    steps: [
      { type: "open_url", text: `Open ${label} and copy your MCP server address and key.` },
      { type: "paste_field", text: "Paste the address and the key here. The key can't be read back." },
    ],
  };
}

export function findRoute(target: string, route: string): { target: Target; route: Route } | undefined {
  const t = CATALOGUE.find((x) => x.id === target);
  const r = t?.routes.find((x) => x.id === route);
  return t && r ? { target: t, route: r } : undefined;
}
