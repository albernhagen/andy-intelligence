import { useState, type ComponentProps, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { errorText } from "@/lib/api";

/**
 * The parts of a TanStack `useMutation` result the button reads and runs. Any hook's result fits,
 * whatever its variables, data or context.
 */
export interface ButtonMutation<TData, TVariables> {
  mutate: (
    variables: TVariables,
    options?: { onSuccess?: (data: TData) => void; onError?: (error: Error) => void },
  ) => void;
  isPending: boolean;
  isSuccess: boolean;
  error: Error | null;
  data: TData | undefined;
}

type ActionButtonProps<TData, TVariables> = Omit<
  ComponentProps<typeof Button>,
  "onClick" | "children" | "asChild"
> & {
  mutation: ButtonMutation<TData, TVariables>;
  /** The label while idle. */
  children: ReactNode;
  /** The label while the write is in flight, e.g. "Saving…". */
  pending: string;
  /**
   * The line after the write succeeds: text, or text made from the API's answer. `false` only
   * where the click's result already shows itself (the control goes away, or the screen has its
   * own result line).
   */
  done: ReactNode | ((data: TData) => ReactNode) | false;
  /** `false` only where the screen already shows this write's error next to the button. */
  showError?: boolean | undefined;
  /** Runs after a success, e.g. to close a form. */
  onDone?: ((data: TData) => void) | undefined;
  /** Runs after a failure, e.g. to fall back to a local draft. The error still shows. */
  onFailed?: ((error: Error) => void) | undefined;
} & (undefined extends TVariables ? { variables?: TVariables } : { variables: TVariables });

/**
 * The one button that starts a write (AI-447): it always shows the write's state where Andy
 * clicked. In flight: the `pending` label, disabled. Done: the `done` line. Failed: the API's
 * error in red beside the button. Several buttons may share one mutation: only the one that started
 * the latest run shows its result, and all are disabled while it runs.
 *
 * Renders the button and its status line as siblings, so it sits in the parent's own layout.
 *
 * In a form, give it `type="submit"` and make the form's `onSubmit` only call `preventDefault()`:
 * Enter in a field clicks the form's first submit button, so the write still starts here (AI-1128).
 */
export function ActionButton<TData, TVariables>({
  mutation,
  children,
  pending,
  done,
  showError = true,
  onDone,
  onFailed,
  variables,
  disabled,
  type = "button",
  ...button
}: ActionButtonProps<TData, TVariables>) {
  const [run, setRun] = useState<symbol | null>(null);
  const clicked = run !== null && isLatestRun(mutation, run);
  const busy = clicked && mutation.isPending;
  const mine = clicked && !mutation.isPending;
  const error = mine && showError ? errorLine(mutation) : null;
  const success = mine ? doneLine(mutation, done) : null;
  return (
    <>
      <Button
        {...button}
        type={type}
        disabled={(disabled ?? false) || mutation.isPending}
        aria-busy={busy || undefined}
        onClick={() => {
          const token = Symbol("run");
          // eslint-disable-next-line no-restricted-syntax -- ActionButton's own run: it keys the latest run by the mutation's function
          latestRun.set(mutation.mutate, token);
          setRun(token);
          start(mutation, variables as TVariables, { onDone, onFailed });
        }}
      >
        {busy ? pending : children}
      </Button>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
      {success != null && (
        <span role="status" className="text-xs text-muted-foreground">
          {success}
        </span>
      )}
    </>
  );
}

/**
 * The latest run started on each mutation, keyed by its `mutate` (stable for one `useMutation`),
 * so that when buttons share a mutation only the one that started the current run shows its
 * state; an earlier click's result clears when another button starts a write.
 */
const latestRun = new WeakMap<object, symbol>();

/** Whether this button's run is the mutation's latest. An unknown `mutate` counts as its own. */
function isLatestRun<TData, TVariables>(
  mutation: ButtonMutation<TData, TVariables>,
  run: symbol,
): boolean {
  const latest = latestRun.get(mutation.mutate);
  return latest === undefined || latest === run;
}

/** Starts the write: the one place a click starts one. Options go only with a callback. */
function start<TData, TVariables>(
  mutation: ButtonMutation<TData, TVariables>,
  variables: TVariables,
  {
    onDone,
    onFailed,
  }: {
    onDone: ((data: TData) => void) | undefined;
    onFailed: ((error: Error) => void) | undefined;
  },
) {
  if (!onDone && !onFailed) {
    mutation.mutate(variables);
    return;
  }
  mutation.mutate(variables, {
    ...(onDone && { onSuccess: (data: TData) => onDone(data) }),
    ...(onFailed && { onError: (error: Error) => onFailed(error) }),
  });
}

/** The API's error for a failed write, or none. */
function errorLine<TData, TVariables>(mutation: ButtonMutation<TData, TVariables>): string | null {
  return mutation.error ? errorText(mutation.error) : null;
}

/** The done line for a settled write: none unless it succeeded and the button has one. */
function doneLine<TData, TVariables>(
  mutation: ButtonMutation<TData, TVariables>,
  done: ReactNode | ((data: TData) => ReactNode) | false,
): ReactNode {
  if (!mutation.isSuccess || done === false) return null;
  return typeof done === "function" ? done(mutation.data as TData) : done;
}
