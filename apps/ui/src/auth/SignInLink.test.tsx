import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { SignInLink } from "./SignInLink";

describe("the sign-in link page", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubLocation = () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, origin: "http://localhost:3000", assign });
    return assign;
  };

  it("uses the link only on a click, then goes on to setup", async () => {
    const assign = stubLocation();
    const { postJson } = renderPage(<SignInLink />, {
      route: "/sign-in-link",
      path: "/sign-in-link?token=tok123&next=/setup",
    });
    await screen.findByText("Sign in to TurnPanel");
    expect(postJson).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(postJson).toHaveBeenCalledWith("/api/v1/sign-in-link", { token: "tok123" });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/setup"));
  });

  it("never follows next to another site", async () => {
    const assign = stubLocation();
    renderPage(<SignInLink />, {
      route: "/sign-in-link",
      path: "/sign-in-link?token=tok123&next=//elsewhere.example/x",
    });
    await userEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });

  it("shows the server's reason when the link was used", async () => {
    stubLocation();
    renderPage(<SignInLink />, {
      route: "/sign-in-link",
      path: "/sign-in-link?token=used",
      postJson: () => {
        throw new Error("That sign-in link isn't valid. It may have expired or been used.");
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/That sign-in link isn't valid/)).toBeInTheDocument();
  });
});
