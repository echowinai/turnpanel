import { type FormEvent, type ReactNode, useId } from "react";
import { Button, field } from "../design/button";
import { OnboardingShell, Rise, StepFooter, StepHeading } from "../design/onboarding";
import { OrgLogo } from "../design/org-logo";

export interface FieldSpec {
  name: string;
  label: string;
  type: "text" | "email" | "password";
  autoComplete: string;
  minLength?: number;
  /** A link beside the label, such as Forgot password? */
  aside?: ReactNode;
  defaultValue?: string;
}

/** The form shared by sign-in and the password link: the same calm shell as setup, one primary action, errors in a reserved line. */
export function AuthForm({
  title,
  intro,
  fields,
  submitLabel,
  pendingLabel,
  pending,
  error,
  onSubmit,
  footer,
  alternatives,
  hideSubmit = false,
  logoUrl,
  notice,
  secondaryAction,
}: {
  title: string;
  intro: string;
  fields: readonly FieldSpec[];
  submitLabel: string;
  pendingLabel: string;
  pending: boolean;
  error: string | null;
  onSubmit: (values: Record<string, string>) => void;
  footer: ReactNode;
  /** Other ways in, under the form (Sign in with TurnPanel). */
  alternatives?: ReactNode;
  /** No primary action, for a page that has nothing to submit (an invitation that can't be used). */
  hideSubmit?: boolean;
  /** The organization's logo, above the title (screens.md section 7). */
  logoUrl?: string | null | undefined;
  /** What just happened (a link sent, a link that can't be used), above the form. */
  notice?: ReactNode;
  /** A second action beside the primary one, such as Send another link. */
  secondaryAction?: ReactNode;
}) {
  const id = useId();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    onSubmit(Object.fromEntries(fields.map((f) => [f.name, String(data.get(f.name) ?? "")])));
  };
  return (
    <OnboardingShell
      pageKey={title}
      brand={{ headline: "Welcome back.", text: "Pick up your spaces and jobs where you left them." }}
    >
      {logoUrl ? (
        <Rise>
          <OrgLogo url={logoUrl} size={48} className="mb-1 rounded-md" />
        </Rise>
      ) : null}
      <StepHeading title={title} intro={intro} />
      {notice ? <Rise>{notice}</Rise> : null}
      <Rise>
        <form
          id={`${id}-form`}
          onSubmit={submit}
          className="flex flex-col gap-4"
          aria-describedby={`${id}-error`}
        >
          {fields.map((f) => (
            <div key={f.name} className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-3">
                <label htmlFor={`${id}-${f.name}`} className="text-ui font-medium text-ink-muted">
                  {f.label}
                </label>
                {f.aside}
              </div>
              <input
                id={`${id}-${f.name}`}
                name={f.name}
                type={f.type}
                required
                minLength={f.minLength}
                autoComplete={f.autoComplete}
                defaultValue={f.defaultValue}
                className={field}
              />
            </div>
          ))}
          {/* Reserved line: the error appears without moving the button. */}
          <p id={`${id}-error`} role="alert" className="min-h-10 text-ui text-error-ink">
            {error}
          </p>
        </form>
        {alternatives}
      </Rise>
      <StepFooter
        secondary={<span className="px-2 text-ui text-ink-muted">{footer}</span>}
        primary={
          hideSubmit && !secondaryAction ? null : (
            <div className="flex flex-col-reverse gap-2 sm:flex-row [&>*]:max-sm:w-full">
              {secondaryAction}
              {hideSubmit ? null : (
                <Button type="submit" form={`${id}-form`} variant="primary" disabled={pending}>
                  {pending ? pendingLabel : submitLabel}
                </Button>
              )}
            </div>
          )
        }
      />
    </OnboardingShell>
  );
}
