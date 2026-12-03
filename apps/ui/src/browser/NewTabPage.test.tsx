import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { addressOrSearch, NewTabPage } from "./NewTabPage";
import type { BrowserLive } from "./useBrowserLive";

describe("what the address bar opens", () => {
  it("opens addresses and searches everything else, as a browser does", () => {
    expect(addressOrSearch("https://crm.example.org")).toBe("https://crm.example.org");
    expect(addressOrSearch("crm.example.org")).toBe("crm.example.org");
    expect(addressOrSearch("shop.example.com/roses?colour=red")).toBe("shop.example.com/roses?colour=red");
    expect(addressOrSearch("localhost:5173")).toBe("localhost:5173");
    expect(addressOrSearch("192.168.1.20:8080/admin")).toBe("192.168.1.20:8080/admin");
    expect(addressOrSearch("red roses")).toBe("https://duckduckgo.com/?q=red%20roses");
    expect(addressOrSearch("roses")).toBe("https://duckduckgo.com/?q=roses");
    expect(addressOrSearch("what is example.org")).toBe("https://duckduckgo.com/?q=what%20is%20example.org");
  });
});

describe("a new tab's page", () => {
  it("offers the sites the browser is signed in to, and opens one", async () => {
    const act = vi.fn();
    const live = { chromeOff: null, go: act } as unknown as BrowserLive;
    render(
      <NewTabPage live={live} sites={[{ domain: "www.crm.example.org" }, { domain: "mail.example.org" }]} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "crm.example.org" }));
    expect(act).toHaveBeenCalledWith("https://www.crm.example.org");
  });

  it("says why it can't be used while someone else has control", () => {
    const live = { chromeOff: "Sam Rivera has control", go: vi.fn() } as unknown as BrowserLive;
    render(<NewTabPage live={live} />);
    expect(screen.getByRole("textbox", { name: "Search or enter an address" })).toBeDisabled();
    expect(screen.getByPlaceholderText("Sam Rivera has control")).toBeInTheDocument();
  });
});
