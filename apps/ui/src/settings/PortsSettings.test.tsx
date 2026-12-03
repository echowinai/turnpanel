import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { PortsRedirect } from "../ports/PortsRedirect";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { SettingsPage } from "./SettingsPage";

const tools = {
  "space.settings.get": () => ({ description: null }),
  "ports.list": () => ({
    onHost: false,
    listening: [],
    forwards: [],
    settings: { autoForward: false, agentAllowed: false, lanByDefault: false },
    lanSharing: true,
  }),
};

describe("Ports in space settings", () => {
  it("opens the forwarding controls from the Internet settings group", async () => {
    const user = userEvent.setup();
    renderPage(<SettingsPage />, {
      tools,
      route: "/spaces/:spaceId/settings/:section?",
      path: `/spaces/${marketing.id}/settings/general`,
    });
    const link = await screen.findByRole("link", { name: /Ports/ });
    expect(link).toHaveAttribute("href", `/spaces/${marketing.id}/settings/ports`);
    await user.click(link);
    expect(await screen.findByText("Nothing is forwarded")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Forward a port" }));
    expect(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Forward" }),
    ).toBeInTheDocument();
  });

  it("redirects a saved Ports link without losing its review target", async () => {
    const { router } = renderPage(<PortsRedirect />, {
      tools,
      path: `/spaces/${marketing.id}/ports?port=3000#forward`,
      routes: [
        {
          element: <Outlet context={marketing} />,
          children: [
            { path: "/spaces/:spaceId/ports", element: <PortsRedirect /> },
            { path: "/spaces/:spaceId/settings/:section", element: <SettingsPage /> },
          ],
        },
      ],
    });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/settings/ports`),
    );
    expect(router.state.location.search).toBe("?port=3000");
    expect(router.state.location.hash).toBe("#forward");
    expect(await screen.findByText("Nothing is forwarded")).toBeInTheDocument();
  });
});
