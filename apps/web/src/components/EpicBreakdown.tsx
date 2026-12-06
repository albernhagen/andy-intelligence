import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BREAKDOWN_LIMITS,
  type EpicBreakdown,
  type Milestone,
  type Question,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { isInFlight } from "@andy/domain";
import { MILESTONE_STATUS } from "@/components/MilestoneControls";
import { WaitingDraft } from "@/components/BreakdownDraft";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";
import { useMilestones, useRuns, useTicketQuestions } from "@/lib/queries";
import { InlineMarkdown } from "@/components/Markdown";

/**
 * Epic breakdowns (AI-383, ADR-0155): on a top-level epic's panel, "Draft tickets" starts a
 * plan-epic agent task; its drafted tickets wait here (and in the inbox) until Andy approves them
 * (they land under the epic in Ideas) or sends them back with a note. A draft's open decisions
 * (AI-481) are questions on the epic, answered on its panel (each on the drafted tickets it
 * changes, AI-526) or in the inbox; the last required answer redrafts with the answers. Every drafted field is untrusted agent output: shown as plain
 * text, never markdown.
 */

type TicketPath = { projectId: string; ticketId: string };

export function useEpicBreakdown(path: TicketPath, enabled = true) {
  const api = useApi();
  return useQuery({
    // Polled, so a draft a plan-epic task proposes shows without a reload.
    ...useLivePoll("slow"),
    enabled,
    queryKey: ["epic-breakdown", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/breakdown", {
          params: { path },
        }),
      ),
  });
}

/** A waiting breakdown: drafted, not yet approved or sent back. */
const isWaiting = (status: EpicBreakdown["status"] | undefined) =>
  status === "proposed" || status === "approving";

/**
 * The reads the epic panel's breakdown needs. Shared by the panel and the ticket page's question
 * lists (`useWaitingBreakdownQuestionIds`), so both agree on when the waiting draft shows.
 */
function useBreakdownPanelReads(ticket: Pick<Ticket, "projectId" | "id">, enabled = true) {
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  return {
    path,
    breakdown: useEpicBreakdown(path, enabled),
    milestones: useMilestones(ticket.projectId),
    runs: useRuns(path),
  };
}

/** True once every read the panel needs has data: only then does it render the waiting draft. */
const panelReady = (r: ReturnType<typeof useBreakdownPanelReads>) =>
  r.breakdown.data !== undefined && r.milestones.data !== undefined && r.runs.data !== undefined;

/**
 * AI-526: the ids of the questions a top-level epic's waiting breakdown asked. The ticket page
 * leaves them out of its own question lists, since the breakdown shows each on its drafted ticket.
 * AI-568: only while the panel actually renders the waiting draft. If any of its reads failed or
 * is still loading, the page keeps the questions in its own lists, so they stay answerable.
 */
export function useWaitingBreakdownQuestionIds(
  ticket: Pick<Ticket, "projectId" | "id" | "type" | "parentId">,
): Set<string> {
  const topLevel = ticket.type === "epic" && ticket.parentId === null;
  const reads = useBreakdownPanelReads(ticket, topLevel);
  const breakdown = reads.breakdown.data?.breakdown;
  const shown = topLevel && panelReady(reads) && isWaiting(breakdown?.status);
  return new Set(shown ? breakdown.questionIds : []);
}

/** Breakdowns waiting for Andy (every project's, or one project's), for the inbox. */
export function useWaitingBreakdowns(projectId?: string) {
  const api = useApi();
  const waiting = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["epic-breakdowns-waiting"],
    queryFn: async () => unwrap(await api.GET("/api/epic-breakdowns/waiting")),
  });
  const shown = (waiting.data ?? []).filter((w) => !projectId || w.projectId === projectId);
  return { shown, error: waiting.error, refetch: waiting.refetch };
}

/**
 * The epic's breakdown draft in flight, if any: the panel's "drafting" state and the milestone
 * page's epic row (AI-538) read it the same way.
 */
export function draftingRun<R extends Pick<Run, "step" | "status" | "deadline">>(
  runs: readonly R[],
  now = new Date(),
): R | undefined {
  return runs.find((r) => r.step === "plan-epic" && isInFlight(r, now));
}

/**
 * Why "Draft tickets" can't start, or null when it can. The client's copy of the API's checks
 * (`EpicBreakdownService.checkStartable`, `RunService.requestEpicTask`); the dial and global caps
 * are only known to the API, so a click can still be refused with its message.
 */
export function draftBlocker(
  epic: Pick<Ticket, "key" | "stage" | "archived" | "milestoneId">,
  milestones: Milestone[],
): string | null {
  if (epic.archived) return `${epic.key} is archived.`;
  if (epic.stage === "cancelled" || epic.stage === "done")
    return `${epic.key} is ${epic.stage === "done" ? "done" : "cancelled"}.`;
  const milestone = milestones.find((m) => m.id === epic.milestoneId);
  if (!milestone) return "Pick a milestone for this epic first.";
  if (milestone.status !== "approved")
    return `${milestone.name} is ${MILESTONE_STATUS[milestone.status].label.toLowerCase()}: approve it on the roadmap first.`;
  return null;
}

/** The epic panel's breakdown: only on a top-level epic. */
export function EpicBreakdownPanel({ ticket }: { ticket: Ticket }) {
  const topLevel = ticket.type === "epic" && ticket.parentId === null;
  if (!topLevel) return null;
  return <TopLevelBreakdown ticket={ticket} />;
}

function TopLevelBreakdown({ ticket }: { ticket: Ticket }) {
  const reads = useBreakdownPanelReads(ticket);
  const { path, breakdown, milestones, runs } = reads;
  const questions = useTicketQuestions(path);
  // AI-438: never render nothing. A missing read shows why, a slow one says it is loading. A
  // failed background poll keeps the last data on screen (a waiting draft keeps its controls).
  const failed = [
    { query: breakdown, what: "the epic's breakdown" },
    { query: milestones, what: "the milestones" },
    { query: runs, what: "the epic's agent tasks" },
  ].find((r) => r.query.error && r.query.data === undefined);
  let body: ReactNode;
  if (failed) {
    body = (
      <QueryError
        error={failed.query.error}
        what={failed.what}
        onRetry={() => void failed.query.refetch()}
      />
    );
  } else if (!panelReady(reads) || !breakdown.data || !milestones.data || !runs.data) {
    body = (
      <p role="status" className="text-sm text-muted-foreground">
        Loading the breakdown…
      </p>
    );
  } else {
    const current = breakdown.data.breakdown;
    const drafting = draftingRun(runs.data);
    const milestone = milestones.data.find((m) => m.id === ticket.milestoneId);
    body =
      current && isWaiting(current.status) ? (
        <WaitingDraft
          path={path}
          breakdown={current}
          questions={questions.data ?? []}
          redraft={
            <Redraft
              path={path}
              breakdown={current}
              questions={questions.data ?? []}
              drafting={drafting}
              blocker={draftBlocker(ticket, milestones.data)}
            />
          }
        />
      ) : current?.status === "approved" ? (
        <p className="text-sm">
          Approved: {current.ticketIds.length}{" "}
          {current.ticketIds.length === 1 ? "ticket" : "tickets"} created in{" "}
          {current.toUpNext ? "Up next" : "Ideas"}.
        </p>
      ) : drafting ? (
        <p role="status" className="text-sm">
          <Link
            to="/p/$projectId/runs/$runId"
            params={{ projectId: ticket.projectId, runId: drafting.id }}
            className="underline underline-offset-2"
          >
            Agent task · plan-epic
          </Link>{" "}
          is drafting tickets. They show here for you to approve.
        </p>
      ) : (
        <>
          {current?.status === "rejected" && (
            <p className="text-sm">
              Sent back: <InlineMarkdown>{current.reason ?? ""}</InlineMarkdown>
            </p>
          )}
          <StartDraft
            path={path}
            blocker={draftBlocker(ticket, milestones.data)}
            roadmap={milestone !== undefined && milestone.status !== "approved"}
            again={current?.status === "rejected"}
          />
        </>
      );
  }
  return (
    <section
      id="breakdown"
      aria-label="Breakdown"
      className="scroll-mt-16 space-y-2 rounded-md border border-border p-3"
    >
      <h3 className="text-sm font-medium">Breakdown</h3>
      {body}
    </section>
  );
}

/**
 * "Draft tickets": starts a plan-epic agent task, or says why it can't (AI-438: the reason is a
 * visible notice, not small print). While starting it reads "Starting…" and stays disabled; the
 * started task goes straight into the runs cache, so the panel swaps the button for its link and a
 * repeat click can't send a second request. An API refusal shows under the button.
 */
function StartDraft({
  path,
  blocker,
  roadmap,
  again,
  redraft,
}: {
  path: TicketPath;
  blocker: string | null;
  /** The epic's milestone isn't approved: link the roadmap, where Andy approves it. */
  roadmap: boolean;
  again: boolean;
  /**
   * A waiting draft the new one replaces: "answers" once it has answers (AI-481), "questions" when
   * it asked nothing (AI-517).
   */
  redraft?: "answers" | "questions";
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const start = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/tickets/{ticketId}/breakdown/agent-task", {
          params: { path },
        }),
      ),
    onSuccess: async (run) => {
      queryClient.setQueryData<Run[]>(["runs", path], (old) => [
        run,
        ...(old ?? []).filter((r) => r.id !== run.id),
      ]);
      await queryClient.invalidateQueries();
    },
  });
  const label =
    redraft === "answers"
      ? "Redraft with answers"
      : redraft === "questions"
        ? "Redraft with questions"
        : again
          ? "Draft tickets again"
          : "Draft tickets";
  return (
    <div className="space-y-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-11 sm:h-8"
        disabled={blocker !== null || start.isPending || start.isSuccess}
        aria-describedby="draft-tickets-note"
        onClick={() => {
          if (!start.isPending) start.mutate();
        }}
      >
        {start.isPending ? "Starting…" : label}
      </Button>
      {blocker ? (
        <p
          id="draft-tickets-note"
          role="status"
          className="rounded-md border border-border bg-muted px-2 py-1 text-sm"
        >
          Can't draft yet: {blocker}
          {roadmap && (
            <>
              {" "}
              <Link
                to="/p/$projectId/roadmap"
                params={{ projectId: path.projectId }}
                className="underline underline-offset-2"
              >
                Open the roadmap
              </Link>
            </>
          )}
        </p>
      ) : (
        <p id="draft-tickets-note" className="text-xs text-muted-foreground">
          {redraft === "questions"
            ? "An agent redrafts this epic's tickets and asks you its open decisions as questions; the new draft replaces this one. Uses Claude quota."
            : `An agent drafts this epic's tickets (up to ${BREAKDOWN_LIMITS.tickets}) for you to approve; uses Claude quota.`}
        </p>
      )}
      {start.error && <QueryError error={start.error} />}
    </div>
  );
}

/**
 * Whether a waiting draft may be redrafted: an answer, and no required question open (AI-481); or
 * it asked nothing (AI-517). The client's copy of `EpicBreakdownService.redraftable`.
 */
export function redraftReady(breakdown: EpicBreakdown, questions: Question[]): boolean {
  if (breakdown.questionIds.length === 0) return true;
  const asked = breakdown.questionIds.map((id, i) => ({
    required: breakdown.proposal.questions[i]?.required ?? false,
    status: questions.find((q) => q.id === id)?.status,
  }));
  return (
    asked.some((a) => a.status === "answered") &&
    !asked.some((a) => a.required && a.status === "open")
  );
}

/**
 * A waiting draft's redraft line (AI-481): while the redraft runs, its task's link; once it may
 * redraft but could not start on its own (a cap), "Redraft with answers". A draft that asked
 * nothing offers "Redraft with questions" (AI-517). The questions themselves sit on the drafted
 * tickets they change (AI-526, `WaitingDraft`).
 */
function Redraft({
  path,
  breakdown,
  questions,
  drafting,
  blocker,
}: {
  path: TicketPath;
  breakdown: EpicBreakdown;
  questions: Question[];
  drafting: Run | undefined;
  blocker: string | null;
}) {
  const none = breakdown.questionIds.length === 0;
  if (drafting)
    return (
      <p role="status" className="text-sm">
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId: path.projectId, runId: drafting.id }}
          className="underline underline-offset-2"
        >
          Agent task · plan-epic
        </Link>{" "}
        is redrafting {none ? "and asking its open decisions" : "with your answers"}. The new draft
        replaces this one.
      </p>
    );
  if (breakdown.status !== "proposed" || !redraftReady(breakdown, questions)) return null;
  return (
    <div className="space-y-2 text-sm">
      {none && (
        <p>
          This draft asked you no questions, so any open decision in it was chosen for you. Redraft
          it to have them asked.
        </p>
      )}
      <StartDraft
        path={path}
        blocker={blocker}
        roadmap={false}
        again
        redraft={none ? "questions" : "answers"}
      />
    </div>
  );
}

/** Every waiting breakdown (or one project's), for the inbox: each links to its epic's panel. */
export function EpicBreakdownsWaiting({ projectId }: { projectId?: string }) {
  const { shown, error, refetch } = useWaitingBreakdowns(projectId);
  if (error)
    return (
      <QueryError error={error} what="the waiting epic breakdowns" onRetry={() => void refetch()} />
    );
  if (shown.length === 0) return null;
  return (
    <section aria-label="Epic breakdowns" className="space-y-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">
        Epic breakdowns <span className="tabular-nums">{shown.length}</span>
      </h3>
      <ul className="space-y-0.5">
        {shown.map((w) => {
          const n = w.breakdown.proposal.tickets.length;
          return (
            <li key={w.epicId}>
              <Link
                to="/p/$projectId/t/$ticketRef"
                params={{ projectId: w.projectId, ticketRef: w.epicKey }}
                className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
              >
                <span className="min-w-0 truncate text-sm">
                  <span className="font-mono text-xs text-muted-foreground">{w.epicKey}:</span>{" "}
                  {w.epicTitle}
                </span>
                <span className="text-xs text-muted-foreground">
                  {n} {n === 1 ? "ticket" : "tickets"} drafted, waiting for you
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
