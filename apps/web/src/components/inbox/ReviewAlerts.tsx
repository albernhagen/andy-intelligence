import type { SystemReviewAlert, SystemReviewType, WeeklyReviewType } from "@andy/contracts";
import { InlineMarkdown, Markdown } from "@/components/Markdown";
import { Link } from "@tanstack/react-router";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { errorText } from "@/lib/api";
import { useRunSystemReview } from "@/lib/queries";

const TYPE_TITLE: Record<SystemReviewType, string> = {
  architecture: "Architecture",
  security: "Security",
  design: "Design",
  product: "Product",
  audit: "Merged PR",
};

const KIND: Record<SystemReviewAlert["kind"], { label: string; variant: "attention" | "danger" }> =
  {
    stale: { label: "Stale", variant: "attention" },
    failed: { label: "Failed", variant: "danger" },
    findings: { label: "Open findings", variant: "danger" },
  };

/** A row's key column: "Stale", "Failed", "Open findings". */
export const reviewAlertLabel = (a: SystemReviewAlert) => KIND[a.kind].label;

/** The Run now button with what it did, for a weekly type (not security). */
export function RunReviewNow({
  projectId,
  type,
  size = "sm",
}: {
  projectId: string;
  type: WeeklyReviewType;
  size?: "sm" | "default";
}) {
  const run = useRunSystemReview(projectId, type);
  const status = run.isError ? `Not started: ${errorText(run.error)}` : (run.data?.message ?? null);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      {/* The status line beside it says what happened, or why not. */}
      <ActionButton
        mutation={run}
        pending="Starting…"
        done={false}
        showError={false}
        size={size}
        disabled={run.isSuccess}
        className="max-sm:min-h-11"
      >
        Run now
      </ActionButton>
      {status && (
        <span role="status" className="text-sm text-muted-foreground">
          {status}
        </span>
      )}
    </span>
  );
}

const linkCls =
  "inline-flex items-center rounded-md border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted max-sm:min-h-11";

/**
 * One review row picked in the inbox (AI-591): why it needs Andy, what to do, Run now for a
 * weekly type (security: its workflow page), the failed task's log, and a link to the type's
 * card on the project's Reviews page. A failure's reason quotes the task: shown as text.
 */
export function ReviewAlertDetail({ alert: a }: { alert: SystemReviewAlert }) {
  const weekly = a.type !== "security" ? a.type : null;
  return (
    <article aria-label={a.headline} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>{TYPE_TITLE[a.type]} review</span>
        <span className="font-mono text-xs text-foreground">{a.projectKey}</span>
        <Badge variant={KIND[a.kind].variant}>{KIND[a.kind].label}</Badge>
      </header>
      <h3 className="text-lg font-semibold">
        <InlineMarkdown>{a.headline}</InlineMarkdown>
      </h3>
      <Markdown breaks className="max-w-2xl">
        {a.reason}
      </Markdown>
      <section aria-label="What to do" className="max-w-2xl space-y-2">
        <p className="font-medium">
          <InlineMarkdown>{a.nextStep}</InlineMarkdown>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {a.runNow && weekly && a.kind !== "findings" && (
            <RunReviewNow projectId={a.projectId} type={weekly} />
          )}
          {!a.runNow && a.start && a.kind !== "findings" && (
            <a
              href={a.start.href}
              {...(a.start.external ? { target: "_blank", rel: "noreferrer" } : {})}
              className={linkCls}
            >
              {a.start.label}
            </a>
          )}
          <Link
            to="/p/$projectId/insights"
            params={{ projectId: a.projectId }}
            hash={`review-${a.type}`}
            className={linkCls}
          >
            {a.kind === "findings" ? "Decide them on the Reviews page" : "Open its Reviews row"}
          </Link>
          {a.failedRunId && (
            <Link
              to="/p/$projectId/runs/$runId"
              params={{ projectId: a.projectId, runId: a.failedRunId }}
              className="inline-flex items-center underline underline-offset-2 max-sm:min-h-11"
            >
              Read the task's log
            </Link>
          )}
        </div>
      </section>
    </article>
  );
}
