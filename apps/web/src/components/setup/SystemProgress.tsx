import { Check, CircleAlert, ExternalLink, LoaderCircle } from "lucide-react";
import type { OnboardingStep } from "@andy/contracts";
import { cn } from "@/lib/utils";

/**
 * What the system does on its own during setup (AI-566, design AI-552): the GitHub App, the token
 * sync and agent tasks, one line per step with its live status and no buttons. A step not done
 * says what is left or why it can't go on, with a link to where that is fixed.
 */
export function SystemProgress({ steps }: { steps: OnboardingStep[] }) {
  if (steps.length === 0) return null;
  const left = steps.filter((s) => s.status !== "done").length;
  return (
    <section
      aria-labelledby="system-progress-title"
      className="space-y-2 rounded-lg border border-border p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="system-progress-title" className="text-sm font-semibold">
          What the system does
        </h2>
        <p className="text-xs text-muted-foreground">
          {left === 0 ? "All done" : `${left} of ${steps.length} still going`} · read live
        </p>
      </div>
      <ul className="divide-y divide-border text-sm">
        {steps.map((s) => (
          <ProgressLine key={s.key} step={s} />
        ))}
      </ul>
    </section>
  );
}

function ProgressLine({ step }: { step: OnboardingStep }) {
  const done = step.status === "done";
  const unknown = step.status === "unknown";
  // What is left: the first check not done says why (the domain writes it, e.g. a missing grant).
  const why = done ? null : (step.checks.find((c) => c.status !== "done")?.detail ?? null);
  const state = done ? "Done" : unknown ? "Can't tell" : "In progress";
  return (
    <li className="flex items-start gap-2 py-2" aria-label={`${step.label}: ${state}`}>
      <span
        aria-hidden
        className={cn(
          "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full",
          done
            ? "bg-success text-background"
            : unknown
              ? "text-attention"
              : "text-muted-foreground",
        )}
      >
        {done ? (
          <Check className="size-3" />
        ) : unknown ? (
          <CircleAlert className="size-4" />
        ) : (
          <LoaderCircle className="size-4" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span className={done ? "text-muted-foreground" : "font-medium"}>{step.label}</span>
          <span className="text-xs text-muted-foreground">{state}</span>
        </div>
        {why && <p className="text-xs text-muted-foreground">{why}</p>}
        {!done && step.link && (
          <a
            href={step.link.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center gap-1 text-xs text-primary underline-offset-2 hover:underline sm:min-h-0"
          >
            {step.link.label}
            <ExternalLink className="size-3" aria-hidden />
          </a>
        )}
      </div>
    </li>
  );
}
