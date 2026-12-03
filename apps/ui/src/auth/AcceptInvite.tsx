import { useQuery } from "@tanstack/react-query";
import { MIN_PASSWORD_LENGTH } from "@turnpanel/api";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { Button } from "../design/button";
import { buttonLinkClass } from "../design/link-button";
import { AuthForm } from "./AuthPage";
import { challengeOf, EmailCodeStep, type SecondFactorChallenge } from "./EmailCode";
import {
  acceptStartPath,
  maskEmail,
  onlyTurnPanel,
  TurnPanelMark,
  turnpanelErrorWords,
  useSignInMethods,
} from "./turnpanel";

/** `organization` is null while nobody has named it, and the page then says TurnPanel. */
type Preview = {
  organization: string | null;
  logoUrl?: string | null;
  email: string;
  invitedBy: string | null;
  /** The names of the spaces the invitation adds the person to, in the admin's order. */
  spaces?: string[];
};

/** "Design", "Design and Ops", "Design, Ops and Research". */
const listSpaces = (names: readonly string[]): string =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * Where an invitation link leads (identity.md section 6): `/invite/<token>`, the token being the credential. It first
 * asks what the link joins, so the page says "Join <organization>", who sent it and which spaces it adds. Whenever
 * Sign in with TurnPanel is available, Continue with TurnPanel account (Google or email, an account made on the way
 * if there is none) is the main way in, one click from the link into the invited space; a name and a password stay
 * a secondary choice, and the only one when TurnPanel isn't available. The account that comes back must have the
 * invited email; another one is refused with the reason and a way to switch.
 */
export function AcceptInvite() {
  const api = useApi();
  const { token } = useParams();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choosePassword, setChoosePassword] = useState(false);
  // Joined, with an email nobody has confirmed yet: the emailed code comes before the session (identity.md 3.2).
  const [challenge, setChallenge] = useState<{ step: SecondFactorChallenge; next: string } | null>(null);
  const navigate = useNavigate();
  const preview = useQuery({
    queryKey: ["invitation", token],
    queryFn: ({ signal }) =>
      api.getJson<Preview>(`/api/v1/invitations/preview?token=${encodeURIComponent(token ?? "")}`, signal),
    enabled: Boolean(token),
    retry: false,
  });
  const p = preview.data;
  const methods = useSignInMethods();
  const [params] = useSearchParams();
  const only = methods.data?.personal !== true && onlyTurnPanel(methods.data);
  const withTurnPanel = methods.data?.turnpanel === true;
  const allowsPassword = !only && methods.data?.password !== false;
  // Until the server says which ways in there are, nothing is offered, so the form doesn't flash up and vanish.
  const known = !methods.isPending;
  // TurnPanel leads; the name-and-password form shows when asked for, or when TurnPanel isn't there to lead.
  const showForm = known && !only && (!withTurnPanel || choosePassword);
  // Back from TurnPanel with a problem: an account with another email is told why it can't join, and can switch.
  const code = params.get("turnpanel_error");
  const mismatch = code === "email_mismatch" && p;
  const returned = mismatch
    ? `That TurnPanel account has a different email. This invitation is for ${maskEmail(p.email)}, and only that address can accept it, so a forwarded link can't let someone else in. Switch to the account for that email, or ask for an invitation to the one you use.`
    : (turnpanelErrorWords(code, "accept") ?? null);
  // A used, expired or revoked link says so up front instead of after the form is filled in.
  const refused = preview.error instanceof Error ? preview.error.message : null;
  const usable = Boolean(token) && !refused;
  const spaces = p?.spaces ?? [];
  const title = p
    ? `Join ${p.organization ?? "TurnPanel"}`
    : refused
      ? "This invitation can't be used"
      : "Join";
  const how = only
    ? withTurnPanel
      ? "Continue with the TurnPanel account for that email."
      : "This organization joins with TurnPanel only, which isn't available right now. Try again in a moment."
    : showForm
      ? allowsPassword
        ? "Choose the name people will see and a password."
        : "Choose the name people will see."
      : withTurnPanel
        ? "Continue with your TurnPanel account to join. You can use Google, and if you don't have an account yet, one is made on the way."
        : "";
  const intro = !token
    ? "This link is missing its invitation. Ask the person who invited you for a new one."
    : refused
      ? refused
      : p
        ? `${p.invitedBy ? `${p.invitedBy} invited you` : "You've been invited"}${
            spaces.length ? ` to ${listSpaces(spaces)}` : ""
          } as ${p.email}. ${how}${how ? " " : ""}This link works once.`
        : "Checking your invitation.";
  if (challenge)
    return (
      <EmailCodeStep
        challenge={challenge.step}
        // A fresh page, so everything starts with the new session, in the space the invitation added them to.
        onVerified={() => window.location.assign(challenge.next)}
        // The invitation is used now; signing in with the new password asks for a code again.
        onRestart={() => navigate("/sign-in", { replace: true })}
        restartLabel="Go to sign in"
      />
    );
  const offerTurnPanel = usable && p && token && withTurnPanel;
  return (
    <AuthForm
      title={title}
      logoUrl={p?.logoUrl}
      intro={intro}
      fields={
        usable && p && showForm
          ? [
              { name: "name", label: "Your name", type: "text", autoComplete: "name" },
              ...(allowsPassword
                ? [
                    {
                      name: "password",
                      label: `Password (at least ${MIN_PASSWORD_LENGTH} characters)`,
                      type: "password" as const,
                      autoComplete: "new-password",
                      minLength: MIN_PASSWORD_LENGTH,
                    },
                  ]
                : []),
            ]
          : []
      }
      submitLabel="Join"
      pendingLabel="Joining"
      pending={pending}
      hideSubmit={!usable || !p || !showForm}
      error={error ?? returned}
      alternatives={
        offerTurnPanel ? (
          <div className="mt-2 flex flex-col gap-3">
            {showForm ? <p className="text-center text-micro text-ink-subtle">or</p> : null}
            <a
              href={acceptStartPath(token, Boolean(mismatch))}
              className={`${buttonLinkClass(showForm ? "neutral" : "primary")} w-full`}
            >
              <TurnPanelMark />
              {mismatch ? "Switch account" : "Continue with TurnPanel account"}
            </a>
            {showForm ? null : (
              <p className="text-center text-micro text-ink-subtle">
                Google or email. No password to make or remember.
              </p>
            )}
            {!only && !showForm ? (
              <Button variant="ghost" className="w-full" onClick={() => setChoosePassword(true)}>
                {allowsPassword ? "Create a password instead" : "Join without a TurnPanel account"}
              </Button>
            ) : null}
          </div>
        ) : null
      }
      onSubmit={(v) => {
        if (!token || !p) return;
        setPending(true);
        setError(null);
        api
          .postJson<{ next?: string }>("/api/v1/invitations/accept", {
            token,
            name: v.name?.trim(),
            ...(allowsPassword ? { password: v.password } : {}),
          })
          .then((res) => {
            const step = challengeOf(res);
            if (step) {
              setChallenge({ step, next: res?.next ?? "/" });
              setPending(false);
            }
            // A fresh page, so everything starts with the new session, in the space the invitation added them to.
            else window.location.assign(res?.next ?? "/");
          })
          .catch((e: unknown) => {
            setError(e instanceof Error ? e.message : "That didn't work. Try again.");
            setPending(false);
          });
      }}
      footer={
        <Link to="/sign-in" className="font-medium text-rail-active underline">
          Already joined? Sign in
        </Link>
      }
    />
  );
}
