import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { Button } from "../design/button";
import { OutcomeBlock } from "../design/onboarding";
import { AuthForm } from "./AuthPage";
import { useSignInMethods } from "./turnpanel";

/** The words the server answers every request with; shown until it answers, and if it says nothing. */
const SENT =
  "If an account uses that email, a link to reset its password is on its way. It works once and expires in 30 minutes.";

export const backToSignIn = (
  <Link to="/sign-in" className="font-medium text-rail-active underline">
    Back to sign in
  </Link>
);

/**
 * Forgot password (identity.md section 6, screens.md section 7): the person gives their email and gets a reset link.
 * Offered only where the organization can send email; the answer is the same whether or not the email has an account.
 */
export function ForgotPassword() {
  const api = useApi();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const methods = useSignInMethods();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ email: string; message: string } | null>(null);

  if (methods.isPending) return null;
  const organization = methods.data?.organization;
  const logoUrl = methods.data?.logoUrl;

  if (methods.data?.passwordReset !== true)
    return (
      <AuthForm
        title="Reset your password"
        logoUrl={logoUrl}
        intro="This organization can't send email, so passwords aren't reset from here. Ask an organization admin for a link to set a new one."
        fields={[]}
        hideSubmit
        submitLabel=""
        pendingLabel=""
        pending={false}
        error={null}
        onSubmit={() => undefined}
        footer={backToSignIn}
      />
    );

  if (sent)
    return (
      <AuthForm
        title="Check your email"
        logoUrl={logoUrl}
        intro={`We sent the link to ${sent.email} if it belongs to an account${organization ? ` in ${organization}` : ""}.`}
        notice={
          <OutcomeBlock tone="success" title="Reset link sent">
            {sent.message} If it doesn't arrive in a few minutes, check your spam folder.
          </OutcomeBlock>
        }
        fields={[]}
        submitLabel="Back to sign in"
        pendingLabel="Back to sign in"
        pending={false}
        error={null}
        onSubmit={() => navigate("/sign-in")}
        secondaryAction={
          <Button variant="ghost" onClick={() => setSent(null)}>
            Use a different email
          </Button>
        }
        footer={null}
      />
    );

  return (
    <AuthForm
      title="Forgot your password?"
      logoUrl={logoUrl}
      intro="Enter the email you sign in with and we'll send you a link to choose a new password."
      fields={[
        {
          name: "email",
          label: "Email",
          type: "email",
          autoComplete: "username",
          defaultValue: params.get("email") ?? "",
        },
      ]}
      submitLabel="Send reset link"
      pendingLabel="Sending"
      pending={pending}
      error={error}
      onSubmit={(v) => {
        const email = (v.email ?? "").trim();
        setPending(true);
        setError(null);
        api
          .postJson<{ message?: string }>("/api/v1/password-reset/request", { email })
          .then((res) => setSent({ email, message: res?.message ?? SENT }))
          .catch((e: unknown) =>
            setError(e instanceof Error ? e.message : "The link wasn't sent. Try again in a moment."),
          )
          .finally(() => setPending(false));
      }}
      footer={backToSignIn}
    />
  );
}
