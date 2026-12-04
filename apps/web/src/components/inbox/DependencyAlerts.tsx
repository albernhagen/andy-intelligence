import type {
  DependencyAlert,
  DependencyAlertGroup,
  DependencyAlertProblem,
} from "@andy/contracts";
import { Badge } from "@/components/ui/badge";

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

/** A group row's key column: "Critical" or "Critical ×9". */
export const groupLabel = (g: DependencyAlertGroup) =>
  `${g.severity === "critical" ? "Critical" : "High"}${g.count > 1 ? ` ×${g.count}` : ""}`;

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
  return (
    <article aria-label={g.headline} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>{g.count === 1 ? "Security alert" : "Security alerts"}</span>
        <span className="font-mono text-xs text-foreground">{g.repo}</span>
      </header>
      <h3 className="text-lg font-semibold">{g.headline}</h3>
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant="attention">{severityCounts(g)}</Badge>
        <span className="text-muted-foreground">{`${g.packageName} (${g.ecosystem})`}</span>
      </p>
      <section aria-label="What to do" className="max-w-2xl space-y-2">
        <p>{g.nextStep}</p>
        <a
          href={g.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center rounded-md border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted max-sm:min-h-11"
        >
          {g.count === 1 ? "Open the alert" : `Open these ${g.count} alerts`} on GitHub
        </a>
      </section>
      <ul
        aria-label="Alerts"
        className="max-w-2xl divide-y divide-border rounded-md border border-border"
      >
        {alerts.map((a) => (
          <li key={a.url} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-3 py-2">
            <a
              href={a.url}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-xs underline underline-offset-2 max-sm:min-h-11"
            >
              #{a.number}
            </a>
            <span>
              <span className="block">{a.summary || a.advisoryId}</span>
              <span className="block text-xs text-muted-foreground">
                {[
                  severityLabel(a),
                  [a.advisoryId, a.cveId].filter(Boolean).join(" · "),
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
        <span>Security alerts not checked</span>
        <span className="font-mono text-xs text-foreground">{p.repo}</span>
      </header>
      <h3 className="text-lg font-semibold">{p.headline}</h3>
      <p className="max-w-2xl">{p.nextStep}</p>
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
