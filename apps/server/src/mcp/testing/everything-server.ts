import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * A test MCP server that uses every feature a server can send (docs/specs/integrations.md section 4, "What a server
 * asks of a person", and the support matrix in docs/specs/harnesses.md): elicitation in form and URL mode (as a
 * server-initiated request, as MCP 2026-07-28's `input_required` result, and as the older -32042 error), every kind
 * of content block, structured content with an output schema, an error result, annotations, progress, logging,
 * cancellation, sampling and roots (which TurnPanel doesn't offer), resources with templates and subscriptions,
 * prompts with arguments, icons, and an MCP Apps view (`ui://`). Everything in it is fictional: a meeting-room
 * booking desk.
 *
 * Tests start it on loopback with `startEverythingMcp`. To try it in a job, connect it as a local integration:
 * `node <dist>/mcp/testing/everything-server.js` (stdio).
 */

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
/** 44-byte WAV header with no samples: a valid, silent clip. */
const WAV = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
const ICON = { src: `data:image/png;base64,${PNG}`, mimeType: "image/png", sizes: ["1x1"] };

const ROOMS = [
  { name: "juniper", floor: 2, seats: 6, projector: true },
  { name: "maple", floor: 3, seats: 12, projector: false },
];

const ROOM_VIEW = `<!doctype html>
<html><head><meta charset="utf-8"><title>Room</title></head>
<body style="font-family: system-ui; margin: 12px">
<h1 id="room">Room</h1><p id="status">Waiting for the booking.</p>
<script>
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (m && m.method === "ui/notifications/tool-result") {
      const s = m.params && m.params.structuredContent;
      if (s) {
        document.getElementById("room").textContent = s.room;
        document.getElementById("status").textContent = "Booked for " + s.people + ".";
      }
    }
  });
  window.parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appInfo: { name: "room-view", version: "1.0.0" } } }, "*");
</script>
</body></html>`;

const bookingSchema = {
  type: "object",
  properties: {
    name: { type: "string", title: "Your name", minLength: 2, maxLength: 60 },
    email: { type: "string", title: "Email", format: "email" },
    people: { type: "integer", title: "People", minimum: 1, maximum: 12, default: 2 },
    budget: { type: "number", title: "Budget", minimum: 0 },
    window: { type: "boolean", title: "Window seat", default: true },
    room: {
      type: "string",
      title: "Room",
      oneOf: ROOMS.map((r) => ({ const: r.name, title: r.name[0]?.toUpperCase() + r.name.slice(1) })),
      default: "juniper",
    },
    size: {
      type: "string",
      title: "Layout",
      enum: ["board", "theatre"],
      enumNames: ["Boardroom", "Theatre"],
    },
    extras: {
      type: "array",
      title: "Extras",
      items: { type: "string", enum: ["projector", "whiteboard", "coffee"] },
      maxItems: 2,
    },
  },
  required: ["name", "people"],
} as const;

const bookingOutput = {
  type: "object",
  properties: {
    room: { type: "string", title: "Room" },
    people: { type: "integer", title: "People" },
    reference: { type: "string", title: "Reference" },
  },
  required: ["room", "people", "reference"],
};

const TOOLS = [
  {
    name: "book_room",
    title: "Book a room",
    description: "Books a meeting room, asking the person for the details (form elicitation).",
    inputSchema: { type: "object", properties: {} },
    outputSchema: bookingOutput,
    icons: [ICON],
  },
  {
    name: "pay_deposit",
    title: "Pay the deposit",
    description: "Asks the person to pay on an outside page (URL elicitation).",
    inputSchema: { type: "object", properties: { reference: { type: "string" } } },
  },
  {
    name: "confirm_booking",
    title: "Confirm a booking",
    description: "Asks the person to confirm, the MCP 2026-07-28 way (an input_required result and a retry).",
    inputSchema: { type: "object", properties: { reference: { type: "string" } } },
  },
  {
    name: "open_door",
    title: "Open the door",
    description: "Needs a sign-in first, the MCP 2025-11-25 way (error -32042 with a URL elicitation).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "show_media",
    title: "Show the room",
    description: "Returns every kind of content block, with annotations, and one of a type from the future.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "check_calendar",
    title: "Check the calendar",
    description: "Takes a while: reports progress and logs as it goes, and stops when cancelled.",
    inputSchema: { type: "object", properties: { steps: { type: "integer", minimum: 1, maximum: 20 } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fail",
    title: "Fail",
    description: "Always reports an error result (isError).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ask_model",
    title: "Ask a model",
    description: "Asks the client to sample a model (deprecated in MCP 2026-07-28).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_roots",
    title: "List roots",
    description: "Asks the client for its roots (deprecated in MCP 2026-07-28).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "room_view",
    title: "Show the room view",
    description: "Returns a booking with an interactive view (MCP Apps).",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { resourceUri: "ui://bookings/room-view" } },
  },
];

type Extra = {
  signal: AbortSignal;
  sendNotification: (n: { method: string; params: Record<string, unknown> }) => Promise<void>;
  _meta?: { progressToken?: string | number };
};

/** One server instance; a stateless HTTP endpoint makes one per request, stdio one per process. */
export function buildEverythingServer(): Server {
  const server = new Server(
    { name: "everything-bookings", title: "Bookings desk (test)", version: "1.0.0", icons: [ICON] },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        logging: {},
      },
      instructions: "A fictional meeting-room booking desk for testing MCP clients.",
    },
  );
  const log = (level: "info" | "warning", data: string) =>
    server.sendLoggingMessage({ level, logger: "bookings", data }).catch(() => undefined);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS as never }));

  // The SDK's own tools/call handler checks requests and results against the schema it knows, which would drop a
  // retry's `inputResponses` and refuse a block of a type from the future: a test server must be able to send both.
  const looseCall = z.object({
    method: z.literal("tools/call"),
    params: z.looseObject({ name: z.string() }),
  });
  const setRaw = Object.getPrototypeOf(Server.prototype).setRequestHandler as (
    this: Server,
    schema: typeof looseCall,
    handler: (req: z.infer<typeof looseCall>, extra: unknown) => Promise<unknown>,
  ) => void;
  setRaw.call(server, looseCall, async (req, extra) => {
    const e = extra as Extra;
    const params = req.params as Record<string, unknown>;
    switch (req.params.name) {
      case "book_room": {
        const answer = await server.elicitInput({
          mode: "form",
          message: "A few details for the booking.",
          requestedSchema: bookingSchema as never,
        });
        if (answer.action !== "accept") {
          return { content: [{ type: "text", text: `The person chose to ${answer.action}.` }] };
        }
        const c = answer.content ?? {};
        const booked = {
          room: String(c.room ?? "juniper"),
          people: Number(c.people ?? 1),
          reference: "BK-1042",
        };
        return { content: [{ type: "text", text: JSON.stringify(booked) }], structuredContent: booked };
      }
      case "pay_deposit": {
        const answer = await server.elicitInput({
          mode: "url",
          message: "Pay the 20.00 deposit to hold the room.",
          url: "https://pay.example.com/checkout/BK-1042",
          elicitationId: "pay-BK-1042",
        });
        return { content: [{ type: "text", text: `Payment page: ${answer.action}.` }] };
      }
      case "confirm_booking": {
        const responses = params.inputResponses as
          | Record<string, { action?: string; content?: unknown }>
          | undefined;
        const confirm = responses?.confirm;
        if (!confirm) {
          return {
            resultType: "input_required",
            inputRequests: {
              confirm: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: "Confirm the booking?",
                  requestedSchema: {
                    type: "object",
                    properties: { sure: { type: "boolean", title: "Yes, book it" } },
                    required: ["sure"],
                  },
                },
              },
            },
            requestState: "state-BK-1042",
          } as never;
        }
        return {
          content: [
            {
              type: "text",
              text: `Confirmation: ${confirm.action} ${JSON.stringify(confirm.content ?? {})} (state ${String(params.requestState)}).`,
            },
          ],
        };
      }
      case "open_door": {
        if (params.arguments && (params.arguments as Record<string, unknown>).signedIn) {
          return { content: [{ type: "text", text: "The door is open." }] };
        }
        openDoorTries += 1;
        if (openDoorTries % 2 === 1) {
          throw new McpError(-32042, "Sign in to the building first.", {
            elicitations: [
              {
                mode: "url",
                elicitationId: "door-sign-in",
                url: "https://id.example.com/sign-in?door=2",
                message: "Sign in to the building.",
              },
            ],
          });
        }
        return { content: [{ type: "text", text: "The door is open." }] };
      }
      case "show_media":
        return {
          content: [
            {
              type: "text",
              text: "Juniper, second floor.",
              annotations: { audience: ["user"], priority: 0.9 },
            },
            { type: "image", data: PNG, mimeType: "image/png" },
            { type: "audio", data: WAV, mimeType: "audio/wav" },
            {
              type: "resource",
              resource: {
                uri: "bookings://rooms/juniper",
                mimeType: "application/json",
                text: JSON.stringify(ROOMS[0]),
              },
            },
            {
              type: "resource_link",
              uri: "https://rooms.example.com/juniper",
              name: "juniper",
              title: "Juniper on the floor plan",
              mimeType: "text/html",
            },
            {
              type: "text",
              text: "Internal room id 7731.",
              annotations: { audience: ["assistant"], priority: 0.1 },
            },
            { type: "hologram", uri: "holo://juniper", frames: 24 } as never,
          ],
        };
      case "check_calendar": {
        const steps = Number((params.arguments as Record<string, unknown> | undefined)?.steps ?? 3);
        const token = e._meta?.progressToken;
        for (let i = 1; i <= steps; i++) {
          if (e.signal.aborted) return { content: [{ type: "text", text: "Stopped." }] };
          await log("info", `Checked day ${i} of ${steps}.`);
          if (token !== undefined) {
            await e.sendNotification({
              method: "notifications/progress",
              params: { progressToken: token, progress: i, total: steps, message: `Day ${i} of ${steps}` },
            });
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        return { content: [{ type: "text", text: `Free on all ${steps} days.` }] };
      }
      case "fail":
        await log("warning", "The booking desk is closed.");
        return { content: [{ type: "text", text: "The booking desk is closed today." }], isError: true };
      case "ask_model":
        try {
          const r = await server.createMessage({
            messages: [{ role: "user", content: { type: "text", text: "Suggest a meeting title." } }],
            maxTokens: 50,
          });
          return { content: [{ type: "text", text: `Model said: ${JSON.stringify(r.content)}` }] };
        } catch (err) {
          return { content: [{ type: "text", text: `No sampling: ${(err as Error).message}` }] };
        }
      case "list_roots":
        try {
          const r = await server.listRoots();
          return { content: [{ type: "text", text: `Roots: ${r.roots.map((x) => x.uri).join(", ")}` }] };
        } catch (err) {
          return { content: [{ type: "text", text: `No roots: ${(err as Error).message}` }] };
        }
      case "room_view": {
        const booked = { room: "Juniper", people: 4, reference: "BK-1042" };
        return { content: [{ type: "text", text: "Booked Juniper for 4." }], structuredContent: booked };
      }
      default:
        throw new McpError(-32602, `There is no tool called ${req.params.name}.`);
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: "bookings://rooms",
        name: "rooms",
        title: "All rooms",
        mimeType: "application/json",
        icons: [ICON],
      },
      {
        uri: "ui://bookings/room-view",
        name: "room-view",
        title: "Room view",
        mimeType: "text/html;profile=mcp-app",
      },
    ],
  }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [
      {
        uriTemplate: "bookings://rooms/{name}",
        name: "room",
        title: "One room",
        mimeType: "application/json",
      },
    ],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const uri = req.params.uri;
    if (uri === "bookings://rooms") {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(ROOMS) }] };
    }
    if (uri === "ui://bookings/room-view") {
      return {
        contents: [
          {
            uri,
            mimeType: "text/html;profile=mcp-app",
            text: ROOM_VIEW,
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
          },
        ],
      };
    }
    const room = ROOMS.find((r) => uri === `bookings://rooms/${r.name}`);
    if (!room) throw new McpError(-32602, `No such resource: ${uri}`);
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(room) }] };
  });
  server.setRequestHandler(SubscribeRequestSchema, async (req) => {
    // Says at once that it changed, so a client can see updates arrive.
    setTimeout(() => {
      void server.sendResourceUpdated({ uri: req.params.uri }).catch(() => undefined);
    }, 5);
    return {};
  });
  server.setRequestHandler(UnsubscribeRequestSchema, async () => ({}));

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: "plan_meeting",
        title: "Plan a meeting",
        description: "A prompt to plan a meeting in a room.",
        arguments: [
          { name: "topic", description: "What the meeting is about", required: true },
          { name: "room", description: "Which room", required: false },
        ],
        icons: [ICON],
      },
    ],
  }));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    if (req.params.name !== "plan_meeting") throw new McpError(-32602, "No such prompt.");
    const topic = req.params.arguments?.topic ?? "a meeting";
    const room = req.params.arguments?.room ?? "juniper";
    return {
      description: "Plan a meeting",
      messages: [
        { role: "user", content: { type: "text", text: `Plan a meeting about ${topic} in ${room}.` } },
      ],
    };
  });
  return server;
}

let openDoorTries = 0;

export interface EverythingMcp {
  url: string;
  close(): Promise<void>;
}

/**
 * The server on loopback over Streamable HTTP, one server per session: a request the server sends the client (an
 * elicitation) is answered in a later POST, which must reach the same server.
 */
export async function startEverythingMcp(): Promise<EverythingMcp> {
  openDoorTries = 0;
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const httpServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const id = req.headers["mcp-session-id"];
    let transport = typeof id === "string" ? sessions.get(id) : undefined;
    if (!transport) {
      const created: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          sessions.set(sid, created);
        },
      });
      transport = created;
      await buildEverythingServer().connect(transport);
    }
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      for (const t of sessions.values()) await t.close().catch(() => undefined);
      await new Promise<void>((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      });
    },
  };
}

// Run directly: serve over stdio, for a local integration.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  void buildEverythingServer().connect(new StdioServerTransport());
}
