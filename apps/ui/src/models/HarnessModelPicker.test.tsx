import { useQueryClient } from "@tanstack/react-query";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { toolKey } from "../api/hooks";
import type { HarnessInfo } from "../harnesses/harness";
import { renderPage } from "../testing/harness";
import { HarnessModelPicker } from "./HarnessModelPicker";

const cursor = {
  id: "cursor",
  label: "Cursor",
  adapter: "acp",
  installed: true,
  loginFlow: "device_code",
  accountScope: "person",
  permissionModes: [],
  permissionMode: "ask",
  capabilities: {},
  logins: [],
} as unknown as HarnessInfo;

function AskAgain() {
  const client = useQueryClient();
  return (
    <button
      type="button"
      onClick={() =>
        void client.invalidateQueries({
          queryKey: toolKey("harnesses.models", "spc_marketing", { harness: "cursor" }),
        })
      }
    >
      Signed in
    </button>
  );
}

describe("a harness's model picker", () => {
  it("says it is loading, not to sign in, while it asks again after an empty answer", async () => {
    let asked = 0;
    renderPage(
      <>
        <AskAgain />
        <HarnessModelPicker spaceId="spc_marketing" harness={cursor} value={null} onChange={() => {}} />
      </>,
      {
        tools: {
          "harnesses.models": () => {
            asked += 1;
            // The second ask is the slow one: Cursor starting up to list its models.
            if (asked > 1) return new Promise(() => {});
            return {
              harness: "cursor",
              items: [],
              defaultModel: null,
              source: "none",
              note: "Sign in to Cursor to see its models.",
            };
          },
        },
      },
    );
    await userEvent.click(await screen.findByRole("button", { name: /^Model:/ }));
    expect(await screen.findByText("Sign in to Cursor to see its models.")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Signed in" }));
    await userEvent.click(screen.getByRole("button", { name: /^Model:/ }));
    expect(await screen.findByLabelText("Loading models")).toBeInTheDocument();
    expect(screen.queryByText("Sign in to Cursor to see its models.")).toBeNull();
  });

  it("names custom models it can't run, and says they are available in Pi", async () => {
    renderPage(
      <HarnessModelPicker spaceId="spc_marketing" harness={cursor} value={null} onChange={() => {}} />,
      {
        tools: {
          "harnesses.models": () => ({
            harness: "cursor",
            items: [{ id: "auto", label: "Auto", isDefault: true, options: [] }],
            defaultModel: "auto",
            source: "reported",
          }),
          "models.list": () => ({
            items: [
              {
                id: "office/qwen3",
                name: "Qwen3",
                kind: "provider",
                provider: "office",
                alsoOn: [],
                state: "available",
                capabilities: { tools: true, vision: false, reasoning: false },
              },
            ],
            hostedModels: { available: false },
          }),
        },
      },
    );
    await userEvent.click(await screen.findByRole("button", { name: /^Model:/ }));
    expect(await screen.findByText(/1 custom model is available in Pi/)).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /Qwen3/ })).toBeNull();
  });
});
