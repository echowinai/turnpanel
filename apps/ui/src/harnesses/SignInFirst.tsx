/**
 * What stands where the composer would while the person isn't signed in to the harness: one line saying so and
 * the sign-in, with nothing to type into that would only fail.
 */
export function SignInFirst({
  harnessLabel,
  where,
  action,
}: {
  harnessLabel: string;
  /** "in this space" or "in every space", from `accountWhere`. */
  where: string;
  action: React.ReactNode;
}) {
  return (
    <section
      aria-label={`Sign in to ${harnessLabel}`}
      className="flex flex-col items-start gap-3 rounded-md bg-well px-5 py-5 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <p className="font-display text-h3 font-semibold text-ink">You're not signed in to {harnessLabel}</p>
        <p className="text-ui text-ink-muted">Sign in once and it works {where}.</p>
      </div>
      {action}
    </section>
  );
}
