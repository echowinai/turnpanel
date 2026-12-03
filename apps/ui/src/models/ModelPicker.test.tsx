import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { availability, type ModelEntry } from "./availability";
import { ModelPicker } from "./ModelPicker";

const entry = (over: Partial<ModelEntry> & Pick<ModelEntry, "id" | "name">): ModelEntry => ({
  kind: "provider",
  provider: "custom",
  alsoOn: [],
  state: "loaded",
  capabilities: { vision: false, tools: true, reasoning: false },
  nodeName: "studio-mac",
  ...over,
});

const items: ModelEntry[] = [
  entry({ id: "custom/qwen3-8b", name: "qwen3-8b", state: "loaded" }),
  entry({
    id: "custom/llama-70b",
    name: "llama-70b",
    state: "on_disk",
    fit: {
      verdict: "too_big",
      needBytes: 80e9,
      availableBytes: 20e9,
      message: "Needs 80 GB; studio-mac has 20 GB free.",
    },
  }),
  entry({
    id: "custom/phi",
    name: "phi",
    state: "node_offline",
    nodeName: "lab-pc",
    reason: "lab-pc can't be reached.",
  }),
  entry({ id: "custom/gemma", name: "gemma", state: "on_disk" }),
  entry({ id: "custom/mistral", name: "mistral", state: "loading", progress: 0.4 }),
  entry({
    id: "anthropic/sonnet",
    name: "sonnet",
    kind: "provider",
    provider: "anthropic",
    state: "available",
    nodeName: undefined,
  }),
];

describe("model availability", () => {
  it("says the state in words and who can be chosen", () => {
    expect(availability(items[0] as ModelEntry)).toMatchObject({ selectable: true, word: "Loaded" });
    expect(availability(items[4] as ModelEntry)).toMatchObject({ selectable: true, word: "Loading 40%" });
    expect(availability(items[1] as ModelEntry)).toMatchObject({ selectable: false, word: "Too big" });
    expect(availability(items[2] as ModelEntry)).toMatchObject({ selectable: false, word: "Node offline" });
    expect(availability(entry({ id: "x", name: "x", state: "downloading", progress: 0.5 }))).toMatchObject({
      selectable: false,
      word: "Downloading 50%",
    });
  });
});

function Harness({ onChange }: { onChange: (id: string | null) => void }) {
  const [value, setValue] = useState<string | null>(null);
  return (
    <ModelPicker
      value={value}
      onChange={(id) => {
        setValue(id);
        onChange(id);
      }}
      spaceId="spc_marketing"
    />
  );
}

const open = async () => {
  await userEvent.click(await screen.findByRole("button", { name: /^Model:/ }));
  return screen.findByRole("radiogroup", { name: "Model" });
};

describe("the model picker", () => {
  it("shows the choice in one control and groups providers inside it", async () => {
    renderPage(<Harness onChange={() => {}} />, {
      tools: {
        "models.list": () => ({
          items,
          hostedModels: {
            available: true,
          },
        }),
      },
    });
    expect(
      await screen.findByRole("button", {
        name: "Model: The space's default",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("group", {
        name: "custom",
      }),
    ).not.toBeInTheDocument();
  });

  it("closes on a choice and names it on the control", async () => {
    const onChange = vi.fn();
    renderPage(<Harness onChange={onChange} />, {
      tools: { "models.list": () => ({ items, hostedModels: { available: true } }) },
    });
    await open();
    await userEvent.click(screen.getByRole("radio", { name: /qwen3-8b/ }));
    expect(onChange).toHaveBeenCalledWith("custom/qwen3-8b");
    expect(await screen.findByRole("button", { name: "Model: qwen3-8b" })).toBeInTheDocument();
  });

  it("groups custom models under their provider's name, with a Custom badge, capabilities and price", async () => {
    const custom = [
      entry({
        id: "office/qwen3-32b",
        name: "Qwen3 32B",
        kind: "provider",
        provider: "office",
        providerLabel: "Office vLLM",
        state: "available",
        nodeName: undefined,
        contextLength: 131072,
        capabilities: { tools: true, vision: true, reasoning: true },
        price: { inputPerMillion: 0.2, outputPerMillion: 0.6 },
      }),
    ];
    const onChange = vi.fn();
    renderPage(<Harness onChange={onChange} />, {
      tools: { "models.list": () => ({ items: custom, hostedModels: { available: true } }) },
    });
    await open();
    const group = screen.getByRole("group", { name: "Office vLLM" });
    const row = within(group).getByRole("radio", { name: /Qwen3 32B/ });
    expect(within(row).getByText("Custom")).toBeInTheDocument();
    expect(within(row).getByText("Uses tools")).toBeInTheDocument();
    expect(within(row).getByText("Sees images")).toBeInTheDocument();
    expect(within(row).getByText("Reasons")).toBeInTheDocument();
    expect(within(row).getByText(/128K context/)).toBeInTheDocument();
    expect(within(row).getByText(/\$0.2 in \/ \$0.6 out per M tokens/)).toBeInTheDocument();
    await userEvent.click(row);
    expect(onChange).toHaveBeenCalledWith("office/qwen3-32b");
  });
});
