import type { BreakdownOverview } from "@andy/contracts";
import { InlineMarkdown } from "@/components/Markdown";

/**
 * A plan at a glance (AI-636, AI-637): what it delivers, why it matters and how the work gets
 * there, read before any ticket. Leads an epic breakdown and a milestone interview's proposal. A
 * draft written before overviews passes only `fallbackWhat` (the epic's outcome), or nothing.
 * Text is untrusted model output: safe markdown only.
 */
export function WhatWhyHow({
  overview,
  fallbackWhat = null,
  label = "Overview",
}: {
  overview: BreakdownOverview | undefined;
  fallbackWhat?: string | null;
  /** The section's accessible name. */
  label?: string;
}) {
  const lines: [string, string][] = overview
    ? [
        ["What", overview.what],
        ["Why", overview.why],
        ["How", overview.how],
      ]
    : fallbackWhat
      ? [["What", fallbackWhat]]
      : [];
  if (lines.length === 0) return null;
  return (
    <section aria-label={label} className="rounded-md border border-border bg-raised p-3">
      <dl className="grid gap-x-3 gap-y-2 sm:grid-cols-[4rem_1fr]">
        {lines.map(([term, text]) => (
          <div key={term} className="contents">
            <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground sm:pt-0.5">
              {term}
            </dt>
            <dd className="wrap-anywhere">
              <InlineMarkdown>{text}</InlineMarkdown>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
