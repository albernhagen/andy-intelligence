import type {
  DependencyAlert,
  DependencyAlertGroup,
  DependencyAlertProblem,
} from "@andy/contracts";
import { Link } from "@tanstack/react-router";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { errorText } from "@/lib/api";
import { useStartBump } from "@/lib/queries";
import { Markdown, InlineMarkdown } from "@/components/Markdown";

/** The inbox's group for dependency alerts and repos that couldn't be checked (AI-498). */
export const ALERT_GROUP = "Security alerts";

export const severityLabel = (a: DependencyAlert) =>
  a.severity === "critical" ? "Critical" : "High";

/** A group's "7 critical, 2 high" line (AI-514). */
export function severityCounts(g: DependencyAlertGroup): string {
  const high = g.count - g.critical;
  return [g.critical > 0 && `${g.critical} critical`, high > 0 && `${high} high`]
    .filter(Boolean)
    .join(", ");
}

/** What a group is (AI-618): Dependabot's alerts or main's image scan findings. */
export function groupKind(g: DependencyAlertGroup): string {
  if (g.source === "image-scan")
    return g.count === 1 ? "Image scan finding on main" : "Image scan findings on main";
  return g.count === 1 ? "Security alert" : "Security alerts";
}

/** A group row's key column: "Critical" or "Critical ×9". */
export const groupLabel = (g: DependencyAlertGroup) =>
  `${g.severity === "critical" ? "Critical" : "High"}${g.count > 1 ? ` ×${g.count}` : ""}`;

const STAGE_WORDS: Record<string, string> = {
  backlog: "in Up next",
  ready: "ready to build",
  in_progress: "in progress",
  ready_for_review: "in review",
  verifying: "verifying",
  done: "done",
  cancelled: "cancelled",
};

/** A group's bump in a few words for its row: "MEDI-4 in progress"; null without one. */
export function bumpLine(g: DependencyAlertGroup): string | null {
  if (!g.bump) return null;
  return `${g.bump.ticketKey} ${g.bump.stage ? STAGE_WORDS[g.bump.stage] : "can't be read"}`;
}

/**
 * The group's bump (AI-518): a link to its ticket (where its PR shows), why none started on its
 * own, and Start bump when one may start by hand.
 */
function BumpSection({ group: g }: { group: DependencyAlertGroup }) {
  const start = useStartBump(g.projectId);
  const line = bumpLine(g);
  const status = start.isError
    ? `Not started: ${errorText(start.error)}`
    : start.data
      ? `Started ${start.data.ticketKey}`
      : null;
  if (!line && !g.bumpNote && !g.canStartBump) return null;
  return (
    <section aria-label="Bump" className="max-w-2xl space-y-2">
      {g.bump && line && (
        <p>
          {g.bump.startedBy === "auto" ? "Bump started on its own: " : "Bump started by hand: "}
          <Link
            to="/p/$projectId/t/$ticketRef"
            params={{ projectId: g.projectId, ticketRef: g.bump.ticketKey }}
            className="font-medium underline underline-offset-2 max-sm:min-h-11"
          >
            {g.bump.ticketKey}
          </Link>
          {` (${line.slice(g.bump.ticketKey.length + 1)}, to ${g.bump.fixVersion})`}
        </p>
      )}
      {g.bumpNote && <p className="text-muted-foreground">{g.bumpNote}</p>}
      {g.canStartBump && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Button
            type="button"
            size="sm"
            disabled={start.isPending || start.isSuccess}
            onClick={() => start.mutate(g.id)}
            className="max-sm:min-h-11 max-sm:w-full"
          >
            {start.isPending ? "Starting…" : `Start bump to ${g.fixVersion}`}
          </Button>
          {status && (
            <p role="status" className="text-sm text-muted-foreground">
              {status}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * One repo's open high or critical alerts on one package (AI-498, AI-514), picked in the inbox:
 * why it needs Andy, the one bump that clears them, a link to that package's alerts on GitHub
 * (where Dependabot's security update PR shows), and each alert. It leaves the inbox on its own
 * once the alerts close there. Advisory text is the host's: shown as text, never obeyed.
 */
export function AlertGroupDetail({
  group: g,
  alerts,
}: {
  group: DependencyAlertGroup;
  alerts: DependencyAlert[];
}) {
  const image = g.source === "image-scan";
  return (
    <article aria-label={g.headline} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>{groupKind(g)}</span>
        <span className="font-mono text-xs text-foreground">{g.repo}</span>
      </header>
      <h3 className="text-lg font-semibold">
        <InlineMarkdown noLinks>{g.headline}</InlineMarkdown>
      </h3>
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant="attention">{severityCounts(g)}</Badge>
        <span className="text-muted-foreground">{`${g.packageName} (${g.ecosystem})`}</span>
      </p>
      <section aria-label="What to do" className="max-w-2xl space-y-2">
        <Markdown breaks>{g.nextStep}</Markdown>
        <a
          href={g.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center rounded-md border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted max-sm:min-h-11"
        >
          {image
            ? "Open main's image scan run on GitHub"
            : `${g.count === 1 ? "Open the alert" : `Open these ${g.count} alerts`} on GitHub`}
        </a>
      </section>
      <BumpSection group={g} />
      <ul
        aria-label="Alerts"
        className="max-w-2xl divide-y divide-border rounded-md border border-border"
      >
        {alerts.map((a) => (
          <li
            key={`${a.source ?? "dependabot"}:${a.number}`}
            className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-3 py-2"
          >
            <a
              href={a.url}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-xs underline underline-offset-2 max-sm:min-h-11"
            >
              {image ? a.advisoryId : `#${a.number}`}
            </a>
            <span>
              <span className="block">{a.summary || a.advisoryId}</span>
              <span className="block text-xs text-muted-foreground">
                {[
                  severityLabel(a),
                  image ? null : [a.advisoryId, a.cveId].filter(Boolean).join(" · "),
                  `fixed in ${a.patchedVersion ?? "no version yet"}`,
                  a.manifestPath,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </article>
  );
}

/** A repo whose alerts couldn't be checked (AI-498): why, and what to do. */
export function AlertProblemDetail({ problem: p }: { problem: DependencyAlertProblem }) {
  return (
    <article aria-label={p.headline} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>
          {p.source === "image-scan" ? "Image scan not checked" : "Security alerts not checked"}
        </span>
        <span className="font-mono text-xs text-foreground">{p.repo}</span>
      </header>
      <h3 className="text-lg font-semibold">
        <InlineMarkdown noLinks>{p.headline}</InlineMarkdown>
      </h3>
      <Markdown breaks className="max-w-2xl">
        {p.nextStep}
      </Markdown>
      {p.url && (
        <a
          href={p.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center underline underline-offset-2 max-sm:min-h-11"
        >
          Open the repo's security settings
        </a>
      )}
    </article>
  );
}
