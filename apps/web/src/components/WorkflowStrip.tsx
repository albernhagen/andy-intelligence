import { useEffect, useState, type ReactNode } from "react";
import { InlineMarkdown } from "@/components/Markdown";
import { Link } from "@tanstack/react-router";
import type { Workflow, WorkflowAction, WorkflowDo } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { elapsed } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * A workflow strip (AI-536) on the roadmap row, the milestone page and the ticket page: the steps
 * with the current one marked, who acts next, what is running now with its elapsed time and a
 * link to watch it, open questions (required vs optional), Andy's one filled button, and what runs
 * on its own next. Derived by the domain (`workflow.ts`), so MCP `roadmap` and `status` say the same.
 */
export function WorkflowStrip({
  workflow: w,
  compact = false,
  className,
  onDo,
  doing = false,
}: {
  workflow: Workflow;
  /** The roadmap row: steps and the next-step line only, no "Then" line. */
  compact?: boolean;
  className?: string;
  /** Takes the action's step in place (AI-909); without it the button only links. */
  onDo?: (step: WorkflowDo) => void;
  /** The in-place step is running: the button waits. */
  doing?: boolean;
}) {
  const now = useTicking(w.running?.since != null);
  const who =
    w.actor === "andy" ? "Your move" : w.actor === "system" ? "Nothing for you" : "Nothing to do";
  return (
    <section
      aria-label="Workflow"
      data-workflow-actor={w.actor}
      data-workflow-step={w.current}
      className={cn(
        "space-y-2 rounded-md border p-3",
        w.actor === "andy" ? "border-primary/60 bg-primary/5" : "border-border",
        className,
      )}
    >
      <ol className="flex flex-wrap items-center gap-1 text-xs" aria-label="Steps">
        {w.steps.map((s, i) => (
          <li key={s.key} className="flex items-center gap-1">
            {i > 0 && (
              <span aria-hidden className="text-muted-foreground">
                ›
              </span>
            )}
            <span
              aria-current={s.state === "current" ? "step" : undefined}
              className={cn(
                "rounded px-1.5 py-0.5",
                s.state === "current" && "bg-foreground font-medium text-background",
                s.state === "done" && "text-muted-foreground line-through decoration-1",
                s.state === "todo" && "text-muted-foreground",
              )}
            >
              {s.state === "done" ? "✓ " : ""}
              {s.label}
              {/* AI-910: Working names its sub-step under it (Refining, Building, In review…). */}
              {s.detail && (
                <span data-slot="step-detail" className="block text-[11px] font-normal">
                  {s.detail}
                </span>
              )}
            </span>
          </li>
        ))}
      </ol>
      {w.running && (
        <p role="status" className="flex flex-wrap items-center gap-2 text-sm">
          <span aria-hidden className="size-2 animate-pulse rounded-full bg-primary" />
          <span>
            {w.running.label}
            {w.running.since && <> · {elapsed(now.getTime() - Date.parse(w.running.since))}</>}
          </span>
          {w.running.href && (
            <Target href={w.running.href} className={LINK}>
              Watch it
            </Target>
          )}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 text-sm">
          <span className="font-medium">{who}:</span> <InlineMarkdown>{w.headline}</InlineMarkdown>
          {w.questions && (
            <span className="ml-2 inline-flex gap-1 align-middle text-xs">
              {w.questions.required > 0 && (
                <span className="rounded bg-attention/20 px-1.5 py-0.5 font-medium">
                  {w.questions.required} required
                </span>
              )}
              {w.questions.optional > 0 && (
                <span className="rounded bg-muted px-1.5 py-0.5">
                  {w.questions.optional} optional
                </span>
              )}
            </span>
          )}
        </p>
        {w.action && (
          <Action action={w.action} size={compact ? "sm" : "default"} onDo={onDo} doing={doing} />
        )}
      </div>
      {!compact && w.next && (
        <p className="text-sm text-muted-foreground">
          <span className="font-medium">Then:</span> <InlineMarkdown>{w.next}</InlineMarkdown>
        </p>
      )}
    </section>
  );
}

/** Andy's one filled button: it takes its step in place when it has one and `onDo` is given. */
function Action({
  action,
  size,
  onDo,
  doing,
}: {
  action: WorkflowAction;
  size: "sm" | "default";
  onDo?: ((step: WorkflowDo) => void) | undefined;
  doing: boolean;
}) {
  const step = action.do;
  if (step && onDo) {
    return (
      <Button size={size} disabled={doing} onClick={() => onDo(step)}>
        {action.label}
      </Button>
    );
  }
  return (
    <Button asChild size={size}>
      <Target href={action.href}>{action.label}</Target>
    </Button>
  );
}

/** A web path (with an optional `#section`) through the router, or an https URL in a new tab. */
function Target({
  href,
  className,
  children,
  ...rest
}: {
  href: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  if (href.startsWith("https://")) {
    return (
      <a href={href} target="_blank" rel="noreferrer" className={className} {...rest}>
        {children}
      </a>
    );
  }
  const [to, hash] = href.split("#");
  return (
    // Cast: the router reads an undefined path or hash as none; only its types refuse undefined.
    <Link to={to as string} hash={hash as string} className={className} {...rest}>
      {children}
    </Link>
  );
}

/** The current time, every second while `on` (the elapsed time ticks without a refetch). */
function useTicking(on: boolean): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, [on]);
  return now;
}

const LINK =
  "inline-flex min-h-11 items-center underline sm:min-h-0 focus-visible:outline-2 focus-visible:outline-ring";
