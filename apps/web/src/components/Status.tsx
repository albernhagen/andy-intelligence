import { Button } from "@/components/ui/button";
import { ApiError, errorText } from "@/lib/api";

export function Loading() {
  return <p className="text-muted-foreground">Loading…</p>;
}

/**
 * Errors are shown, never swallowed, so a broken call is visible on screen. The API's message
 * when it sent one; else a sentence naming `what` couldn't be read, with the status (AI-332).
 * `onRetry` adds a Retry button (reads; a failed save is retried by saving again).
 *
 * Each new failure shows its words as a new line that enters (AI-613): a save refused twice with the same
 * words would otherwise leave the screen exactly as it was, so the second click looked like it did
 * nothing (and the toast net, seeing the words already shown, stays quiet too).
 */
export function QueryError({
  error,
  what,
  onRetry,
}: {
  error: unknown;
  /** What the failed read was for, e.g. "the GitHub connection". */
  what?: string;
  onRetry?: () => void;
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      {/* Only the words re-enter: Retry stays the same button, so it keeps focus. */}
      <p key={failureId(error)} className="animate-enter">
        {queryErrorText(error, what)}
      </p>
      {onRetry && (
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

const failureIds = new WeakMap<object, number>();
let lastFailureId = 0;

/** A number per error object: React Query makes a new one for every failed attempt. */
function failureId(error: unknown): number {
  if (typeof error !== "object" || error === null) return 0;
  let id = failureIds.get(error);
  if (id === undefined) failureIds.set(error, (id = ++lastFailureId));
  return id;
}

/** The line `QueryError` shows. */
export function queryErrorText(error: unknown, what?: string): string {
  if (error instanceof ApiError && !error.fromApi) {
    return what
      ? `Couldn't read ${what} (${error.status}).`
      : `The request failed (${error.status}) without saying why.`;
  }
  return errorText(error);
}
