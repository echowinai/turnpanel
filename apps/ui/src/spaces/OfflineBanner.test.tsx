import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { marketing } from "../testing/fixtures";
import { OfflineBanner } from "./OfflineBanner";

vi.mock("../api/hooks", () => ({
  useRailMarkers: () => ({ spc_marketing: { offlineSince: "2026-09-01T13:00:00Z" } }),
}));

it("names the offline node once, shows the time, and clears on recovery", () => {
  const { rerender } = render(<OfflineBanner space={{ ...marketing, status: "unavailable" }} />);
  const status = screen.getByRole("status");
  expect(status).toHaveTextContent("Offline");
  expect(status.textContent?.split(marketing.homeNodeName)).toHaveLength(2);
  expect(status.querySelector("time")).toHaveAttribute("datetime", "2026-09-01T13:00:00Z");
  expect(status).toHaveTextContent("Reconnecting");
  rerender(<OfflineBanner space={marketing} />);
  expect(screen.queryByRole("status")).toBeNull();
});

it("describes a Lima container host and keeps its exact name in the tooltip", () => {
  render(
    <OfflineBanner
      space={{ ...marketing, sandbox: "container", homeNodeName: "lima-studio", status: "unavailable" }}
    />,
  );
  expect(screen.getByText("Container host")).toHaveAttribute("title", "lima-studio");
  expect(screen.getByRole("status")).not.toHaveTextContent("lima-studio");
});
