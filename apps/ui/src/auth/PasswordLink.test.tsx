import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { PasswordLink } from "./PasswordLink";

describe("the password link page", () => {
  it("sends the token from the address with the new password, which signs the person in", async () => {
    const { postJson } = renderPage(<PasswordLink />, {
      route: "/password-link",
      path: "/password-link?token=abc.def",
    });
    await userEvent.type(await screen.findByLabelText(/New password/), "marigold-harbour-77-lamp");
    await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect(postJson).toHaveBeenCalledWith("/api/v1/password-link", {
      token: "abc.def",
      password: "marigold-harbour-77-lamp",
    });
    expect(await screen.findByText("Your password is set")).toBeInTheDocument();
    expect(screen.getByText(/You're signed in/)).toBeInTheDocument();
  });

  it("says what is wrong when the link has no token", async () => {
    renderPage(<PasswordLink />, { route: "/password-link", path: "/password-link" });
    expect(await screen.findByText(/missing its token/)).toBeInTheDocument();
  });

  it("shows the server's reason when the link was already used", async () => {
    renderPage(<PasswordLink />, {
      route: "/password-link",
      path: "/password-link?token=used",
      postJson: () => {
        throw new Error(
          "That password link isn't valid. It may have expired or been used; ask an admin for a new one.",
        );
      },
    });
    await userEvent.type(await screen.findByLabelText(/New password/), "marigold-harbour-77-lamp");
    await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("ask an admin for a new one");
  });
});
