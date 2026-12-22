import { useEffect, useRef, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BREAKDOWN_LIMITS,
  type EpicBreakdown,
  type EpicDraftStatus,
  type Milestone,
  type Question,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { breakdownApprovalRunning, isInFlight } from "@andy/domain";
import { MILESTONE_STATUS } from "@/components/MilestoneControls";
import { WaitingDraft } from "@/components/BreakdownDraft";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { unwrap, useApi } from "@/lib/api";
import { kickAutoPlan } from "@/lib/auto-plan-kick";
import { useElapsedMs, useEpicDraft, type EpicDraft } from "@/lib/epic-draft";
import { elapsed } from "@/lib/format";
import { useLivePoll } from "@/lib/live";
import { useMilestones, useRuns } from "@/lib/queries";
import { useTicketQuestions } from "@/lib/ticket-queries";
import { InlineMarkdown } from "@/components/Markdown";

/**
 * Epic breakdowns (AI-383, ADR-0155): on a top-level epic's panel, "Draft tickets" starts a
 * plan-epic agent task; its drafted tickets wait here (and in the inbox) until Andy approves them
 * (they land under the epic and go on to Ready or Up next, AI-639) or sends them back with a note. A draft's open decisions
 * (AI-481) are questions on the epic, answered on its panel (each on the drafted tickets it
 * changes, AI-526) or in the inbox; the last required answer redrafts with the answers. Every drafted field is untrusted agent output: shown as plain
 * text, never markdown.
 *
 * AI-527 (ADR-0205): with chat on, Draft, Redraft and Send back draft directly on Claude: the panel
 * shows the reply streaming and the time so far, and the new draft lands in place in about a
 * minute. With chat off they start the plan-epic agent task, as before, and say why.
 */

type TicketPath = { projectId: string; ticketId: string };

type ApprovalFields = Pick<EpicBreakdown, "status" | "approvalLeaseUntil" | "approvalQueuedAt">;

/** AI-894: an approval is creating the breakdown's tickets (queued or under a worker's lease). */
const approvalRunning = (breakdown: ApprovalFields | null | undefined) =>
  !!breakdown && breakdownApprovalRunning(breakdown, new Date());

export function useEpicBreakdown(path: TicketPath, enabled = true) {
  const api = useApi();
  return useQuery({
    // Polled, so a draft a plan-epic task proposes shows without a reload; at the live pace while
    // an approval creates its tickets in the background (AI-894).
    ...useLivePoll<{ breakdown: ApprovalFields | null }>("slow", (d) =>
      approvalRunning(d.breakdown),
    ),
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
    ...useLivePoll<{ breakdown: ApprovalFields }[]>("slow", (list) =>
      list.some((w) => approvalRunning(w.breakdown)),
    ),
    queryKey: ["epic-breakdowns-waiting"],
    queryFn: async () => unwrap(await api.GET("/api/epic-breakdowns/waiting")),
  });
  const shown = (waiting.data ?? []).filter((w) => !projectId || w.projectId === projectId);
  return { shown, error: waiting.error, refetch: waiting.refetch };
}

/**
 * The epic's breakdown draft in flight, if any: a plan-epic agent task or a direct epic-chat turn
 * (AI-527). The panel's "drafting" state and the milestone page's epic row (AI-538) read it the
 * same way.
 */
export function draftingRun<R extends Pick<Run, "step" | "status" | "deadline">>(
  runs: readonly R[],
  now = new Date(),
): R | undefined {
  return runs.find((r) => (r.step === "plan-epic" || r.step === "epic-chat") && isInFlight(r, now));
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

/**
 * AI-894: when the poll sees a queued approval this view watched finish, everything reloads (the
 * new tickets, the inbox row leaving) and auto-plan is kicked, as an inline approval does on
 * return (an inline one kicks it itself, so only a queued one counts here).
 */
function useApprovalFinished(
  projectId: string,
  breakdown: Pick<EpicBreakdown, "status" | "approvalQueuedAt"> | null | undefined,
) {
  const api = useApi();
  const queryClient = useQueryClient();
  const queued = breakdown?.status === "approving" && breakdown.approvalQueuedAt !== null;
  const approved = breakdown?.status === "approved";
  const wasQueued = useRef(queued);
  useEffect(() => {
    const was = wasQueued.current;
    wasQueued.current = queued;
    if (was && approved) {
      kickAutoPlan(api, queryClient, projectId);
      void queryClient.invalidateQueries();
    }
  }, [api, queryClient, projectId, queued, approved]);
}

function TopLevelBreakdown({ ticket }: { ticket: Ticket }) {
  const reads = useBreakdownPanelReads(ticket);
  const { path, breakdown, milestones, runs } = reads;
  useApprovalFinished(ticket.projectId, breakdown.data?.breakdown);
  const questions = useTicketQuestions(path);
  const draft = useEpicDraft(path);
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
    const direct = breakdown.data.direct;
    // AI-527: a draft in flight is an agent task (plan-epic) or a direct Claude turn (epic-chat),
    // started here, by an answer, or over MCP.
    const inFlight = draftingRun(runs.data);
    const drafting = inFlight?.step === "plan-epic" ? inFlight : undefined;
    const chatRun = inFlight?.step === "epic-chat" ? inFlight : undefined;
    const live = draft.streaming !== null || chatRun !== undefined;
    const milestone = milestones.data.find((m) => m.id === ticket.milestoneId);
    const blocker = draftBlocker(ticket, milestones.data);
    const waiting = current && isWaiting(current.status);
    const progress = live && (
      <DraftProgress
        projectId={ticket.projectId}
        streaming={draft.streaming}
        run={chatRun}
        replacing={!!waiting}
      />
    );
    body = (
      <>
        <DraftOutcome draft={draft} />
        {waiting ? (
          <WaitingDraft
            path={path}
            breakdown={current}
            questions={questions.data ?? []}
            epicOutcome={ticket.outcome}
            busy={live}
            onSentBack={() => void draft.start()}
            redraft={
              progress || (
                <Redraft
                  path={path}
                  breakdown={current}
                  questions={questions.data ?? []}
                  drafting={drafting}
                  blocker={blocker}
                  draft={draft}
                  direct={direct}
                />
              )
            }
          />
        ) : current?.status === "approved" ? (
          <p className="text-sm">
            Approved: {current.ticketIds.length}{" "}
            {current.ticketIds.length === 1 ? "ticket" : "tickets"} created
            {current.toUpNext ? ", sent on to Ready or Up next." : " in Ideas."}
            {current.splitEpicIds.length > 0 &&
              ` ${current.splitEpicIds.length} split ${current.splitEpicIds.length === 1 ? "epic" : "epics"} created on the milestone; their tickets are drafted next.`}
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
            {progress || (
              <StartDraft
                path={path}
                blocker={blocker}
                roadmap={milestone !== undefined && milestone.status !== "approved"}
                again={current?.status === "rejected"}
                draft={draft}
                direct={direct}
              />
            )}
          </>
        )}
      </>
    );
  }
  return (
    <section
      id="breakdown"
      aria-label="Breakdown"
      className="scroll-mt-16 space-y-2 rounded-md border border-border p-3"
    >
      <h3 className="heading-section">Breakdown</h3>
      {body}
    </section>
  );
}

/**
 * "Draft tickets": drafts directly on Claude when chat is on (AI-527), else starts a plan-epic
 * agent task, or says why it can't (AI-438: the reason is a visible notice, not small print).
 * While a draft runs the panel shows its progress instead of this button.
 */
function StartDraft({
  blocker,
  roadmap,
  again,
  redraft,
  draft,
  direct,
  path,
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
  draft: EpicDraft;
  direct: EpicDraftStatus;
}) {
  const running = draft.streaming !== null;
  const label =
    redraft === "answers"
      ? "Redraft with answers"
      : redraft === "questions"
        ? "Redraft with questions"
        : again
          ? "Draft tickets again"
          : "Draft tickets";
  const who = direct.on
    ? "Claude drafts directly, in about a minute"
    : `An agent task drafts (10 to 40 minutes): direct drafting is off, ${direct.reason}`;
  return (
    <div className="space-y-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-11 sm:h-8"
        disabled={blocker !== null || running}
        aria-describedby={`draft-tickets-note-${path.ticketId}`}
        onClick={() => {
          if (!running) void draft.start();
        }}
      >
        {running ? "Starting…" : label}
      </Button>
      {blocker ? (
        <p
          id={`draft-tickets-note-${path.ticketId}`}
          role="status"
          className="rounded-md border border-border bg-muted px-2 py-1 text-sm"
        >
          Can't draft yet: {blocker}
          {roadmap && (
            <>
              {" "}
              <Link
                to="/p/$projectId/board/plan"
                params={{ projectId: path.projectId }}
                className="underline underline-offset-2"
              >
                Open the roadmap
              </Link>
            </>
          )}
        </p>
      ) : (
        <p id={`draft-tickets-note-${path.ticketId}`} className="text-xs text-muted-foreground">
          {redraft === "questions"
            ? `${who}: it redrafts this epic's tickets and asks you its open decisions as questions; the new draft replaces this one.`
            : `${who}: up to ${BREAKDOWN_LIMITS.tickets} tickets for you to approve.`}
        </p>
      )}
    </div>
  );
}

/**
 * A draft running directly (AI-527): what Claude has said so far and the time since it started,
 * so the panel never sits silent. A turn started elsewhere (an answer, MCP) shows its run's time.
 */
function DraftProgress({
  projectId,
  streaming,
  run,
  replacing,
}: {
  projectId: string;
  streaming: EpicDraft["streaming"];
  run: Run | undefined;
  replacing: boolean;
}) {
  const since =
    streaming?.startedAt ?? (run ? Date.parse(run.startedAt ?? run.createdAt ?? "") : NaN);
  const ms = useElapsedMs(Number.isNaN(since) ? null : since);
  return (
    <div
      role="status"
      aria-live="polite"
      className="space-y-1 rounded-md border border-border bg-muted px-2 py-2 text-sm"
    >
      <p className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden
          className="inline-block size-2 animate-pulse rounded-full bg-foreground/60"
        />
        <span className="font-medium">Claude is drafting this epic's tickets</span>
        {!Number.isNaN(since) && (
          <span className="text-xs text-muted-foreground tabular-nums">{elapsed(ms)}</span>
        )}
        {run && (
          <Link
            to="/p/$projectId/runs/$runId"
            params={{ projectId, runId: run.id }}
            className="text-xs underline underline-offset-2"
          >
            Run
          </Link>
        )}
      </p>
      {streaming?.text ? (
        <p className="whitespace-pre-wrap wrap-anywhere">{streaming.text}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Usually about a minute.{" "}
          {replacing ? "The new draft replaces the one below." : "It shows here when done."}
        </p>
      )}
    </div>
  );
}

/** The last direct draft's outcome when it needs saying: why it failed, or that a task took it. */
function DraftOutcome({ draft }: { draft: EpicDraft }) {
  if (draft.streaming) return null;
  if (draft.error) return <QueryError error={draft.error} what="the draft" />;
  const r = draft.result;
  if (!r || r.kind === "done") return null;
  if (r.kind === "task") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Direct drafting is off ({r.reason}), so an agent task drafts instead.
      </p>
    );
  }
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1 text-sm"
    >
      <span className="min-w-0 flex-1 wrap-anywhere">Couldn't draft: {r.reason}</span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-11 sm:h-8"
        onClick={() => void draft.start()}
      >
        Try again
      </Button>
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
  draft,
  direct,
}: {
  path: TicketPath;
  breakdown: EpicBreakdown;
  questions: Question[];
  drafting: Run | undefined;
  blocker: string | null;
  draft: EpicDraft;
  direct: EpicDraftStatus;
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
        draft={draft}
        direct={direct}
      />
    </div>
  );
}
