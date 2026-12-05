import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { OrganizationSection } from "./Organization";

const settings = { name: "Northwind Studio", logoUrl: null, managed: [], titleBarColour: "default" };
describe("Title bar colour settings", () => {
  it("offers 24 named solid shades plus Default, previews on focus and saves then restores", async () => {
    let colour = "default";
    const { callTool } = renderPage(<OrganizationSection />, {
      tools: {
        "settings.get": () => ({ ...settings, titleBarColour: colour }),
        "settings.set": (input) => {
          colour = (input as { titleBarColour: string }).titleBarColour;
          return { ...settings, titleBarColour: colour };
        },
        "resources.get": () => ({ nodes: [{}] }),
      },
    });
    const ocean = await screen.findByRole("button", { name: "Ocean" });
    expect(screen.getByRole("group", { name: "Title bar colour" }).querySelectorAll("button")).toHaveLength(
      25,
    );
    act(() => ocean.focus());
    expect(screen.getByLabelText("Title bar preview").querySelector("header")).toHaveAttribute(
      "data-title-bar-colour",
      "ocean",
    );
    await userEvent.click(ocean);
    await waitFor(() => expect(ocean).toHaveAttribute("aria-pressed", "true"));
    expect(callTool).toHaveBeenCalledWith("settings.set", { titleBarColour: "ocean" }, expect.anything());
    await userEvent.click(screen.getByRole("button", { name: "Default" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Default" })).toHaveAttribute("aria-pressed", "true"),
    );
  });
  it("does not offer editing to a server member", async () => {
    renderPage(<OrganizationSection />, { me: { id: "usr_priya", role: "member" } });
    expect(
      await screen.findByText("Only organization admins can change these settings."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ocean" })).toBeNull();
  });
});
