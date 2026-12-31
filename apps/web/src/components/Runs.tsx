import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { Run, RunStatus, Ticket } from "@andy/contracts";
import { adrLabel, branchFor, WAITING_FOR_RUNNER, waitsForRunner } from "@andy/domain";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { formatQuotaDelta } from "@/components/TicketCostLine";
import { isActiveRun, queuedMessage, useStartRun } from "@/lib/queries";
import { count, dateTime, elapsed } from "@/lib/format";
import { shownStatus } from "@/lib/run-text";
import { Markdown } from "@/components/Markdown";

type TicketPath = { projectId: string; ticketId: string };

/** Summaries longer than this start collapsed behind "Show report". */
const SHORT_SUMMARY_CHARS = 400;
const SHORT_SUMMARY_LINES = 6;

/** Status markers from design.md. */
export const STATUS_VARIANT: Record<RunStatus, "default" | "running" | "success" | "danger"> = {
  queued: "default",
  running: "running",
  succeeded: "success",
  failed: "danger",
  cancelled: "default",
};

/**
 * Starts a refine or build run on the ticket (M1.6a: Claude Code executor; M1.8a: Build run);
 * off while one is in flight. The runs themselves show in the activity timeline (`RunItem`,
 * with a build's branch and PR); `useRuns` polls while one is in flight and refetches
 * everything when it ends, so a refine run's questions appear (M1.7: Refinement).
 */
export function StartRuns({
  path,
  runs,
  openPr = null,
  liveCheck = false,
}: {
  path: TicketPath;
  runs: Run[] | undefined;
  /** AI-1245: the ticket's open PR; a build waits for it to merge or close. */
  openPr?: number | null;
  /** AI-1468: the ticket is a live check: its build start runs the read-only check. */
  liveCheck?: boolean;
}) {
  const start = useStartRun(path);
  const inFlight = runs?.some(isActiveRun) ?? false;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-2">
        {(["refine", "build"] as const).map((step) => (
          <ActionButton
            key={step}
            mutation={start}
            variables={{ step }}
            pending="Starting…"
            done={false}
            size="sm"
            variant="outline"
            disabled={inFlight || (step === "build" && openPr !== null)}
          >
            {step === "build" && liveCheck ? "Start live check" : `Start ${step} task`}
          </ActionButton>
        ))}
      </div>
      {openPr !== null && (
        <p className="text-sm text-muted-foreground">PR #{openPr} is open: no new build.</p>
      )}
      {queuedMessage(start.data) && (
        <p role="status" className="text-sm text-muted-foreground">
          {queuedMessage(start.data)}.
        </p>
      )}
    </div>
  );
}

/** One run in the timeline. Agent text (summary, error) is untrusted: plain text only. */
export function RunItem({
  run,
  ticket,
}: {
  run: Run;
  /** The run's ticket: a running build's branch falls back to its name (AI-342). */
  ticket?: Pick<Ticket, "key"> | undefined;
}) {
  const created = run.createdAt ?? run.startedAt;
  const log = httpsHref(run.links.executorRun);
  const pr = httpsHref(run.links.pullRequest);
  const building = run.step === "build" && isActiveRun(run) && ticket;
  // A build in flight works on its branch before it reports one (the in-flight view's rule).
  const branch = run.branch ?? (building ? branchFor(ticket.key, run.id) : null);
  return (
    <li className="ml-4 space-y-1 rounded-md border border-border p-3 text-sm wrap-anywhere">
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant={STATUS_VARIANT[shownStatus(run)]}>
          {waitsForRunner(run) ? WAITING_FOR_RUNNER : run.status}
        </Badge>
        {/* Opens the agent task's own page (AI-101); styled as the label it replaced. */}
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId: run.projectId, runId: run.id }}
          className="font-medium hover:underline"
        >
          Agent task · {run.step}
        </Link>
        <span className="text-muted-foreground">{run.modelVersion ?? run.route.model}</span>
        {run.retryOf && <span className="text-muted-foreground">retry {run.attempt}</span>}
        {created && <Time label="started" iso={created} />}
        {run.endedAt && <Time label="ended" iso={run.endedAt} />}
        {log && (
          <a href={log} target="_blank" rel="noopener noreferrer" className="ml-auto underline">
            Task log
          </a>
        )}
      </p>
      {(run.tokensIn !== null || run.tokensOut !== null || run.costUsd !== null) && (
        <p className="text-muted-foreground">
          {formatTokens(run)}
          {run.costUsd !== null && ` · ${formatCost(run)}`}
        </p>
      )}
      {formatUsage(run) && <p className="text-muted-foreground">{formatUsage(run)}</p>}
      {!isActiveRun(run) && run.costUsd === null && (
        <p className="text-muted-foreground">Cost unknown</p>
      )}
      {(pr || branch) && (
        <p className="text-muted-foreground">
          {pr && (
            <a href={pr} target="_blank" rel="noopener noreferrer" className="underline">
              Pull request
            </a>
          )}
          {pr && branch && " · "}
          {branch && <span>branch {branch}</span>}
        </p>
      )}
      {building && (
        // Only builds edit files, so only they hold back overlapping tickets (ADR-0080).
        <p className="text-muted-foreground">
          Touches: {/* The run's own list (the ticket's touches), as dispatch uses. */}
          {run.touches.length ? run.touches.join(", ") : "unknown (holds back every ticket)"}
          {run.reservedAdr !== null && ` · ${adrLabel(run.reservedAdr)} reserved`}
        </p>
      )}
      {run.error && <p className="whitespace-pre-wrap text-destructive">{run.error}</p>}
      {run.summary && <Summary text={run.summary} />}
    </li>
  );
}

function Time({ label, iso }: { label: string; iso: string }) {
  return (
    <span className="text-muted-foreground">
      {label} <time dateTime={iso}>{dateTime(iso)}</time>
    </span>
  );
}

/** Plain text only: the summary is untrusted agent output (never parsed as HTML). */
export function Summary({ text }: { text: string }) {
  const short =
    text.length <= SHORT_SUMMARY_CHARS && text.split("\n").length <= SHORT_SUMMARY_LINES;
  const [open, setOpen] = useState(short);
  return (
    <div className="space-y-1">
      {!short && (
        <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>
          {open ? "Hide report" : "Show report"}
        </Button>
      )}
      {open && <Markdown breaks>{text}</Markdown>}
    </div>
  );
}

/** Only https links render as links (ADR-0025): a run's URLs are stored, not trusted. */
export function httpsHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

export function formatTokens(run: Pick<Run, "tokensIn" | "tokensOut">): string {
  const n = (v: number | null) => (v === null ? "—" : count(v));
  return `${n(run.tokensIn)} in / ${n(run.tokensOut)} out tokens`;
}

/** Cache, turns, wall time and quota used; empty for a run without them. */
export function formatUsage(run: Pick<Run, "usage" | "quotaDelta">): string {
  const u = run.usage;
  const quota = run.quotaDelta && formatQuotaDelta(run.quotaDelta);
  return [
    u && `${count(u.cacheReadTokens)} cache read`,
    u && `${count(u.cacheWriteTokens)} cache write`,
    u && u.turns !== null && `${u.turns} turns`,
    u && u.wallMs !== null && elapsed(u.wallMs),
    quota && `quota ${quota}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function formatCost(run: Pick<Run, "costUsd" | "costIsEstimate">): string {
  if (run.costUsd === null) return "cost —";
  const usd = `$${run.costUsd.toFixed(2)}`;
  return run.costIsEstimate ? `~${usd} (estimate)` : usd;
}
