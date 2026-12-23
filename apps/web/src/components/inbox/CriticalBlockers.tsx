import type { CriticalBlocker } from "@andy/contracts";
import { ClearQuotaIdle } from "@/components/ClearQuotaIdle";
import { Badge } from "@/components/ui/badge";

const BLOCKER_LABELS: Record<CriticalBlocker["cause"], string> = {
  main_red: "Red main",
  quota_paused: "Quota",
  github_limited: "GitHub limit",
  project_stalled: "Stalled",
};

/** A blocker row's key column (AI-901): what kind of halt it is. */
export const blockerLabel = (b: CriticalBlocker) => BLOCKER_LABELS[b.cause];

const linkCls =
  "inline-flex items-center rounded-md border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted max-sm:min-h-11";

/**
 * One halting blocker picked in the inbox (AI-901, ADR-0299): what is blocked, why it stops all
 * work, the facts, and the one place it is settled: a red default branch's checks on GitHub, or
 * the quota's clear. Check names come from the code host: shown as text.
 */
export function BlockerDetail({ blocker: b }: { blocker: CriticalBlocker }) {
  const external = b.href.startsWith("https://");
  return (
    <article aria-label={b.title} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <Badge variant="danger">Blocking all work</Badge>
        {b.since && <span>since {new Date(b.since).toLocaleString()}</span>}
      </header>
      <h3 className="text-lg font-semibold">{b.title}</h3>
      <p className="max-w-2xl">{b.why}</p>
      {b.detail && <p className="max-w-2xl text-muted-foreground">{b.detail}</p>}
      <section aria-label="What to do" className="flex flex-wrap items-center gap-2">
        {b.cause === "quota_paused" ? (
          <ClearQuotaIdle />
        ) : (
          <a
            href={b.href}
            {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
            className={linkCls}
          >
            {b.linkLabel}
          </a>
        )}
      </section>
    </article>
  );
}
