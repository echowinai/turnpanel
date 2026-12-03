import { ApiError } from "@turnpanel/api";
import {
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useApi } from "../api/hooks";
import { Button } from "../design/button";
import { OnboardingShell, Rise, StepFooter, StepHeading } from "../design/onboarding";

/** What the server answers instead of a session while the emailed code is on (identity.md section 3.2). */
export interface SecondFactorChallenge {
  challenge: string;
  email: string;
  purpose: "sign_in" | "verify_email";
  expiresAt: string;
  resendAt: string;
  attemptsLeft: number;
}

/** The challenge in a sign-in or invitation answer, if the person has a code to enter first. */
export function challengeOf(answer: unknown): SecondFactorChallenge | undefined {
  const c = (answer as { secondFactor?: unknown } | null | undefined)?.secondFactor;
  return c && typeof (c as SecondFactorChallenge).challenge === "string"
    ? (c as SecondFactorChallenge)
    : undefined;
}

const LENGTH = 6;
const empty = () => Array.from({ length: LENGTH }, () => "");

/** Refusals after which this challenge can't take a code any more: the person signs in again. */
const FINAL = new Set(["used", "attempts", "gone"]);

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/**
 * The code step: six boxes that take a typed, pasted or autofilled code, move on by themselves and send it once
 * it is whole; a resend with its cooldown; and words for a wrong, expired or used code. `onRestart` goes back to
 * the password (or the invitation), for a challenge that can't take a code any more.
 */
export function EmailCodeStep({
  challenge: first,
  onVerified,
  onRestart,
  restartLabel = "Sign in again",
}: {
  challenge: SecondFactorChallenge;
  onVerified: () => void | Promise<void>;
  onRestart: () => void;
  restartLabel?: string;
}) {
  const api = useApi();
  const id = useId();
  const [challenge, setChallenge] = useState(first);
  const [digits, setDigits] = useState(empty);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [final, setFinal] = useState(false);
  const [expired, setExpired] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const [resendAt, setResendAt] = useState(() => Date.parse(first.resendAt));
  const boxes = useRef<(HTMLInputElement | null)[]>([]);
  const now = useNow();
  const wait = Math.max(0, Math.ceil((resendAt - now) / 1000));
  const codeExpired = expired || now > Date.parse(challenge.expiresAt);
  const verifying = challenge.purpose === "verify_email";

  const focus = (i: number) => {
    const box = boxes.current[Math.max(0, Math.min(LENGTH - 1, i))];
    box?.focus();
    box?.select();
  };

  const submit = async (code: string) => {
    if (pending || final || code.length !== LENGTH) return;
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      await api.postJson("/api/sign-in/code", { challenge: challenge.challenge, code });
      await onVerified();
    } catch (err) {
      const reason = err instanceof ApiError ? (err.details?.reason as string | undefined) : undefined;
      setError(err instanceof Error ? err.message : "That didn't work. Try again.");
      if (reason && FINAL.has(reason)) setFinal(true);
      if (reason === "expired") setExpired(true);
      setDigits(empty());
      setPending(false);
      // Back to the first box for another try; a final refusal leaves focus on the way out.
      if (!reason || !FINAL.has(reason)) setTimeout(() => focus(0), 0);
    }
  };

  /** Puts digits in from box `at` onwards, moves focus past them, and sends a whole code. */
  const fill = (at: number, text: string) => {
    const incoming = text.replace(/\D/g, "").split("");
    if (incoming.length === 0) {
      // Cleared some other way than Backspace (cut, a letter that was dropped): the box is empty.
      setDigits((ds) => ds.map((x, k) => (k === at ? "" : x)));
      return;
    }
    // A whole code pasted or autofilled into any box is the code, from the start.
    const start = incoming.length >= LENGTH ? 0 : at;
    const next = [...digits];
    incoming.slice(0, LENGTH - start).forEach((d, k) => {
      next[start + k] = d;
    });
    setDigits(next);
    setError(null);
    const code = next.join("");
    if (code.length === LENGTH && next.every((d) => d !== "")) {
      boxes.current[LENGTH - 1]?.focus();
      void submit(code);
    } else focus(Math.min(LENGTH - 1, start + incoming.length));
  };

  const onKeyDown = (i: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace") {
      e.preventDefault();
      const next = [...digits];
      if (next[i]) next[i] = "";
      else if (i > 0) {
        next[i - 1] = "";
        focus(i - 1);
      }
      setDigits(next);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      focus(i - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      focus(i + 1);
    }
  };

  const onPaste = (i: number, e: ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    fill(i, e.clipboardData.getData("text"));
  };

  const resend = async () => {
    setResending(true);
    setError(null);
    setNotice(null);
    try {
      const answer = await api.postJson<{ secondFactor: SecondFactorChallenge }>("/api/sign-in/code/resend", {
        challenge: challenge.challenge,
      });
      setChallenge(answer.secondFactor);
      setResendAt(Date.parse(answer.secondFactor.resendAt));
      setExpired(false);
      setDigits(empty());
      setNotice(`We sent a new code to ${answer.secondFactor.email}. Only the newest code works.`);
      focus(0);
    } catch (err) {
      const details = err instanceof ApiError ? err.details : undefined;
      const reason = details?.reason as string | undefined;
      if (typeof details?.retryAfter === "number" && reason === "cooldown")
        setResendAt(Date.now() + details.retryAfter * 1000);
      if (reason && FINAL.has(reason)) setFinal(true);
      setError(err instanceof Error ? err.message : "A new code couldn't be sent. Try again.");
    } finally {
      setResending(false);
    }
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submit(digits.join(""));
  };

  const complete = digits.every((d) => d !== "");
  const mm = Math.floor(wait / 60);
  const ss = String(wait % 60).padStart(2, "0");
  return (
    <OnboardingShell
      pageKey={`code-${challenge.purpose}`}
      brand={
        verifying
          ? {
              headline: "Almost in.",
              text: "Confirming your email keeps sign-in codes and resets reaching you.",
            }
          : {
              headline: "One more step.",
              text: "A code from your inbox keeps your account yours, even if your password isn't.",
            }
      }
    >
      <StepHeading
        title={verifying ? "Confirm your email" : "Check your email"}
        intro={
          <>
            We sent a {LENGTH}-digit code to <span className="font-medium text-ink">{challenge.email}</span>.
            Enter it here to {verifying ? "confirm your email and finish joining" : "finish signing in"}. It
            works once and expires after 10 minutes.
          </>
        }
      />
      <Rise>
        <form
          id={`${id}-form`}
          onSubmit={onSubmit}
          className="flex flex-col gap-3"
          aria-describedby={`${id}-message`}
        >
          {/* A fieldset is never narrower than its content by default; min-w-0 lets the row fit a phone. */}
          <fieldset disabled={final} className="flex min-w-0 flex-col gap-3">
            <legend className="mb-2 text-ui font-medium text-ink-muted">Code</legend>
            {/*
              Grouped three and three, as the email shows it. Six equal cells that share the row and shrink with it,
              up to a digit-sized box, so they fit from a 320px phone up.
            */}
            <div className="grid w-full max-w-[25rem] grid-cols-[repeat(3,minmax(0,1fr))_auto_repeat(3,minmax(0,1fr))] items-center gap-1.5 min-[360px]:gap-2 sm:gap-3">
              {digits.map((d, i) => (
                <div key={i} className="contents">
                  {i === LENGTH / 2 ? (
                    <span aria-hidden="true" className="h-0.5 w-2 rounded-full bg-line min-[360px]:w-3" />
                  ) : null}
                  <input
                    ref={(el) => {
                      boxes.current[i] = el;
                    }}
                    // The first box takes the code a phone or browser offers from the email.
                    autoComplete={i === 0 ? "one-time-code" : "off"}
                    // biome-ignore lint/a11y/noAutofocus: the code is the only thing this page asks for.
                    autoFocus={i === 0}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={i === 0 ? LENGTH : 1}
                    // Without it an input asks for about twenty characters of width.
                    size={1}
                    aria-label={`Digit ${i + 1} of ${LENGTH}`}
                    aria-invalid={error !== null && !notice ? true : undefined}
                    value={d}
                    onChange={(e) => {
                      // Typing over a box's digit leaves both in it for a moment: keep only the new one.
                      const v = e.target.value;
                      fill(i, d && v.length > 1 ? v.replace(d, "") : v);
                    }}
                    onKeyDown={(e) => onKeyDown(i, e)}
                    onPaste={(e) => onPaste(i, e)}
                    onFocus={(e) => e.target.select()}
                    className={`h-14 w-full min-w-0 rounded-sm bg-well text-center font-mono text-h2 font-semibold text-ink tabular-nums caret-splash transition-[background-color,box-shadow] duration-[240ms] ease-out hover:bg-wash focus:bg-sheet focus:outline-none disabled:opacity-50 sm:h-16 ${
                      error && !notice
                        ? "shadow-[0_0_0_1px_var(--color-error)] focus:shadow-[0_0_0_1px_var(--color-error),0_0_0_4px_color-mix(in_oklab,var(--color-error)_24%,transparent)]"
                        : "focus:shadow-[0_0_0_1px_var(--color-splash),0_0_0_4px_color-mix(in_oklab,var(--color-splash)_28%,transparent)]"
                    }`}
                  />
                </div>
              ))}
            </div>
          </fieldset>
          {/* Reserved line: a refusal or a sent code appears without moving the buttons. */}
          <p
            id={`${id}-message`}
            role={error ? "alert" : "status"}
            className={`min-h-5 text-ui ${error ? "text-error-ink" : "text-ink-muted"}`}
          >
            {error ??
              notice ??
              (codeExpired ? "This code has expired. Send a new code and use that one." : null)}
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-ui text-ink-muted">
            {final ? null : (
              <>
                <span>Didn't get it? Check spam, or</span>
                <Button
                  size="sm"
                  variant={codeExpired ? "tonal" : "ghost"}
                  disabled={wait > 0 || resending || pending}
                  onClick={() => void resend()}
                >
                  {resending ? "Sending" : wait > 0 ? `Send a new code in ${mm}:${ss}` : "Send a new code"}
                </Button>
              </>
            )}
          </div>
        </form>
      </Rise>
      <StepFooter
        onBack={onRestart}
        primary={
          final ? (
            <Button variant="primary" onClick={onRestart}>
              {restartLabel}
            </Button>
          ) : (
            <Button
              type="submit"
              form={`${id}-form`}
              variant="primary"
              disabled={pending || !complete || codeExpired}
            >
              {pending ? "Checking" : verifying ? "Confirm" : "Sign in"}
            </Button>
          )
        }
      />
    </OnboardingShell>
  );
}
