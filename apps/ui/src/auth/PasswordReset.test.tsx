import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { ForgotPassword } from "./ForgotPassword";
import { ResetPassword } from "./ResetPassword";
import { SignIn } from "./SignIn";

const methods = (passwordReset: boolean) => (p: string) => {
  if (p === "/api/sign-in/methods") return { turnpanel: false, password: true, passwordReset };
  if (p === "/api/v1/setup") return { needsOwner: false };
  throw new Error(`unexpected call to ${p}`);
};

const NEW = "quiet meadow lantern 93";

describe("Forgot password on the sign-in page", () => {
  it("is offered only when the organization can send email", async () => {
    renderPage(<SignIn />, { route: "/sign-in", path: "/sign-in", getJson: methods(true) });
    expect(await screen.findByRole("link", { name: "Forgot password?" })).toHaveAttribute(
      "href",
      "/forgot-password",
    );
    cleanup();
    renderPage(<SignIn />, { route: "/sign-in", path: "/sign-in", getJson: methods(false) });
    await screen.findByRole("heading", { name: "Sign in" });
    expect(screen.queryByText(/Forgot password/)).toBeNull();
  });
});

describe("the forgot password page", () => {
  it("sends the email and says the same thing whatever the server knows", async () => {
    const { postJson } = renderPage(<ForgotPassword />, {
      route: "/forgot-password",
      path: "/forgot-password",
      getJson: methods(true),
      postJson: () => ({ ok: true, message: "If an account uses that email, a link is on its way." }),
    });
    await userEvent.type(await screen.findByLabelText("Email"), "sam@example.org");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(postJson).toHaveBeenCalledWith("/api/v1/password-reset/request", { email: "sam@example.org" });
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Reset link sent");
    expect(screen.getByRole("status")).toHaveTextContent("If an account uses that email");
    await userEvent.click(screen.getByRole("button", { name: "Use a different email" }));
    expect(await screen.findByRole("heading", { name: "Forgot your password?" })).toBeInTheDocument();
  });

  it("shows a refusal, such as too many requests, in the error line", async () => {
    renderPage(<ForgotPassword />, {
      route: "/forgot-password",
      path: "/forgot-password",
      getJson: methods(true),
      postJson: () => {
        throw new ApiError("rate_limited", "Too many reset requests. Wait a few minutes and try again.");
      },
    });
    await userEvent.type(await screen.findByLabelText("Email"), "sam@example.org");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many reset requests");
  });

  it("offers no form where the organization can't send email", async () => {
    renderPage(<ForgotPassword />, {
      route: "/forgot-password",
      path: "/forgot-password",
      getJson: methods(false),
    });
    expect(await screen.findByText(/can't send email/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send reset link" })).toBeNull();
  });
});

describe("the reset password page", () => {
  it("checks the link, sets the new password and says the person is signed in", async () => {
    const { postJson } = renderPage(<ResetPassword />, {
      route: "/reset-password",
      path: "/reset-password?token=abc.def",
      getJson: methods(true),
    });
    await userEvent.type(await screen.findByLabelText("New password"), NEW);
    await userEvent.type(screen.getByLabelText("Confirm new password"), NEW);
    await userEvent.click(screen.getByRole("button", { name: "Update password" }));
    expect(postJson).toHaveBeenCalledWith(
      "/api/v1/password-reset/check",
      { token: "abc.def" },
      expect.anything(),
    );
    expect(postJson).toHaveBeenCalledWith("/api/v1/password-reset", { token: "abc.def", password: NEW });
    expect(await screen.findByRole("heading", { name: "Password updated" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("You're signed in");
    expect(screen.getByRole("button", { name: "Open TurnPanel" })).toBeInTheDocument();
  });

  it("catches a mistyped confirmation before sending anything", async () => {
    const { postJson } = renderPage(<ResetPassword />, {
      route: "/reset-password",
      path: "/reset-password?token=abc.def",
      getJson: methods(true),
    });
    await userEvent.type(await screen.findByLabelText("New password"), NEW);
    await userEvent.type(screen.getByLabelText("Confirm new password"), `${NEW}x`);
    await userEvent.click(screen.getByRole("button", { name: "Update password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("don't match");
    expect(postJson).not.toHaveBeenCalledWith("/api/v1/password-reset", expect.anything());
  });

  it("says an expired or used link can't be used and offers a new one", async () => {
    renderPage(<ResetPassword />, {
      route: "/reset-password",
      path: "/reset-password?token=used",
      getJson: methods(true),
      routes: [
        { path: "/reset-password", element: <ResetPassword /> },
        { path: "/forgot-password", element: <ForgotPassword /> },
      ],
      postJson: () => {
        throw new ApiError("forbidden", "This reset link has expired or has already been used.", {
          reason: "link_unusable",
        });
      },
    });
    expect(await screen.findByRole("heading", { name: "This link can't be used" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("expired or has already been used");
    expect(screen.queryByLabelText("New password")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Request a new link" }));
    expect(await screen.findByRole("heading", { name: "Forgot your password?" })).toBeInTheDocument();
  });

  it("turns to the same state when the link is used up while the form is open", async () => {
    renderPage(<ResetPassword />, {
      route: "/reset-password",
      path: "/reset-password?token=abc.def",
      getJson: methods(true),
      postJson: (path) => {
        if (path === "/api/v1/password-reset")
          throw new ApiError("forbidden", "This reset link has expired or has already been used.");
        return { ok: true };
      },
    });
    await userEvent.type(await screen.findByLabelText("New password"), NEW);
    await userEvent.type(screen.getByLabelText("Confirm new password"), NEW);
    await userEvent.click(screen.getByRole("button", { name: "Update password" }));
    expect(await screen.findByRole("heading", { name: "This link can't be used" })).toBeInTheDocument();
  });

  it("says what is wrong when the link has no token", async () => {
    renderPage(<ResetPassword />, {
      route: "/reset-password",
      path: "/reset-password",
      getJson: methods(true),
    });
    expect(await screen.findByText(/missing its token/)).toBeInTheDocument();
  });
});
