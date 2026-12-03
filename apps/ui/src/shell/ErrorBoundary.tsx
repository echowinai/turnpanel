import { Component, type ErrorInfo, type ReactNode } from "react";
import { useRouteError } from "react-router";
import { Button } from "../design/button";

/**
 * What a crash shows instead of a blank screen (v1's ErrorBoundary): what failed, the stack, and a way back.
 * The frame stays out of it so a broken page can't also break the way out.
 */
export function CrashScreen({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="fixed inset-0 flex items-center justify-center overflow-auto bg-frame p-6 sm:p-12"
    >
      <div className="w-full max-w-2xl rounded-lg bg-sheet p-6 text-ink">
        <h1 className="font-display text-h3 font-semibold text-error-ink">TurnPanel hit an error</h1>
        <p className="mt-2 text-ui text-ink-muted">
          Something failed while drawing this page. Your work on the server is safe. Try again, or reload the
          page; if it keeps happening, copy the details below into an issue.
        </p>
        <p className="mt-4 break-words rounded-sm bg-[color-mix(in_oklab,var(--color-error)_12%,var(--color-sheet))] p-3 font-mono text-micro">
          <strong>{error.name}:</strong> {error.message}
        </p>
        {error.stack ? (
          <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap rounded-sm bg-well p-3 font-mono text-micro">
            {error.stack}
          </pre>
        ) : null}
        <div className="mt-4 flex gap-2">
          {onRetry ? (
            <Button variant="primary" onClick={onRetry}>
              Try again
            </Button>
          ) : null}
          <Button onClick={() => window.location.reload()}>Reload</Button>
        </div>
      </div>
    </div>
  );
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <CrashScreen error={error} onRetry={() => this.setState({ error: null })} />;
  }
}

/** The router's `errorElement`: the same screen for an error a route threw. */
export function RouteError() {
  const thrown = useRouteError();
  const error = thrown instanceof Error ? thrown : new Error(String(thrown));
  return <CrashScreen error={error} />;
}
