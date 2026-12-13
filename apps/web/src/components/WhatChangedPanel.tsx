import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { WhatChangedEntry, WhatChangedKind } from "@andy/contracts";
import { safeUrl } from "@/components/Markdown";
import { QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { Segmented } from "@/components/ui/segmented";
import { dateOnly } from "@/lib/format";
import { showsError } from "@/lib/live";
import { useWhatChanged } from "@/lib/queries";
import { defaultSince, entryAnchor, lastLooked, markLooked } from "@/lib/what-changed";

/**
 * What changed (AI-784), first in Insights' State view: since Andy last looked, in two groups,
 * Product and Tech. Each entry is the merged PR's "What changed" with its "How it works" under it
 * and a link to the section it changed. Built from release notes with no model call; the range
 * switches to 7 or 30 days. Opening it moves "last looked" to now for the next visit. Entry text
 * is PR content: rendered as text.
 */

const KIND: Record<WhatChangedKind, string> = {
  feature: "Feature",
  product: "Product",
  decision: "Decision",
  architecture: "Architecture",
  infra: "Infra",
};

type Range = "visit" | 7 | 30;

export const WHAT_CHANGED_ANCHOR = "what-changed";

/** Shown when the read hit its note cap, so the oldest merges in the window are missing. */
export const TRUNCATED = "Older changes in this range are not shown.";

export function WhatChangedPanel({ projectId }: { projectId: string }) {
  // Read once per mount: the window stays put while Andy reads it.
  const [opened] = useState(() => Date.now());
  const [visit] = useState(() => lastLooked(projectId, opened));
  const [range, setRange] = useState<Range>("visit");
  const since = range === "visit" ? visit : defaultSince(opened, range);
  const read = useWhatChanged(projectId, since);
  // Only a read that rendered moves "last looked": a pending or failed one leaves it, so the next
  // visit still lists what Andy never saw.
  const shown = read.isSuccess && !!read.data;
  useEffect(() => {
    if (shown) markLooked(projectId, new Date(opened).toISOString());
  }, [projectId, opened, shown]);
  return (
    <section
      id={WHAT_CHANGED_ANCHOR}
      aria-labelledby={`${WHAT_CHANGED_ANCHOR}-title`}
      className="scroll-mt-16 space-y-3 rounded-md border p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${WHAT_CHANGED_ANCHOR}-title`} className="text-sm font-medium">
          What changed
        </h3>
        <Segmented
          label="Range"
          className="ml-auto"
          value={range}
          onChange={setRange}
          options={[
            { value: "visit", label: "Since last visit" },
            { value: 7, label: "7 days" },
            { value: 30, label: "30 days" },
          ]}
        />
      </div>
      {read.isPending ? (
        <p className="text-sm text-muted-foreground">Reading merged changes…</p>
      ) : showsError(read) || !read.data ? (
        <QueryError error={read.error} what="what changed" onRetry={() => void read.refetch()} />
      ) : (
        <>
          <Group title="Product" projectId={projectId} entries={read.data.changes.product} />
          <Group title="Tech" projectId={projectId} entries={read.data.changes.tech} />
          {read.data.changes.drift.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {read.data.changes.drift.length} merged feature{" "}
              {read.data.changes.drift.length === 1 ? "change" : "changes"} updated no section; the
              weekly summary lists them.
            </p>
          )}
          {read.data.truncated && <p className="text-xs text-muted-foreground">{TRUNCATED}</p>}
        </>
      )}
    </section>
  );
}

function Group({
  title,
  projectId,
  entries,
}: {
  title: string;
  projectId: string;
  entries: readonly WhatChangedEntry[];
}) {
  return (
    <div className="space-y-2">
      <h4 className="text-xs font-medium text-muted-foreground">
        {title} ({entries.length})
      </h4>
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">No {title.toLowerCase()} changes.</p>
      ) : (
        <ul className="space-y-2" aria-label={`${title} changes`}>
          {entries.map((e) => (
            <li key={`${e.prNumber}-${e.page}`} className="text-sm">
              <div className="flex flex-wrap items-baseline gap-2">
                <Badge>{KIND[e.kind]}</Badge>
                <Link
                  to={e.page === "product" ? "/p/$projectId/product" : "/p/$projectId/architecture"}
                  params={{ projectId }}
                  hash={entryAnchor(e)}
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  {e.text}
                </Link>
              </div>
              {e.detail && <p className="text-muted-foreground">{e.detail}</p>}
              <p className="text-xs text-muted-foreground">
                {dateOnly(e.mergedAt)} ·{" "}
                {safeUrl(e.prUrl) ? (
                  <a
                    href={safeUrl(e.prUrl)}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2"
                  >
                    PR #{e.prNumber}
                  </a>
                ) : (
                  `PR #${e.prNumber}`
                )}
                {e.ticketKey ? ` · ${e.ticketKey}` : ""}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
