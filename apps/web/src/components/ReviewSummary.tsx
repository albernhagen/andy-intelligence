import { Link } from "@tanstack/react-router";
import type {
  SystemReviewHealth,
  SystemReviewSummary,
  SystemReviewSummaryGrowth,
} from "@andy/contracts";
import { Markdown } from "@/components/Markdown";
import { Badge } from "@/components/ui/badge";
import { dateOnly } from "@/lib/format";

/**
 * The weekly "state of the system" summary (AI-593) at the top of a project's Reviews page: the
 * latest one in full (health, headline, overview, what changed, the top risks linking to their
 * findings below, recommended next tickets), earlier weeks folded underneath. Model text: rendered
 * through the shared safe markdown renderer; every link is built by the system.
 */

export const SUMMARY_ANCHOR = "summary";

const HEALTH: Record<
  SystemReviewHealth,
  { label: string; variant: "success" | "attention" | "danger" }
> = {
  good: { label: "Good", variant: "success" },
  watch: { label: "Watch", variant: "attention" },
  poor: { label: "Poor", variant: "danger" },
};

const SEVERITY = {
  low: "default",
  medium: "attention",
  high: "danger",
  critical: "danger",
} as const;

export function HealthBadge({ health }: { health: SystemReviewHealth | null }) {
  if (!health) return null;
  return <Badge variant={HEALTH[health].variant}>{HEALTH[health].label}</Badge>;
}

export function WeeklySummary({
  projectId,
  summaries,
}: {
  projectId: string;
  summaries: readonly SystemReviewSummary[];
}) {
  const [latest, ...earlier] = summaries;
  return (
    <section
      id={SUMMARY_ANCHOR}
      aria-labelledby={`${SUMMARY_ANCHOR}-title`}
      className="scroll-mt-16 space-y-3 rounded-md border p-3"
      data-summary-week={latest?.week ?? "none"}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${SUMMARY_ANCHOR}-title`} className="heading-section">
          State of the system
        </h3>
        {latest && <HealthBadge health={latest.health} />}
        {latest && (
          <span className="text-xs text-muted-foreground">
            Week of {latest.week}
            {latest.writtenAt ? ` · written ${dateOnly(latest.writtenAt)}` : ""}
          </span>
        )}
      </div>
      {!latest ? (
        <p className="text-sm text-muted-foreground">
          No weekly summary yet. One is written each week once this project's weekly reviews have
          landed.
        </p>
      ) : (
        <>
          <SummaryBody projectId={projectId} summary={latest} />
          {earlier.length > 0 && (
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                Earlier summaries ({earlier.length})
              </summary>
              <ul className="mt-2 space-y-3">
                {earlier.map((s) => (
                  <li
                    key={s.week}
                    className="space-y-2 rounded-md bg-raised p-2"
                    data-summary-week={s.week}
                  >
                    <p className="flex flex-wrap items-center gap-2 text-xs">
                      <HealthBadge health={s.health} />
                      <span className="text-muted-foreground">Week of {s.week}</span>
                    </p>
                    <SummaryBody projectId={projectId} summary={s} />
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}

/** Whole cents; under a cent reads "under $0.01", never "$0.00". */
function usd(micro: number): string {
  if (micro > 0 && micro < 10_000) return "under $0.01";
  return `$${(Math.floor(micro / 10_000) / 100).toFixed(2)}`;
}

/**
 * AI-1361: "What you can do now" or "How it's built": model lines, each followed by the week's
 * PRs it rests on (links the system built from release notes, never the model's).
 */
function GrowthList({
  title,
  lines,
}: {
  title: string;
  lines: readonly SystemReviewSummaryGrowth[];
}) {
  if (lines.length === 0) return null;
  return (
    <div>
      <h4 className="heading-group">{title}</h4>
      <ul className="list-disc space-y-1 pl-5" aria-label={title}>
        {lines.map((l, i) => (
          <li key={i}>
            {l.text}
            {l.links.length > 0 && (
              <span className="text-muted-foreground">
                {" · "}
                {l.links.map((k, j) => (
                  <span key={k.prNumber}>
                    {j > 0 && ", "}
                    <a
                      href={k.href}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="underline underline-offset-2"
                    >
                      PR #{k.prNumber}
                    </a>
                  </span>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SummaryBody({ projectId, summary }: { projectId: string; summary: SystemReviewSummary }) {
  const cost = summary.cost;
  return (
    <div className="space-y-2 text-sm">
      {summary.headline && <p className="font-medium">{summary.headline}</p>}
      <GrowthList title="What you can do now" lines={summary.product} />
      <GrowthList title="How it's built" lines={summary.architecture} />
      {cost && (
        <p className="text-xs text-muted-foreground" data-summary-cost>
          Model calls: {usd(cost.weekMicroUsd)} this week so far, {usd(cost.monthMicroUsd)} in{" "}
          {cost.month} so far
        </p>
      )}
      {summary.overview && (
        <Markdown className="text-sm text-muted-foreground">{summary.overview}</Markdown>
      )}
      {summary.changed.length > 0 && (
        <div>
          <h4 className="heading-group">Since last week</h4>
          <ul className="list-disc pl-5 text-sm">
            {summary.changed.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {summary.risks.length > 0 && (
        <div>
          <h4 className="heading-group">Top risks</h4>
          <ol className="list-decimal space-y-1 pl-5" aria-label="Top risks">
            {summary.risks.map((r) => (
              <li key={`${r.runId}-${r.findingId}`}>
                <Badge variant={SEVERITY[r.severity]}>{r.severity}</Badge>{" "}
                <Link
                  to="/p/$projectId/insights"
                  params={{ projectId }}
                  hash={r.href.split("#")[1] ?? ""}
                  className="underline underline-offset-2"
                >
                  {r.title}
                </Link>
                {r.why && <span className="text-muted-foreground"> · {r.why}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
      {summary.nextTickets.length > 0 && (
        <div>
          <h4 className="heading-group">Recommended next tickets</h4>
          <ul className="list-disc pl-5">
            {summary.nextTickets.map((t, i) => (
              <li key={i}>
                <span className="font-medium">{t.title}</span>
                {t.why && <span className="text-muted-foreground"> · {t.why}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
