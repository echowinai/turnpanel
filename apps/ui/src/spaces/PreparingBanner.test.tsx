import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { PreparingBanner } from "./PreparingBanner";

const machine = (download: Record<string, unknown>) => ({
  vms: { available: true, reason: null, howToFix: null, gpu: false },
  baseImage: {
    current: null,
    kept: [],
    available: null,
    downloadUnavailable: null,
    download: {
      state: "downloading",
      version: null,
      receivedBytes: 0,
      totalBytes: null,
      error: null,
      ...download,
    },
  },
});

describe("a space waiting for its environment", () => {
  it("says how far the download is, and that the space starts by itself", async () => {
    renderPage(<PreparingBanner space={{ ...marketing, waitingForImage: true }} />, {
      tools: { "machine.get": () => machine({ receivedBytes: 62, totalBytes: 100 }) },
    });
    expect(await screen.findByText(/Preparing the space environment… 62%/)).toBeInTheDocument();
    expect(screen.getByText(/starts by itself once it's ready/)).toBeInTheDocument();
    expect(screen.queryByText(/Settings/)).toBeNull();
  });

  it("says what went wrong, and offers Retry rather than a trip to Settings", async () => {
    let retried = false;
    renderPage(<PreparingBanner space={{ ...marketing, waitingForImage: true }} />, {
      tools: {
        "machine.get": () =>
          machine({
            state: "failed",
            reason: "network",
            error: "TurnPanel couldn't reach the download server. Check this computer's internet connection.",
          }),
        "baseImage.download": () => {
          retried = true;
          return { state: "downloading", version: null, receivedBytes: 0, totalBytes: null, error: null };
        },
      },
    });
    expect(await screen.findByText(/internet connection/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retried).toBe(true);
    expect(screen.queryByText(/Settings/)).toBeNull();
  });

  it("shows nothing for a space that isn't waiting", () => {
    renderPage(<PreparingBanner space={marketing} />, { tools: {} });
    expect(screen.queryByText(/Preparing the space environment/)).toBeNull();
  });
});
