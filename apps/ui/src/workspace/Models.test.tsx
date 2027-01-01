import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HARNESS_CATALOGUE } from "@turnpanel/api";
import { Outlet } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { ModelEntry } from "../models/availability";
import { fieldNotes, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { ModelsPage } from "./Models";

const GB = 1024 ** 3;
const entry = (over: Partial<ModelEntry> & Pick<ModelEntry, "id" | "name">): ModelEntry => ({
  kind: "provider",
  provider: "custom",
  alsoOn: [],
  state: "on_disk",
  capabilities: {
    vision: false,
    tools: true,
    reasoning: false,
  },
  nodeId: "node_studio",
  nodeName: "studio-mac",
  rowId: `mdl_${over.name}`,
  bytes: 5 * GB,
  ...over,
});
const items: ModelEntry[] = [
  entry({
    id: "custom/qwen3-8b",
    name: "qwen3-8b",
    state: "loaded",
    tokensPerSecond: 42,
    keepLoaded: true,
  }),
  entry({
    id: "custom/gemma-4b",
    name: "gemma-4b",
    state: "on_disk",
  }),
  entry({
    id: "custom/phi",
    name: "phi",
    state: "downloading",
    progress: 0.25,
    bytes: 4 * GB,
  }),
];
const nodes = {
  nodes: [
    {
      nodeId: "node_studio",
      name: "studio-mac",
      online: true,
      cpu: {
        model: "M3",
        cores: 12,
      },
      gpu: [],
      memory: {
        totalBytes: 64 * GB,
        freeBytes: 40 * GB,
        hostReserveBytes: 8 * GB,
        vmReservedBytes: 8 * GB,
        modelsLoadedBytes: 5 * GB,
        tight: false,
      },
      spaces: [],
      loadedModels: [
        {
          id: "custom/qwen3-8b",
          bytes: 5 * GB,
          keepLoaded: true,
          lastUsedAt: null,
        },
      ],
    },
    {
      nodeId: "node_lab",
      name: "lab-pc",
      online: true,
      cpu: {
        model: "Ryzen",
        cores: 8,
      },
      gpu: [],
      memory: {
        totalBytes: 32 * GB,
        freeBytes: 20 * GB,
        hostReserveBytes: 4 * GB,
        vmReservedBytes: 0,
        modelsLoadedBytes: 0,
        tight: false,
      },
      spaces: [],
      loadedModels: [],
    },
  ],
};

const shell = (path = "/") => ({
  path,
  routes: [
    {
      element: <Outlet context={{ spaces: [marketing, fieldNotes] }} />,
      children: [{ path: "/", element: <ModelsPage /> }],
    },
  ],
});

const baseTools = (list: ModelEntry[] = items) => ({
  "models.list": () => ({ items: list, hostedModels: { available: false, reason: "not_connected" } }),
  "resources.get": () => nodes,
});

describe("online providers", () => {
  const provider = {
    id: "prv_1",
    name: "anthropic",
    kind: "anthropic",
    baseUrl: "",
    spaceId: null,
    allowedSpaces: "all",
    models: [
      {
        id: "sonnet",
        tools: true,
        vision: false,
        reasoning: false,
        reasoningFormat: "none",
        streaming: true,
        systemRole: true,
      },
    ],
    headers: [],
    responsesApi: false,
    hasKey: true,
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
    lastUsedAt: null,
  };

  it("focuses the failed space provider before an organization provider with the same name", async () => {
    renderPage(<ModelsPage />, {
      ...shell(`/?tab=providers&space=${marketing.id}&provider=anthropic`),
      tools: {
        ...baseTools(),
        "providers.list": () => ({
          items: [provider, { ...provider, id: "prv_other", spaceId: marketing.id }],
        }),
      },
    });
    const changes = await screen.findAllByRole("button", { name: "Change anthropic" });
    expect(changes[0]).toHaveFocus();
    expect(changes[0]?.closest("li")).toHaveTextContent(`Only ${marketing.name}`);
  });

  it("shows each provider's status, and connects a new one with a write-only key", async () => {
    const set = vi.fn((i: unknown) => ({ ...provider, ...(i as object), id: "prv_2" }));
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=providers",
      tools: { ...baseTools(), "providers.list": () => ({ items: [provider] }), "providers.set": set },
    });
    const list = await screen.findByRole("list", { name: "Connected providers" });
    expect(within(list).getByText("Key saved")).toBeInTheDocument();
    expect(within(list).getByText(/1 offered: sonnet/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Connect OpenRouter" }));
    await userEvent.type(await screen.findByLabelText(/^API key/), "sk-example");
    await userEvent.type(screen.getByLabelText("Add a model name"), "example/model-a{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Save provider" }));
    expect(set).toHaveBeenCalledWith(
      {
        name: "openrouter",
        kind: "openrouter",
        apiKey: "sk-example",
        models: [expect.objectContaining({ id: "example/model-a", tools: true })],
      },
      expect.anything(),
    );
  });

  it("keeps the saved key when a provider is changed with the key left blank", async () => {
    const set = vi.fn((i: unknown) => ({ ...provider, ...(i as object) }));
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=providers",
      tools: { ...baseTools(), "providers.list": () => ({ items: [provider] }), "providers.set": set },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Change anthropic" }));
    await userEvent.type(await screen.findByLabelText("Add a model name"), "haiku{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Save provider" }));
    expect(set).toHaveBeenCalledWith(
      {
        name: "anthropic",
        kind: "anthropic",
        models: [expect.objectContaining({ id: "sonnet" }), expect.objectContaining({ id: "haiku" })],
      },
      expect.anything(),
    );
  });

  it("adds an OpenAI-compatible provider: discovers models, tests the connection and saves the chosen ones", async () => {
    const discovered = [
      {
        id: "qwen3-32b",
        contextLength: 32768,
        tools: true,
        vision: false,
        reasoning: true,
        reasoningFormat: "reasoning_effort",
        streaming: true,
        systemRole: true,
      },
      {
        id: "embed-small",
        tools: false,
        vision: false,
        reasoning: false,
        reasoningFormat: "none",
        streaming: true,
        systemRole: true,
      },
    ];
    const discover = vi.fn(() => ({ models: discovered }));
    const test = vi.fn(() => ({
      ok: false,
      chat: { ok: true, latencyMs: 120 },
      tools: { ok: false, latencyMs: 80, error: "The model answered without calling the tool." },
    }));
    const set = vi.fn((i: unknown) => ({ ...provider, ...(i as object) }));
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=providers",
      tools: {
        ...baseTools(),
        "providers.list": () => ({ items: [] }),
        "providers.discover": discover,
        "providers.test": test,
        "providers.set": set,
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Add OpenAI-compatible provider" }));
    await userEvent.type(await screen.findByLabelText(/^Display name/), "Office vLLM");
    expect(screen.getByLabelText(/^Id/)).toHaveValue("office-vllm");
    await userEvent.type(screen.getByLabelText(/^Base URL/), "http://gpu-box.example.org:8000/v1");
    await userEvent.click(screen.getByRole("button", { name: "Add a header" }));
    await userEvent.type(screen.getByLabelText("Header 1 name"), "X-Project");
    await userEvent.type(screen.getByLabelText("Header 1 value"), "proj-example-1");
    await userEvent.click(screen.getByRole("checkbox", { name: "Secret" }));

    await userEvent.click(screen.getByRole("button", { name: "Discover models" }));
    expect(discover).toHaveBeenCalledWith(
      {
        kind: "openai_compatible",
        baseUrl: "http://gpu-box.example.org:8000/v1",
        headers: [{ name: "X-Project", secret: true, value: "proj-example-1" }],
      },
      expect.anything(),
    );
    const box = await screen.findByRole("checkbox", { name: "qwen3-32b" });
    const save = screen.getByRole("button", { name: "Save provider" });
    expect(save).toBeDisabled();
    const form = box.closest("form");
    if (!form) throw new Error("Missing provider form");
    fireEvent.submit(form);
    expect(set).not.toHaveBeenCalled();
    await userEvent.click(box);
    expect(box).toBeChecked();
    expect(save).toBeEnabled();
    await userEvent.click(screen.getByText("qwen3-32b", { selector: "label span" }));
    expect(box).not.toBeChecked();
    expect(save).toBeDisabled();
    box.focus();
    await userEvent.keyboard(" ");
    expect(box).toBeChecked();
    const offered = screen.getByRole("list", { name: "Models offered" });
    expect(within(offered).getByText(/32K context/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(test).toHaveBeenCalledWith(
      expect.objectContaining({ model: "qwen3-32b", tools: true }),
      expect.anything(),
    );
    const results = await screen.findByRole("list", { name: "Test results" });
    expect(within(results).getByText(/Chat: passed/)).toBeInTheDocument();
    expect(within(results).getByText(/The model answered without calling the tool/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Save provider" }));
    expect(set).toHaveBeenCalledWith(
      {
        name: "office-vllm",
        label: "Office vLLM",
        kind: "openai_compatible",
        baseUrl: "http://gpu-box.example.org:8000/v1",
        models: [expect.objectContaining({ id: "qwen3-32b", contextLength: 32768, reasoning: true })],
        headers: [{ name: "X-Project", secret: true, value: "proj-example-1" }],
      },
      expect.anything(),
    );
  });

  it("prefills an OpenAI-compatible provider from a quick preset and edits per-model capabilities and reasoning format", async () => {
    const set = vi.fn((i: unknown) => ({ ...provider, ...(i as object) }));
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=providers",
      tools: {
        ...baseTools(),
        "providers.list": () => ({ items: [] }),
        "providers.set": set,
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Add OpenAI-compatible provider" }));
    await userEvent.click(await screen.findByRole("button", { name: /Ollama/ }));
    expect(screen.getByLabelText(/^Display name/)).toHaveValue("Ollama");
    expect(screen.getByLabelText(/^Id/)).toHaveValue("ollama");
    expect(screen.getByLabelText(/^Base URL/)).toHaveValue("http://localhost:11434/v1");

    await userEvent.type(screen.getByLabelText("Add a model name"), "qwen3:32b{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Settings for qwen3:32b" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Sees images/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Reasons/ }));
    const reasoningGroup = screen.getByRole("radiogroup", { name: "How it reasons" });
    await userEvent.click(within(reasoningGroup).getByRole("radio", { name: /<think> tags/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save provider" }));

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "ollama",
        label: "Ollama",
        kind: "openai_compatible",
        baseUrl: "http://localhost:11434/v1",
        models: [
          expect.objectContaining({
            id: "qwen3:32b",
            vision: true,
            reasoning: true,
            reasoningFormat: "think_tags",
          }),
        ],
      }),
      expect.anything(),
    );
  });

  it("says why hosted models are off, and lets an admin choose the spaces when they are on", async () => {
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=providers",
      tools: { ...baseTools(), "providers.list": () => ({ items: [] }) },
    });
    expect(await screen.findByText(/Connect a TurnPanel account to use hosted models/)).toBeInTheDocument();
  });

  it("saves the spaces that may use hosted models", async () => {
    const setAccess = vi.fn((i: unknown) => i);
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=providers",
      tools: {
        "models.list": () => ({ items, hostedModels: { available: true } }),
        "resources.get": () => nodes,
        "providers.list": () => ({ items: [] }),
        "models.hostedAccessGet": () => ({ allowedSpaces: "all" }),
        "models.hostedAccessSet": setAccess,
      },
    });
    await userEvent.click(await screen.findByRole("checkbox", { name: "All spaces" }));
    expect(setAccess).toHaveBeenCalledWith({ allowedSpaces: [] }, expect.anything());
  });
});

describe("the background agent", () => {
  it("asks existing spaces to choose an agent via choice tiles and saves choices per space", async () => {
    const set = vi.fn(() => ({}));
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=background",
      tools: {
        ...baseTools(),
        "space.settings.get": () => ({ backgroundModel: "custom/qwen3-8b" }),
        "space.settings.set": set,
        "harnesses.list": () => ({
          items: HARNESS_CATALOGUE.map(({ id, label }) => ({
            id,
            label,
            installed: true,
            loginFlow: "none",
          })),
        }),
      },
    });
    const list = await screen.findByRole("list", { name: "Background agent by space" });
    expect(list.children).toHaveLength(2);
    const [marketing, field] = [...list.children];
    expect(marketing).toBeDefined();
    expect(field).toBeDefined();
    const first = within(marketing as HTMLElement);
    const firstChoices = await first.findByRole("radiogroup", { name: "Background agent" });
    for (const { label } of HARNESS_CATALOGUE)
      expect(within(firstChoices).getByRole("radio", { name: new RegExp(label) })).toBeInTheDocument();
    await userEvent.click(within(firstChoices).getByRole("radio", { name: /Grok Build/ }));
    expect(set).toHaveBeenCalledWith(
      { backgroundAgent: { harness: "grok", model: null } },
      expect.objectContaining({ space: "spc_marketing" }),
    );
    const secondChoices = await within(field as HTMLElement).findByRole("radiogroup", {
      name: "Background agent",
    });
    await userEvent.click(within(secondChoices).getByRole("radio", { name: /^Off/ }));
    expect(set).toHaveBeenCalledWith(
      { backgroundAgent: null },
      expect.objectContaining({ space: "spc_fieldnotes" }),
    );
  });

  it("highlights and orders the space passed via ?space= with crosslinks to space settings", async () => {
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=background&space=spc_fieldnotes",
      tools: {
        ...baseTools(),
        "space.settings.get": () => ({ backgroundAgent: null }),
        "harnesses.list": () => ({ items: [] }),
      },
    });
    const list = await screen.findByRole("list", { name: "Background agent by space" });
    const [first] = [...list.children];
    expect(within(first as HTMLElement).getByRole("heading", { name: "Field notes" })).toBeInTheDocument();
    expect(within(first as HTMLElement).getByText("Selected space")).toBeInTheDocument();
    expect(within(first as HTMLElement).getByRole("link", { name: "Space models" })).toHaveAttribute(
      "href",
      "/spaces/spc_fieldnotes/settings/models",
    );
  });
});

describe("Pi provider setup", () => {
  const preset = {
    name: "public-demo",
    label: "Public demo",
    kind: "openai_compatible",
    baseUrl: "https://models.example.org/v1",
    model: { id: "demo/free", tools: true },
  };
  function setup(defaultHarnessModel: unknown) {
    const save = vi.fn(() => ({}));
    const settings = vi.fn(() => ({}));
    renderPage(<ModelsPage />, {
      ...shell(),
      path: "/?tab=providers",
      tools: {
        ...baseTools(),
        "providers.list": () => ({
          items: [],
          presets: [
            preset,
            { ...preset, name: "keyed", label: "Keyed", keyUrl: "https://models.example.org/keys" },
          ],
        }),
        "providers.set": save,
        "space.settings.get": () => ({ defaultHarnessModel }),
        "space.settings.set": settings,
      },
    });
    return { save, settings };
  }
  it("requires deliberate setup, saves without credentials and selects the scoped model", async () => {
    const { save, settings } = setup(null);
    const chooser = await screen.findByRole("combobox", { name: "Pi provider" });
    expect(screen.queryByRole("button", { name: "Set as Pi default" })).toBeNull();
    await userEvent.click(chooser);
    await userEvent.click(await screen.findByRole("option", { name: /Public demo/ }));
    const button = await screen.findByRole("button", { name: "Set as Pi default" });
    expect(save).not.toHaveBeenCalled();
    await userEvent.click(button);
    await screen.findByText("Saved as the default for new Pi jobs.");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: marketing.id,
        createOnly: true,
        clearKey: true,
        models: [preset.model],
      }),
      expect.anything(),
    );
    expect(settings).toHaveBeenCalledWith(
      { defaultHarnessModel: { harness: "pi", model: "public-demo/demo/free" } },
      expect.anything(),
    );
  });
  it("does not change an existing default or forward a key to the anonymous endpoint", async () => {
    const { save, settings } = setup({ harness: "pi", model: "local/demo" });
    const picker = await screen.findByRole("combobox", { name: "Pi provider" });
    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole("option", { name: "Keyed" }));
    await userEvent.type(screen.getByLabelText(/Keyed API key/), "example-draft");
    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole("option", { name: /Public demo/ }));
    await userEvent.click(screen.getByRole("button", { name: "Add to Pi" }));
    await screen.findByText("Saved. Choose this model when starting a Pi job.");
    expect(JSON.stringify(save.mock.calls)).not.toContain("example-draft");
    expect(settings).not.toHaveBeenCalled();
  });
});
