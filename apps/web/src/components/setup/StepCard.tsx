import { createContext, useContext, type ReactNode } from "react";
import { Kbd } from "@/components/ui/kbd";
import { Button } from "@/components/ui/button";
import type { SetupStepKey } from "@andy/domain";

/**
 * Where the shown card sits among Andy's steps (AI-566: the system's steps are progress lines,
 * not numbered); null hides "Step N of M".
 */
export const StepPosition = createContext<{ n: number; of: number } | null>(null);

/**
 * Direction B's one-step-at-a-time card (AI-373, design review 2026-11-23): where the step is, one
 * question as the heading, its controls, then a footer with a hint and the step's buttons.
 * Cmd+Enter (Ctrl+Enter) presses the card's main button, as its key hint says. The footer sticks to
 * the bottom of the viewport (above the phone's bottom bar), so the step's one primary button stays
 * in view however long the step's content is (AI-534).
 */
export function StepCard({
  step,
  meta,
  title,
  children,
  hint,
  actions,
  onSubmit,
}: {
  step: SetupStepKey;
  /** After "Step N of M": "about 3 minutes". */
  meta?: string;
  title: string;
  children?: ReactNode;
  hint?: ReactNode;
  actions?: ReactNode;
  /** The main button's action, for Cmd+Enter; none when it is disabled. */
  onSubmit?: (() => void) | undefined;
}) {
  const at = useContext(StepPosition);
  const where = [at && at.n > 0 ? `Step ${at.n} of ${at.of}` : null, meta ?? null]
    .filter(Boolean)
    .join(" · ");
  return (
    <section
      aria-labelledby={`step-${step}-title`}
      className="flex min-h-96 flex-col gap-4 rounded-lg border border-border bg-raised p-4 sm:p-6"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && onSubmit) {
          e.preventDefault();
          onSubmit();
        }
      }}
    >
      <div className="space-y-1">
        {where && <p className="text-xs text-muted-foreground">{where}</p>}
        <h2 id={`step-${step}-title`} className="text-lg font-semibold">
          {title}
        </h2>
      </div>
      <div className="flex-1 space-y-3">{children}</div>
      {(hint || actions) && (
        <div
          data-testid="step-actions"
          className="sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 -mx-4 -mb-4 flex flex-wrap items-center justify-between gap-3 rounded-b-lg border-t border-border bg-raised px-4 py-3 sm:bottom-0 sm:-mx-6 sm:-mb-6 sm:px-6"
        >
          <div className="max-w-64 text-xs text-muted-foreground">{hint}</div>
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        </div>
      )}
    </section>
  );
}

/** The card's one main button, with its Cmd+Enter hint. */
export function MainButton({
  children,
  onClick,
  disabled,
  type = "button",
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  return (
    <Button
      type={type}
      className="h-11 sm:h-9"
      disabled={disabled}
      onClick={onClick}
      aria-keyshortcuts="Meta+Enter Control+Enter"
    >
      {children}
      <Kbd>⌘↵</Kbd>
    </Button>
  );
}
