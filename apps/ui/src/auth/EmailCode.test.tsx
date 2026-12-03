import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { EmailCodeStep, type SecondFactorChallenge } from "./EmailCode";
import { SignIn } from "./SignIn";

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

const challenge = (over: Partial<SecondFactorChallenge> = {}): SecondFactorChallenge => ({
  challenge: "chl-example",
  email: "ada@example.org",
  purpose: "sign_in",
  expiresAt: inMinutes(10),
  resendAt: inMinutes(0.5),
  attemptsLeft: 5,
  ...over,
});

const boxes = () => screen.getAllByRole("textbox", { name: /Digit \d of 6/ });

function render(
  postJson: (path: string, body: unknown) => unknown,
  props: Partial<Parameters<typeof EmailCodeStep>[0]> = {},
) {
  const onVerified = vi.fn();
  const onRestart = vi.fn();
  const page = renderPage(
    <EmailCodeStep challenge={challenge()} onVerified={onVerified} onRestart={onRestart} {...props} />,
    { postJson },
  );
  return { ...page, onVerified, onRestart };
}

describe("the emailed code step", () => {
  it("moves on by itself as digits are typed and sends the whole code", async () => {
    const r = render(() => ({ ok: true }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    expect(screen.getByText("ada@example.org")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(boxes()[0] as HTMLElement, "4837");
    expect(boxes()[4]).toHaveFocus();
    await user.keyboard("29");
    await waitFor(() =>
      expect(r.postJson).toHaveBeenCalledWith("/api/sign-in/code", {
        challenge: "chl-example",
        code: "483729",
      }),
    );
    await waitFor(() => expect(r.onVerified).toHaveBeenCalled());
  });

  it("keeps the boxes digit sized so six fit a phone's width", async () => {
    render(() => ({ ok: true }));
    await screen.findByRole("heading", { name: "Check your email" });
    // An input's default width is about twenty characters, which pushed the row off a 400px screen (#214).
    for (const box of boxes()) expect(box).toHaveAttribute("size", "1");
    expect(boxes()[0]?.closest("fieldset")).toHaveClass("min-w-0");
  });

  it("takes a pasted code in any box, ignoring spaces and dashes", async () => {
    const r = render(() => ({ ok: true }));
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("textbox"))[2] as HTMLElement);
    await user.paste("483 - 729");
    expect(boxes().map((b) => (b as HTMLInputElement).value)).toEqual(["4", "8", "3", "7", "2", "9"]);
    await waitFor(() =>
      expect(r.postJson).toHaveBeenCalledWith("/api/sign-in/code", {
        challenge: "chl-example",
        code: "483729",
      }),
    );
  });

  it("goes back a box with Backspace", async () => {
    render(() => ({ ok: true }));
    const user = userEvent.setup();
    await user.type((await screen.findAllByRole("textbox"))[0] as HTMLElement, "48");
    await user.keyboard("{Backspace}");
    expect(boxes()[1]).toHaveFocus();
    expect((boxes()[1] as HTMLInputElement).value).toBe("");
  });

  it("says a code is wrong, clears it and lets the person try again", async () => {
    render(() => {
      throw new ApiError(
        "invalid_input",
        "That code isn't right. Check the latest email and try again (4 tries left).",
        {
          reason: "wrong",
          attemptsLeft: 4,
        },
      );
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("textbox"))[0] as HTMLElement);
    await user.paste("111111");
    expect(await screen.findByRole("alert")).toHaveTextContent("4 tries left");
    await waitFor(() => expect(boxes()[0]).toHaveFocus());
    expect(boxes().every((b) => (b as HTMLInputElement).value === "")).toBe(true);
    expect(boxes()[0]).toHaveAttribute("aria-invalid", "true");
  });

  it("offers signing in again once a code has been used or tried too often", async () => {
    const r = render(() => {
      throw new ApiError("rate_limited", "Too many wrong codes. Sign in again to get a new one.", {
        reason: "attempts",
      });
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("textbox"))[0] as HTMLElement);
    await user.paste("111111");
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many wrong codes");
    expect(boxes()[0]).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(r.onRestart).toHaveBeenCalled();
  });

  it("counts down the cooldown before another code can be sent", async () => {
    const r = render(() => ({ ok: true }));
    expect(await screen.findByRole("button", { name: /Send a new code in 0:\d\d/ })).toBeDisabled();
    expect(r.postJson).not.toHaveBeenCalled();
  });

  it("says an expired code has run out and makes sending a new one the way on", async () => {
    const r = render(
      (path) => (path === "/api/sign-in/code/resend" ? { secondFactor: challenge() } : { ok: true }),
      { challenge: challenge({ expiresAt: inMinutes(-1), resendAt: inMinutes(-2) }) },
    );
    expect(
      await screen.findByText("This code has expired. Send a new code and use that one."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Send a new code" }));
    await waitFor(() =>
      expect(r.postJson).toHaveBeenCalledWith("/api/sign-in/code/resend", { challenge: "chl-example" }),
    );
    expect(await screen.findByText(/We sent a new code to ada@example.org/)).toBeInTheDocument();
  });
});

describe("signing in with the emailed code on", () => {
  it("asks for the code after a correct password, then finishes signing in", async () => {
    const page = renderPage(<SignIn />, {
      route: "/sign-in",
      routes: [
        { path: "/sign-in", element: <SignIn /> },
        { path: "/", element: <p>Home</p> },
      ],
      path: "/sign-in",
      getJson: (p) => {
        if (p === "/api/v1/setup") return { needsOwner: false };
        if (p === "/api/sign-in/methods") return { turnpanel: false };
        throw new Error("unexpected call");
      },
      postJson: (path) => (path === "/api/auth/sign-in/email" ? { secondFactor: challenge() } : { ok: true }),
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), "ada@example.org");
    await user.type(screen.getByLabelText("Password"), "a long password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    await user.click(boxes()[0] as HTMLElement);
    await user.paste("483729");
    expect(await screen.findByText("Home")).toBeInTheDocument();
    expect(page.postJson).toHaveBeenCalledWith("/api/sign-in/code", {
      challenge: "chl-example",
      code: "483729",
    });
  });
});
