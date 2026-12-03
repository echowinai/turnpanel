import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { Button } from "../design/button";
import { OnboardingShell, Rise, StepHeading } from "../design/onboarding";
import { AuthForm } from "./AuthPage";
import { challengeOf, EmailCodeStep, type SecondFactorChallenge } from "./EmailCode";
import { passkeysHere, signInWithPasskey } from "./passkeys";
import { SETUP_FIRST, signInHere } from "./personal";
import { SIGNED_OUT_PARAM } from "./sign-out";
import {
  finishesInBrowser,
  onlyTurnPanel,
  SignInWithTurnPanel,
  signInStartPath,
  turnpanelErrorWords,
  useSignInMethods,
} from "./turnpanel";

/** Only same-site paths are followed after sign-in. */
export const safeNext = (next: string | null): string => (next && /^\/(?!\/)/.test(next) ? next : "/");

export function SignIn() {
  const api = useApi();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A correct password while the emailed code is on (identity.md section 3.2): the code step comes next.
  const [challenge, setChallenge] = useState<SecondFactorChallenge | null>(null);
  // Which extra ways in this workspace offers (identity.md section 3.1); none until it says so.
  const methods = useSignInMethods();
  // A sign-in that came back from TurnPanel's site with a problem names it in the address.
  const returned = turnpanelErrorWords(params.get("turnpanel_error"), "signin");
  // Just signed out here or in another tab (ticket #213): TurnPanel's own account session is still on, so going
  // straight there would sign the person right back in.
  const signedOut = params.get(SIGNED_OUT_PARAM) === "1";
  // A workspace with no account yet has nobody to sign in: making the first account is setup's job.
  const setup = useQuery({
    queryKey: ["setup-status"],
    queryFn: ({ signal }) =>
      api.getJson<{ needsOwner: boolean; web?: boolean } | null>("/api/v1/setup", signal),
    retry: false,
  });

  const signedIn = async () => {
    // "all": nothing watches the session on this page, and a stale signed-out answer would send the next page
    // straight back here.
    await queryClient.invalidateQueries({ queryKey: ["session"], refetchType: "all" });
    navigate(safeNext(params.get("next")), { replace: true });
  };

  const submit = async (values: Record<string, string>) => {
    setPending(true);
    setError(null);
    try {
      const answer = await api.postJson<unknown>("/api/auth/sign-in/email", {
        email: values.email,
        password: values.password,
      });
      const step = challengeOf(answer);
      if (step) setChallenge(step);
      else await signedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in didn't work. Try again.");
    } finally {
      setPending(false);
    }
  };

  const withPasskey = async () => {
    setPending(true);
    setError(null);
    try {
      await signInWithPasskey(api);
      await queryClient.invalidateQueries({ queryKey: ["session"], refetchType: "all" });
      navigate(safeNext(params.get("next")), { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "The passkey didn't work. Try again.");
    } finally {
      setPending(false);
    }
  };
  const passkeys = passkeysHere();

  // Personal on this computer needs no sign-in: ask for the owner's session first, and say why if it is refused.
  const here = methods.data?.personal === true && methods.data.here === true;
  const [refused, setRefused] = useState<string | null>(null);
  const [entering, setEntering] = useState(true);
  useEffect(() => {
    if (!here) return;
    let live = true;
    void signInHere(api).then((outcome) => {
      if (outcome === "reloading" || !live) return;
      // Not set up yet: the redirect to setup below takes over, with no refusal to show.
      setRefused(outcome.ok || outcome.code === SETUP_FIRST ? null : outcome.message);
      setEntering(false);
    });
    return () => {
      live = false;
    };
  }, [here, api]);

  // Only Sign in with TurnPanel (identity.md section 3): straight to TurnPanel, with no button to press, unless it
  // just came back with a problem (which would loop), the desktop app finishes it in the system browser, or there is
  // no owner yet to sign in, or the person has just signed out.
  const only = methods.data?.personal !== true && onlyTurnPanel(methods.data);
  const straight =
    only &&
    methods.data?.turnpanel === true &&
    !returned &&
    !signedOut &&
    !finishesInBrowser() &&
    !setup.isPending &&
    setup.data?.needsOwner !== true;
  const next = safeNext(params.get("next"));
  useEffect(() => {
    if (straight) window.location.assign(signInStartPath(next));
  }, [straight, next]);

  if (setup.isPending || methods.isPending || (here && entering) || straight) return null;
  if (challenge)
    return <EmailCodeStep challenge={challenge} onVerified={signedIn} onRestart={() => setChallenge(null)} />;
  // With only TurnPanel the owner is made on the server, so there is no setup page to send anyone to.
  if (setup.data?.needsOwner && setup.data.web !== false) return <Navigate to="/setup" replace />;

  if (only) {
    const organization = methods.data?.organization;
    const ready = methods.data?.turnpanel === true && !setup.data?.needsOwner;
    return (
      <OnboardingShell
        pageKey="sign-in"
        brand={{ headline: "Welcome back.", text: "Pick up your spaces and jobs where you left them." }}
      >
        <StepHeading
          title={organization ? `Sign in to ${organization}` : "Sign in"}
          intro={
            setup.data?.needsOwner
              ? "This organization isn't set up yet. Its owner is made on the server with turnpanel setup."
              : ready
                ? "Sign in with your TurnPanel account."
                : "This organization signs in only with TurnPanel, which isn't available right now. Try again in a moment; an admin can look at Health, or run turnpanel signin-link <email> on the server for a one-time link."
          }
        />
        <Rise>
          <div className="flex flex-col gap-4">
            {signedOut && !returned ? (
              <p role="status" className="min-h-6 text-ui text-ink-muted">
                You're signed out.
              </p>
            ) : (
              <p role="alert" className="min-h-6 text-ui text-error-ink">
                {returned}
              </p>
            )}
            {ready ? <SignInWithTurnPanel next={next} words="Continue with TurnPanel" /> : null}
          </div>
        </Rise>
      </OnboardingShell>
    );
  }

  // Personal has no accounts: from another device the only way in is the connected TurnPanel account.
  if (methods.data?.personal === true && methods.data.password !== true) {
    const turnpanel = methods.data.turnpanel;
    return (
      <OnboardingShell
        pageKey="sign-in"
        brand={{ headline: "Welcome back.", text: "Pick up your spaces and jobs where you left them." }}
      >
        <StepHeading
          title="Sign in"
          intro={
            turnpanel
              ? "Use the TurnPanel account connected on the computer TurnPanel runs on."
              : "To use TurnPanel from another device, connect a TurnPanel account on the computer TurnPanel runs on, then sign in here with it."
          }
        />
        <Rise>
          <div className="flex flex-col gap-4">
            <p role="alert" className="min-h-6 text-ui text-error-ink">
              {refused ?? returned}
            </p>
            {turnpanel ? <SignInWithTurnPanel next={safeNext(params.get("next"))} /> : null}
          </div>
        </Rise>
      </OnboardingShell>
    );
  }

  // Named organizations greet people by name, as their invitation did (identity.md section 6).
  const organization = methods.data?.organization;
  // `sign_in_methods` may leave passwords out (identity.md section 3): then only the other ways in are shown.
  const withPassword = methods.data?.password !== false;
  // Only where the organization can send email (identity.md section 6); otherwise there is no reset anywhere.
  const canReset = withPassword && methods.data?.passwordReset === true;
  return (
    <AuthForm
      title={organization ? `Sign in to ${organization}` : "Sign in"}
      logoUrl={methods.data?.logoUrl}
      intro={
        withPassword
          ? "Use the email and password for your TurnPanel account."
          : "This organization doesn't use passwords. Sign in one of these ways."
      }
      fields={
        withPassword
          ? [
              { name: "email", label: "Email", type: "email", autoComplete: "username" },
              {
                name: "password",
                label: "Password",
                type: "password",
                autoComplete: "current-password",
                aside: canReset ? (
                  <Link to="/forgot-password" className="text-ui font-medium text-rail-active underline">
                    Forgot password?
                  </Link>
                ) : undefined,
              },
            ]
          : []
      }
      hideSubmit={!withPassword}
      submitLabel="Sign in"
      pendingLabel="Signing in"
      pending={pending}
      error={error ?? returned ?? null}
      onSubmit={(v) => void submit(v)}
      alternatives={
        (passkeys && methods.data?.passkey !== false) || methods.data?.turnpanel ? (
          <div className="mt-2 flex flex-col gap-3">
            {withPassword ? <p className="text-center text-micro text-ink-subtle">or</p> : null}
            {passkeys && methods.data?.passkey !== false ? (
              <Button variant="tonal" disabled={pending} onClick={() => void withPasskey()}>
                Sign in with a passkey
              </Button>
            ) : null}
            {methods.data?.turnpanel ? <SignInWithTurnPanel next={safeNext(params.get("next"))} /> : null}
          </div>
        ) : null
      }
      // Setup isn't offered here: with no account yet this page sends people to setup by itself, and once there is
      // one, setup is done. Invited people join from their invitation link, which has its own page.
      footer={
        canReset ? (
          <>Never set a password? Use your invitation link, or ask an organization admin for a link.</>
        ) : withPassword ? (
          <>
            Forgot your password, or never set one? Ask an organization admin for a link, or use your
            invitation link.
          </>
        ) : (
          <>Can't sign in? Ask an organization admin for a link, or use your invitation link.</>
        )
      }
    />
  );
}
