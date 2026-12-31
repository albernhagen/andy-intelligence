import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { durationText, runLabel, stepNoun, type NowStuck } from "@andy/domain";
import { TicketKey } from "@/components/TicketKey";
import { useNow } from "@/lib/now";

/** Entries shown per group before "+N more"; the API sends at most 20. */
const SHOWN = 5;

const minutesSince = (iso: string, now: number) => Math.floor((now - Date.parse(iso)) / 60_000);

/** Why a ticket is stuck, in plain words (AI-1246). */
const stuckReason = (s: Pick<NowStuck, "reason" | "step">) =>
  s.reason === "task_overdue"
    ? `${stepNoun(s.step ?? "agent")} task ran past its time cap`
    : s.reason === "no_task"
      ? "in progress with no task"
      : "in review with no open PR";

/** The move on the ticket page that settles each reason: its strip holds the button. */
const STUCK_ACTION: Record<NowStuck["reason"], string> = {
  task_overdue: "Restart",
  no_task: "Open it",
  no_open_pr: "Move to Done",
};

/**
 * The inbox's Now strip (AI-545): what the system is doing while Andy looks at what waits on him.
 * Running agent tasks (step and elapsed time, linking to the task), tickets stuck with no task
 * and no flag (linking to the ticket), and tickets merged or done today. Nothing at all: one
 * line. Shows nothing while loading or when the read fails; the inbox below has its own error.
 */
export function NowStrip({ projectId }: { projectId?: string | undefined }) {
  const now = useNow(projectId);
  if (!now.data) return null;
  const { counts, running, stuck, shipped } = now.data;
  const at = Date.now();
  if (counts.running + counts.stuck + counts.shipped === 0)
    return (
      <section aria-label="Now" className="px-1 text-sm text-muted-foreground">
        Now: nothing running, nothing stuck, nothing shipped yet today.
      </section>
    );
  return (
    <section
      aria-label="Now"
      className="grid gap-x-6 gap-y-2 rounded-lg border border-border bg-raised px-3 py-2 sm:grid-cols-3"
    >
      <Group
        title="Running"
        count={counts.running}
        more={
          // AI-902: every task, PR state and the Ready queue on Board → In flight.
          <Link
            to={
              projectId
                ? `/p/${encodeURIComponent(projectId)}/board/in-flight`
                : "/all/board/in-flight"
            }
            className="underline-offset-2 hover:underline"
          >
            In flight
          </Link>
        }
      >
        {running.slice(0, SHOWN).map((r) => (
          <Entry key={r.runId} projectId={r.projectId} ticketKey={r.ticketKey} title={r.title}>
            <Link
              to="/p/$projectId/runs/$runId"
              params={{ projectId: r.projectId, runId: r.runId }}
              className="underline-offset-2 hover:underline"
            >
              {runLabel(
                {
                  id: r.runId,
                  step: r.step,
                  status: r.status,
                  startedAt: r.since,
                  createdAt: r.since,
                  runnerWaitSince: r.runnerWaitSince,
                },
                at,
              )}
            </Link>
          </Entry>
        ))}
      </Group>
      <Group title="Stuck" count={counts.stuck}>
        {stuck.slice(0, SHOWN).map((s) => (
          <Entry key={s.ticketKey} projectId={s.projectId} ticketKey={s.ticketKey} title={s.title}>
            {/* AI-1246: each entry says why it is stuck and links to the ticket's fix for it. */}
            {stuckReason(s)} · {durationText(minutesSince(s.quietSince, at))} ·{" "}
            <Link
              to="/p/$projectId/t/$ticketKey"
              params={{ projectId: s.projectId, ticketKey: s.ticketKey }}
              className="underline underline-offset-2"
            >
              {STUCK_ACTION[s.reason]}
            </Link>
          </Entry>
        ))}
      </Group>
      <Group title="Shipped today" count={counts.shipped}>
        {shipped.slice(0, SHOWN).map((s) => (
          <Entry key={s.ticketKey} projectId={s.projectId} ticketKey={s.ticketKey} title={s.title}>
            {s.stage === "verifying" ? "merged" : "done"}
          </Entry>
        ))}
      </Group>
    </section>
  );
}

function Group({
  title,
  count,
  more,
  children,
}: {
  title: string;
  count: number;
  /** A link beside the title to the full list. */
  more?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="min-w-0">
      <h3 className="heading-group">
        {title} <span className="tabular-nums">{count}</span>
        {more && <span className="ml-2 font-normal">{more}</span>}
      </h3>
      {count === 0 ? (
        <p className="text-sm text-muted-foreground">None</p>
      ) : (
        <ul className="text-sm">
          {children}
          {count > SHOWN && (
            <li className="text-xs text-muted-foreground">+{count - SHOWN} more</li>
          )}
        </ul>
      )}
    </section>
  );
}

function Entry({
  projectId,
  ticketKey,
  title,
  children,
}: {
  projectId: string;
  ticketKey: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-baseline gap-1.5 py-0.5">
      <TicketKey
        projectId={projectId}
        ticketKey={ticketKey}
        title={title}
        className="min-w-0 truncate"
      />
      <span className="shrink-0 text-xs text-muted-foreground">{children}</span>
    </li>
  );
}
