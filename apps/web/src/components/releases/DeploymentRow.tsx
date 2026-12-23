import { useState } from "react";
import { TicketKey } from "@/components/TicketKey";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { ReleaseListItem } from "@andy/contracts";
import { isOwner, OWNER_LABEL } from "@andy/domain";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { dateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ReleaseNotes } from "./ReleaseNotes";

/** Tickets named in a row before the rest fold under "+N more". */
const SHOWN_TICKETS = 4;

/**
 * One deployment on the Releases page (AI-189: M6.10). It leads with what shipped (AI-550): its
 * tickets as links, or its release-note lines when it has none; the status, revision, time and
 * actor are the secondary line, which expands to the links and full release notes. The release
 * serving the environment is marked Live; any other succeeded one offers Roll back to this.
 */
export function DeploymentRow({
  item,
  projectId,
  repo,
  live = false,
  onRollback,
  rollbackPending = false,
}: {
  item: ReleaseListItem;
  projectId: string;
  /** The project's first repo ("owner/name"), for the commit link; null when it has none. */
  repo: string | null;
  /** This deployment serves its environment now. */
  live?: boolean;
  /** Offered when the environment can roll back to this deployment: opens the confirm step. */
  onRollback?: (() => void) | undefined;
  /** A rollback is being asked: the button stays, disabled. */
  rollbackPending?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const d = item.deployment;
  const status = STATUS[d.status];
  const run = d.actor.startsWith("agent:") ? d.actor.slice("agent:".length) : null;
  const panelId = `deployment-${d.id}`;
  return (
    <li className="rounded-lg border border-border bg-raised">
      <div className="flex min-w-0 items-start gap-2 p-2">
        <div className="grid min-w-0 flex-1 gap-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
            {live && <Badge variant="success">Live</Badge>}
            <Shipped item={item} projectId={projectId} />
          </div>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((o) => !o)}
            className="flex w-fit max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded text-left text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11"
          >
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            <Badge variant={status.variant}>{status.label}</Badge>
            {d.kind !== "deploy" && <Badge>{KIND[d.kind]}</Badge>}
            <span className="min-w-0 truncate font-mono">{d.revision ?? d.gitSha.slice(0, 7)}</span>
            <span className="tabular-nums">
              {dateTime(d.finishedAt ?? d.startedAt)} · {actorText(d.actor)}
            </span>
          </button>
        </div>
        {onRollback && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={rollbackPending}
            onClick={onRollback}
            className="shrink-0 text-muted-foreground max-sm:min-h-11"
          >
            Roll back to this
          </Button>
        )}
      </div>
      {open && (
        <div id={panelId} className="space-y-3 border-t border-border p-2 pl-8">
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {repo ? (
              <a
                href={`https://github.com/${repo}/commit/${d.gitSha}`}
                target="_blank"
                rel="noreferrer"
                className="font-mono underline-offset-2 hover:underline"
              >
                Commit {d.gitSha.slice(0, 7)}
              </a>
            ) : (
              <span className="font-mono">Commit {d.gitSha.slice(0, 7)}</span>
            )}
            {d.url && (
              <a
                href={d.url}
                target="_blank"
                rel="noreferrer"
                className="underline-offset-2 hover:underline"
              >
                Open {d.environment}
              </a>
            )}
            {run && (
              <Link
                to="/p/$projectId/runs/$runId"
                params={{ projectId, runId: run }}
                className="underline-offset-2 hover:underline"
              >
                Agent task
              </Link>
            )}
            <span>Started {dateTime(d.startedAt)}</span>
          </p>
          {item.tickets.length > SHOWN_TICKETS && (
            <ul aria-label="All tickets shipped" className="flex flex-wrap gap-x-3 gap-y-1">
              {item.tickets.map((t) => (
                <li key={t.key}>
                  <TicketKey projectId={projectId} ticketKey={t.key} title={t.title} />
                </li>
              ))}
            </ul>
          )}
          <ReleaseNotes release={item.release} />
        </div>
      )}
    </li>
  );
}

/** What a deployment shipped, in one line: its tickets, else its notes, else why there are none. */
function Shipped({ item, projectId }: { item: ReleaseListItem; projectId: string }) {
  if (item.tickets.length > 0) {
    const more = item.tickets.length - SHOWN_TICKETS;
    return (
      <ul
        aria-label="Tickets shipped"
        className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1"
      >
        {item.tickets.slice(0, SHOWN_TICKETS).map((t) => (
          <li key={t.key} className="min-w-0 break-words">
            <TicketKey projectId={projectId} ticketKey={t.key} title={t.title} />
          </li>
        ))}
        {more > 0 && <li className="text-xs text-muted-foreground">+{more} more</li>}
      </ul>
    );
  }
  const r = item.release;
  const lines = r.status === "listed" ? r.groups.flatMap((g) => g.lines) : [];
  if (lines.length > 0) {
    const more = lines.length - SHOWN_TICKETS;
    return (
      <ul
        aria-label="Changes shipped"
        className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1"
      >
        {lines.slice(0, SHOWN_TICKETS).map((l) => (
          <li key={l.sha} className="min-w-0 break-words">
            {l.text}
          </li>
        ))}
        {more > 0 && <li className="text-xs text-muted-foreground">+{more} more</li>}
      </ul>
    );
  }
  return <span className="text-muted-foreground">{NOTHING_LISTED[r.status]}</span>;
}

const NOTHING_LISTED: Record<ReleaseListItem["release"]["status"], string> = {
  listed: "No new commits",
  first: "First deployment",
  same_commit: "Same commit as before: nothing new",
  not_ahead: "Rollback: nothing new",
  unavailable: "No tickets linked",
};

const STATUS = {
  succeeded: { label: "Succeeded", variant: "success" },
  failed: { label: "Failed", variant: "danger" },
  started: { label: "Deploying", variant: "running" },
} as const;

const KIND = { promote: "Promote", rollback: "Rollback" } as const;

/** The owner (a signed-in user), `agent:<runId>` or `system`, in words. */
export function actorText(actor: string): string {
  if (isOwner(actor)) return OWNER_LABEL;
  if (actor.startsWith("agent:")) return "an agent task";
  if (actor === "system") return "the deploy workflow";
  return actor;
}
