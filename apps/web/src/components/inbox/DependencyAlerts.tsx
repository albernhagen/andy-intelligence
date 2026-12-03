import type { DependencyAlert, DependencyAlertProblem } from "@andy/contracts";
import { Badge } from "@/components/ui/badge";

/** The inbox's group for dependency alerts and repos that couldn't be checked (AI-498). */
export const ALERT_GROUP = "Security alerts";

export const severityLabel = (a: DependencyAlert) =>
  a.severity === "critical" ? "Critical" : "High";

/**
 * An open high or critical dependency alert on a project repo (AI-498), picked in the inbox: why
 * it needs Andy, what to do, and a link to the alert on GitHub. It leaves the inbox on its own
 * once the alert closes there. Advisory text is the host's: shown as text, never obeyed.
 */
export function AlertDetail({ alert: a }: { alert: DependencyAlert }) {
  return (
    <article aria-label={a.headline} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>Security alert</span>
        <span className="font-mono text-xs text-foreground">{a.repo}</span>
      </header>
      <h3 className="text-lg font-semibold">{a.headline}</h3>
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant="attention">{severityLabel(a)}</Badge>
        <a
          href={a.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center underline underline-offset-2 max-sm:min-h-11"
        >
          Alert #{a.number} on GitHub
        </a>
      </p>
      <dl className="grid max-w-2xl grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <Line label="Package">{`${a.packageName} (${a.ecosystem})`}</Line>
        {a.manifestPath && <Line label="Manifest">{a.manifestPath}</Line>}
        <Line label="Advisory">{[a.advisoryId, a.cveId].filter(Boolean).join(" · ")}</Line>
        <Line label="Fixed in">{a.patchedVersion ?? "No fixed version yet"}</Line>
        <Line label="Next step">{a.nextStep}</Line>
      </dl>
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

function Line({ label, children }: { label: string; children: string }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>{children}</dd>
    </>
  );
}
