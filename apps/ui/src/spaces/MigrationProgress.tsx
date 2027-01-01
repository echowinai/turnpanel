/** Phase numbers describe the workflow. Only measured byte counts are percentages. */
export function MigrationProgress({
  step,
  steps,
  label,
  percent,
}: {
  step: number;
  steps: number;
  label: string;
  percent?: number | undefined;
}) {
  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex items-center justify-between gap-3 text-micro text-ink-muted">
        <span>
          Step {step} of {steps}
        </span>
        {percent !== undefined ? <span className="font-mono">{percent}%</span> : null}
      </div>
      <progress
        aria-label={label}
        className="h-2 w-full overflow-hidden rounded-full accent-primary"
        max={percent === undefined ? steps : 100}
        value={percent ?? step}
      />
    </div>
  );
}
