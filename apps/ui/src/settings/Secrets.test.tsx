import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fieldNotes, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { KeysSettings } from "./Secrets";

const space = { ...marketing, role: "admin" as const };
const secret = {
  id: "sec_1",
  name: "ANALYTICS_TOKEN",
  owner: "space",
  personId: null,
  binding: { mode: "env", env: "ANALYTICS_TOKEN" },
  createdBy: "usr_sam",
  createdAt: "2026-10-01T09:00:00Z",
  updatedAt: "2026-10-01T09:00:00Z",
  lastUsedAt: null,
};
const base = {
  "env.list": () => ({ items: [] }),
  "keys.list": () => ({ items: [] }),
  "reaching.address": () => ({ url: "https://sam-studio.tunnel.example.org", source: "tunnel" }),
};

describe("keys and secrets", () => {
  it("lists secrets with their delivery and never a value", async () => {
    renderPage(<KeysSettings />, { space, tools: { ...base, "secrets.list": () => ({ items: [secret] }) } });
    expect(await screen.findByText("ANALYTICS_TOKEN")).toBeInTheDocument();
    expect(screen.getByText("Variable")).toBeInTheDocument();
  });

  it("shows field errors next to the fields and saves nothing until they are fixed", async () => {
    const saved: unknown[] = [];
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({ items: [] }),
        "secrets.set": (input) => {
          saved.push(input);
          return secret;
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a secret" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Save secret" }));
    expect(within(dialog).getByText(/Use letters, digits/)).toBeInTheDocument();
    expect(within(dialog).getByText("Enter the value to store.")).toBeInTheDocument();
    expect(within(dialog).getByText(/capital letters/)).toBeInTheDocument();
    expect(saved).toEqual([]);
    await user.type(within(dialog).getByLabelText(/^Name/), "API_TOKEN");
    await user.type(within(dialog).getByLabelText(/^Value/), "s3cret");
    await user.type(within(dialog).getByLabelText(/^Variable name/), "API_TOKEN");
    await user.click(within(dialog).getByRole("button", { name: "Save secret" }));
    await waitFor(() =>
      expect(saved).toEqual([
        { name: "API_TOKEN", owner: "space", value: "s3cret", binding: { mode: "env", env: "API_TOKEN" } },
      ]),
    );
  });

  it("deletes a secret only after the confirmation", async () => {
    const removed: unknown[] = [];
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({ items: [secret] }),
        "secrets.delete": (input) => {
          removed.push(input);
          return { ok: true };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    expect(removed).toEqual([]);
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete secret" }),
    );
    await waitFor(() => expect(removed).toEqual([{ secretId: "sec_1", owner: "space" }]));
  });

  it("replaces a value without touching its name or delivery", async () => {
    const saved: unknown[] = [];
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({ items: [secret] }),
        "secrets.set": (input) => {
          saved.push(input);
          return secret;
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Replace ANALYTICS_TOKEN" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText(/^Name/)).not.toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/^Value/), "n3w");
    await user.click(within(dialog).getByRole("button", { name: "Replace value" }));
    await waitFor(() =>
      expect(saved).toEqual([
        { name: "ANALYTICS_TOKEN", owner: "space", value: "n3w", binding: secret.binding },
      ]),
    );
  });

  it("sends a header template for request-header delivery", async () => {
    const saved: unknown[] = [];
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({ items: [] }),
        "secrets.set": (input) => {
          saved.push(input);
          return secret;
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a secret" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Name/), "MAPS_KEY");
    await user.type(within(dialog).getByLabelText(/^Value/), "abc");
    await user.click(within(dialog).getByRole("combobox", { name: "Delivery" }));
    await user.click(await screen.findByRole("option", { name: /Request header/ }));
    await user.type(within(dialog).getByLabelText(/^Hosts/), "maps.example.org");
    const header = within(dialog).getByLabelText(/^Header/);
    await user.clear(header);
    await user.type(header, "x-api-key");
    await user.clear(within(dialog).getByLabelText(/^Template/));
    await user.type(within(dialog).getByLabelText(/^Template/), "{{value}");
    await user.click(within(dialog).getByRole("button", { name: "Save secret" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          name: "MAPS_KEY",
          owner: "space",
          value: "abc",
          binding: {
            mode: "proxy",
            hosts: ["maps.example.org"],
            header: { name: "x-api-key", template: "{value}" },
          },
        },
      ]),
    );
  });
});

describe("MCP access", () => {
  const key = {
    id: "key_1",
    name: "Claude Code on my laptop",
    scope: "act",
    spaceIds: ["spc_marketing"],
    createdAt: "2026-10-01T09:00:00Z",
    expiresAt: "2026-12-30T09:00:00Z",
    lastUsedAt: null,
    start: "tp_key_ab12c",
  };

  it("creates a key for this space and shows how to connect a client with it", async () => {
    const made: unknown[] = [];
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({ items: [] }),
        "keys.create": (input) => {
          made.push(input);
          return { key, value: "tp_key_ab12cdef3456" };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("No keys for this space")).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Create MCP key" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Name/), "Claude Code on my laptop");
    await user.click(within(dialog).getByRole("button", { name: "Create key" }));
    await waitFor(() =>
      expect(made).toEqual([
        { name: "Claude Code on my laptop", scope: "read", spaceIds: ["spc_marketing"], expiresInDays: 90 },
      ]),
    );
    const command = (await within(dialog).findByLabelText("Claude Code command")) as HTMLInputElement;
    // The address is the workspace's public one, not the one in the browser's bar.
    await waitFor(() => expect(command.value).toContain("sam-studio.tunnel.example.org"));
    expect(command.value).toBe(
      `claude mcp add --transport http turnpanel-marketing https://sam-studio.tunnel.example.org/mcp/spaces/spc_marketing --header "Authorization: Bearer tp_key_ab12cdef3456"`,
    );
    const json = within(dialog).getByLabelText("MCP client configuration") as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toEqual({
      mcpServers: {
        "turnpanel-marketing": {
          url: "https://sam-studio.tunnel.example.org/mcp/spaces/spc_marketing",
          headers: { Authorization: "Bearer tp_key_ab12cdef3456" },
        },
      },
    });
  });

  it("lists the keys that cover this space and revokes one after confirming", async () => {
    const revoked: unknown[] = [];
    const other = { ...key, id: "key_2", name: "Field script", spaceIds: ["spc_fieldnotes"] };
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({ items: [] }),
        "keys.list": () => ({ items: [key, other] }),
        "keys.revoke": (input) => {
          revoked.push(input);
          return { ok: true };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("Claude Code on my laptop")).toBeInTheDocument();
    expect(screen.queryByText("Field script")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revoke Claude Code on my laptop" }));
    expect(revoked).toEqual([]);
    await user.click(await screen.findByRole("button", { name: "Revoke key" }));
    await waitFor(() => expect(revoked).toEqual([{ keyId: "key_1" }]));
  });
});

describe("giving another space access", () => {
  it("links the chosen space to this one, from this space's MCP access", async () => {
    const calls: { input: unknown; space?: string }[] = [];
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({ items: [] }),
        "spaces.list": () => ({ items: [space, { ...fieldNotes, role: "admin" }] }),
        "integrations.spaceGrants": () => ({
          items: [],
          tools: [{ name: "create_ticket", description: "Create a support ticket" }],
        }),
        "integrations.linkSpace": (input, ctx) => {
          calls.push({ input, space: ctx.space });
          return {};
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Give another space access" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("radio", { name: "Field notes" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /create_ticket/ }));
    await user.click(within(dialog).getByRole("button", { name: "Grant access" }));
    await waitFor(() =>
      expect(calls).toEqual([
        {
          input: { spaceId: "spc_marketing", policy: { mode: "selected", tools: ["create_ticket"] } },
          space: "spc_fieldnotes",
        },
      ]),
    );
  });
});

describe("copying secrets to other spaces", () => {
  it("copies the picked space secrets, with replace, and shows what happened", async () => {
    const calls: { input: unknown; space?: string }[] = [];
    renderPage(<KeysSettings />, {
      space,
      tools: {
        ...base,
        "secrets.list": () => ({
          items: [
            secret,
            { ...secret, id: "sec_2", name: "integration.notes.key" },
            { ...secret, id: "sec_3", name: "MY_TOKEN", owner: "person" },
          ],
        }),
        "spaces.list": () => ({ items: [space, { ...fieldNotes, role: "admin" }] }),
        "secrets.copy": (input, ctx) => {
          calls.push({ input, space: ctx.space });
          return {
            results: [
              {
                secretId: "sec_1",
                spaceId: "spc_fieldnotes",
                name: "ANALYTICS_TOKEN",
                status: "replaced",
                note: null,
              },
            ],
          };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Copy to other spaces" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("checkbox", { name: "ANALYTICS_TOKEN" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox", { name: /integration\./ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox", { name: "MY_TOKEN" })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("checkbox", { name: "ANALYTICS_TOKEN" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /Field notes/ }));
    await user.click(within(dialog).getByRole("checkbox", { name: /^Replace a secret with the same name/ }));
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    await waitFor(() =>
      expect(calls).toEqual([
        {
          input: { secretIds: ["sec_1"], toSpaces: ["spc_fieldnotes"], replace: true },
          space: "spc_marketing",
        },
      ]),
    );
    expect(await within(dialog).findByText("Replaced")).toBeInTheDocument();
  });
});
