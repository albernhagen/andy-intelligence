import type {
  EvidenceCheck,
  EvidencePart,
  EvidenceReview,
  EvidenceState,
  MergeEvidence as Evidence,
} from "@andy/contracts";
import { Check, CircleDashed, LoaderCircle, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** What each unreadable part is called on the card (AI-548). */
export const PART_TEXT: Record<EvidencePart, string> = {
  pull_request: "the PR",
  checks: "checks",
  reviews: "reviews",
  findings: "review findings",
  diff: "diff size",
};

const STATE_TEXT: Record<EvidenceState, string> = {
  passed: "passed",
  failed: "failed",
  running: "running",
  missing: "not reported",
};

const STATE_TONE: Record<EvidenceState, string> = {
  passed: "text-success",
  failed: "text-destructive",
  running: "text-running",
  missing: "text-muted-foreground",
};

function StateIcon({ state }: { state: EvidenceState }) {
  const Icon =
    state === "passed"
      ? Check
      : state === "failed"
        ? X
        : state === "running"
          ? LoaderCircle
          : CircleDashed;
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", STATE_TONE[state])} />;
}

/** "12 of 12 passed", or "1 failed · 11 of 12 passed" so a failure leads. */
export function checksSummary(checks: readonly EvidenceCheck[]): string {
  if (checks.length === 0) return "no required checks";
  const count = (s: EvidenceState) => checks.filter((c) => c.state === s).length;
  const passed = count("passed");
  const lead = (["failed", "running", "missing"] as const)
    .filter((s) => count(s) > 0)
    .map((s) => `${count(s)} ${STATE_TEXT[s]}`);
  return [...lead, `${passed} of ${checks.length} passed`].join(" · ");
}

const REVIEW_NAME: Record<string, string> = {
  "adversarial-review": "Adversarial",
  "security-review": "Security",
};

/** "Security: passed · 0 open findings". */
export function reviewLine(r: EvidenceReview): string {
  const findings =
    r.openFindings === null
      ? "findings unknown"
      : `${r.openFindings} open finding${r.openFindings === 1 ? "" : "s"}`;
  return `${REVIEW_NAME[r.name] ?? r.name}: ${STATE_TEXT[r.state]} · ${findings}`;
}

const fmt = (n: number) => n.toLocaleString("en-US");

function Source({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      rel="noreferrer"
      className="inline-flex items-center gap-1 underline-offset-2 hover:underline max-sm:min-h-11"
    >
      {children}
    </a>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

/**
 * The merge card's evidence (AI-548): required checks, both review verdicts with open findings,
 * diff size, the ticket's risk and changed-line coverage, each linking to its source. A part
 * that couldn't be read says so, with the PR link to check it there.
 */
export function MergeEvidence({ evidence: e, prUrl }: { evidence: Evidence; prUrl: string }) {
  // A cut-short listing leaves none known: the "Couldn't read" note says so instead.
  const failedFirst =
    e.checks && (e.checks.length > 0 || !e.missing.includes("checks"))
      ? [...e.checks].sort((a, b) => Number(b.state !== "passed") - Number(a.state !== "passed"))
      : null;
  return (
    <section aria-label="Evidence" className="space-y-2">
      <dl className="grid max-w-2xl grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5">
        {failedFirst && (
          <Row label="Checks">
            <details>
              <summary className="cursor-pointer">
                <span className="inline-flex items-center gap-1">
                  <StateIcon
                    state={
                      failedFirst.find((c) => c.state !== "passed")?.state ??
                      (failedFirst.length ? "passed" : "missing")
                    }
                  />
                  {checksSummary(failedFirst)}
                </span>
              </summary>
              <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                {failedFirst.map((c) => (
                  <li key={c.name}>
                    <Source href={c.url}>
                      <StateIcon state={c.state} />
                      {c.name}
                      <span className="sr-only">: {STATE_TEXT[c.state]}</span>
                    </Source>
                  </li>
                ))}
              </ul>
            </details>
          </Row>
        )}
        {e.reviews && (e.reviews.length > 0 || !e.missing.includes("reviews")) && (
          <Row label="Reviews">
            <ul className="space-y-0.5">
              {e.reviews.map((r) => (
                <li key={r.name}>
                  <Source href={r.url}>
                    <StateIcon state={r.openFindings ? "failed" : r.state} />
                    {reviewLine(r)}
                  </Source>
                </li>
              ))}
            </ul>
          </Row>
        )}
        {e.diff && (
          <Row label="Diff">
            <Source href={e.diff.url}>
              <span className="tabular-nums">
                {fmt(e.diff.files)} file{e.diff.files === 1 ? "" : "s"} ·{" "}
                <span className="text-success">+{fmt(e.diff.additions)}</span>{" "}
                <span className="text-destructive">−{fmt(e.diff.deletions)}</span>
              </span>
            </Source>
          </Row>
        )}
        <Row label="Risk">
          {e.risk ? (
            <span>
              <span className="capitalize">{e.risk.level}</span>
              {e.risk.reason && <span className="text-muted-foreground">: {e.risk.reason}</span>}
            </span>
          ) : (
            <span className="text-muted-foreground">not scored</span>
          )}
        </Row>
        {e.coverage && (
          <Row label="Coverage">
            <Source href={e.coverage.url}>
              <span className="tabular-nums">{e.coverage.percent.toFixed(1)}%</span> of changed
              lines run in tests (CI-reported)
            </Source>
          </Row>
        )}
      </dl>
      {e.missing.length > 0 && (
        <p role="note" className="text-xs text-muted-foreground">
          Couldn't read {e.missing.map((p) => PART_TEXT[p]).join(", ")}.{" "}
          <a href={prUrl} rel="noreferrer" className="underline underline-offset-2">
            Check them on the PR
          </a>
          .
        </p>
      )}
    </section>
  );
}
