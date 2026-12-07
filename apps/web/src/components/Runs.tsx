import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { Run, RunStatus, Ticket } from "@andy/contracts";
import { adrLabel, branchFor } from "@andy/domain";
import { QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatQuotaDelta } from "@/components/TicketCostLine";
import { isActiveRun, useDecidePlan, useStartRun } from "@/lib/queries";
import { count, dateTime, elapsed } from "@/lib/format";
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
export function StartRuns({ path, runs }: { path: TicketPath; runs: Run[] | undefined }) {
  const start = useStartRun(path);
  const inFlight = runs?.some(isActiveRun) ?? false;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-2">
        {(["refine", "build"] as const).map((step) => (
          <Button
            key={step}
            size="sm"
            variant="outline"
            disabled={start.isPending || inFlight}
            onClick={() => start.mutate({ step })}
          >
            Start {step} task
          </Button>
        ))}
      </div>
      {start.error && <QueryError error={start.error} />}
    </div>
  );
}

/** The ticket's latest plan run: the only one Andy can decide (ADR-0050). */
export function latestPlanId(runs: readonly Run[]): string | undefined {
  return runs.find((r) => r.step === "plan")?.id;
}

/**
 * One run in the timeline. Agent text (summary, error) is untrusted: plain text only. The latest
 * plan run, while it awaits Andy, has Approve and Reject buttons (M1.8a: Plan approval).
 */
export function RunItem({
  run,
  path,
  decidable = false,
  ticket,
}: {
  run: Run;
  path?: TicketPath;
  decidable?: boolean;
  /** The run's ticket: a running build's branch falls back to its name (AI-342). */
  ticket?: Pick<Ticket, "key">;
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
        <Badge variant={STATUS_VARIANT[run.status]}>{run.status}</Badge>
        {/* Opens the agent task's own page (AI-101); styled as the label it replaced. */}
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId: run.projectId, runId: run.id }}
          className="font-medium hover:underline"
        >
          Agent task · {run.step}
        </Link>
        <span className="text-muted-foreground">{run.route.model}</span>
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
          Touches:{" "}
          {/* The run's own list (ticket touches plus an approved plan's files), as dispatch uses. */}
          {run.touches.length ? run.touches.join(", ") : "unknown (holds back every ticket)"}
          {run.reservedAdr !== null && ` · ${adrLabel(run.reservedAdr)} reserved`}
        </p>
      )}
      {run.error && <p className="whitespace-pre-wrap text-destructive">{run.error}</p>}
      {run.summary && <Summary text={run.summary} />}
      {run.planDecision && (
        <p className="text-muted-foreground">
          Plan {run.planDecision.decision} by {run.planDecision.by}
          {run.planDecision.reason && `: ${run.planDecision.reason}`}{" "}
          <Time label="at" iso={run.planDecision.at} />
        </p>
      )}
      {path && decidable && run.status === "succeeded" && run.plan && !run.planDecision && (
        <PlanDecision runId={run.id} path={path} />
      )}
    </li>
  );
}

/** Approve, or reject with a reason (required: the next plan run sees it). */
function PlanDecision({ runId, path }: { runId: string; path: TicketPath }) {
  const decide = useDecidePlan(path);
  const [reason, setReason] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        disabled={decide.isPending}
        onClick={() => decide.mutate({ runId, decision: "approved" })}
      >
        Approve plan
      </Button>
      <input
        aria-label="Reason to reject"
        placeholder="Reason to reject"
        className="min-w-48 flex-1 rounded border border-border bg-background px-2 py-1"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <Button
        size="sm"
        variant="outline"
        disabled={decide.isPending || reason.trim() === ""}
        onClick={() => decide.mutate({ runId, decision: "rejected", reason })}
      >
        Reject plan
      </Button>
      {decide.error && <QueryError error={decide.error} />}
    </div>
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
