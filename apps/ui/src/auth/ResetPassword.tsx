import { useQuery } from "@tanstack/react-query";
import { ApiError, MIN_PASSWORD_LENGTH } from "@turnpanel/api";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { OutcomeBlock } from "../design/onboarding";
import { AuthForm } from "./AuthPage";
import { backToSignIn } from "./ForgotPassword";
import { useSignInMethods } from "./turnpanel";

const UNUSABLE =
  "This reset link has expired or has already been used. Ask for a new one and use the newest email.";

/** A link that can't be used, as opposed to a problem worth trying again. */
const unusable = (e: unknown): boolean =>
  e instanceof ApiError && (e.code === "forbidden" || e.code === "not_found");

/**
 * Where the emailed reset link leads (identity.md section 6): the token in the address is the credential. The page
 * checks the link first, so an expired or used one says so before anyone types a password; setting the password signs
 * the person in.
 */
export function ResetPassword() {
  const api = useApi();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const token = params.get("token");
  const logoUrl = useSignInMethods().data?.logoUrl;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const check = useQuery({
    queryKey: ["password-reset", "check", token],
    queryFn: ({ signal }) => api.postJson("/api/v1/password-reset/check", { token }, signal),
    enabled: token !== null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  if (done)
    return (
      <AuthForm
        title="Password updated"
        logoUrl={logoUrl}
        intro="Use your new password the next time you sign in."
        notice={
          <OutcomeBlock tone="success" title="You're signed in">
            Any other devices that were signed in have been signed out.
          </OutcomeBlock>
        }
        fields={[]}
        submitLabel="Open TurnPanel"
        pendingLabel="Open TurnPanel"
        pending={false}
        error={null}
        // A fresh page, so everything starts with the new session.
        onSubmit={() => window.location.assign("/")}
        footer={null}
      />
    );

  const reason =
    token === null
      ? "This link is missing its token. Open the link from the email again, or ask for a new one."
      : (refused ?? (check.isError && unusable(check.error) ? check.error.message || UNUSABLE : null));
  if (reason)
    return (
      <AuthForm
        title="This link can't be used"
        logoUrl={logoUrl}
        intro="Reset links work once and only for a short time, so a new one is a click away."
        notice={
          <OutcomeBlock tone="warning" title="Expired or already used">
            {reason}
          </OutcomeBlock>
        }
        fields={[]}
        submitLabel="Request a new link"
        pendingLabel="Request a new link"
        pending={false}
        error={null}
        onSubmit={() => navigate("/forgot-password")}
        footer={backToSignIn}
      />
    );

  if (check.isPending) return null;

  return (
    <AuthForm
      title="Choose a new password"
      logoUrl={logoUrl}
      intro={`Use at least ${MIN_PASSWORD_LENGTH} characters. A few unrelated words are easy to remember and hard to guess.`}
      fields={[
        {
          name: "password",
          label: "New password",
          type: "password",
          autoComplete: "new-password",
          minLength: MIN_PASSWORD_LENGTH,
        },
        {
          name: "confirm",
          label: "Confirm new password",
          type: "password",
          autoComplete: "new-password",
          minLength: MIN_PASSWORD_LENGTH,
        },
      ]}
      submitLabel="Update password"
      pendingLabel="Updating"
      pending={pending}
      error={error ?? (check.isError ? check.error.message : null)}
      onSubmit={(v) => {
        if (v.password !== v.confirm) {
          setError("The two passwords don't match. Type the same one in both boxes.");
          return;
        }
        setPending(true);
        setError(null);
        api
          .postJson("/api/v1/password-reset", { token, password: v.password })
          .then(() => setDone(true))
          .catch((e: unknown) => {
            if (e instanceof ApiError && e.code === "forbidden") setRefused(e.message || UNUSABLE);
            else setError(e instanceof Error ? e.message : "The password wasn't saved. Try again.");
          })
          .finally(() => setPending(false));
      }}
      footer={backToSignIn}
    />
  );
}
