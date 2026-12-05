import { useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BREAKDOWN_LIMITS,
  type EpicBreakdown,
  type EpicDraftStatus,
  type Milestone,
  type Question,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { isInFlight } from "@andy/domain";
import { MILESTONE_STATUS } from "@/components/MilestoneControls";
import { RejectControls } from "@/components/ProjectPlan";
import { QueryError } from "@/components/Status";
import { TypeMarker } from "@/components/TicketMarkers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { unwrap, useApi } from "@/lib/api";
import { useElapsedMs, useEpicDraft, type EpicDraft } from "@/lib/epic-draft";
import { elapsed } from "@/lib/format";
import { useLivePoll } from "@/lib/live";
import { useMilestones, useRuns, useTicketQuestions } from "@/lib/queries";

/**
 * Epic breakdowns (AI-383, ADR-0155): on a top-level epic's panel, "Draft tickets" starts a
 * plan-epic agent task; its drafted tickets wait here (and in the inbox) until Andy approves them
 * (they land under the epic in Ideas) or sends them back with a note. A draft's open decisions
 * (AI-481) are questions on the epic, answered on its panel or in the inbox; the last required
 * answer redrafts with the answers. Every drafted field is untrusted agent output: shown as plain
 * text, never markdown.
 *
 * AI-527 (ADR-0205): with chat on, Draft, Redraft and Send back draft directly on Claude: the panel
 * shows the reply streaming and the time so far, and the new draft lands in place in about a
 * minute. With chat off they start the plan-epic agent task, as before, and say why.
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
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  const breakdown = useEpicBreakdown(path);
  const milestones = useMilestones(ticket.projectId);
  const runs = useRuns(path);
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
  } else if (!breakdown.data || !milestones.data || !runs.data) {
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
    const inFlight = runs.data.find(
      (r) => (r.step === "plan-epic" || r.step === "epic-chat") && isInFlight(r, new Date()),
    );
    const drafting = inFlight?.step === "plan-epic" ? inFlight : undefined;
    const chatRun = inFlight?.step === "epic-chat" ? inFlight : undefined;
    const live = draft.streaming !== null || chatRun !== undefined;
    const milestone = milestones.data.find((m) => m.id === ticket.milestoneId);
    const blocker = draftBlocker(ticket, milestones.data);
    const waiting = current && (current.status === "proposed" || current.status === "approving");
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
          <>
            {progress}
            <BreakdownQuestions
              path={path}
              breakdown={current}
              questions={questions.data ?? []}
              drafting={drafting}
              busy={live}
              blocker={blocker}
              draft={draft}
              direct={direct}
            />
            <WaitingBreakdown
              path={path}
              breakdown={current}
              busy={live}
              onSentBack={() => void draft.start()}
            />
          </>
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
                Sent back: <span className="whitespace-pre-wrap">{current.reason}</span>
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
    <section aria-label="Breakdown" className="space-y-2 rounded-md border border-border p-3">
      <h3 className="text-sm font-medium">Breakdown</h3>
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
 * A waiting draft's questions (AI-481): each with Required or Optional and its answer, or that it
 * waits (answer it in Open questions above, or in the inbox). While the redraft runs, its task's
 * link; when it could not start on its own (a cap), "Redraft with answers". A draft that asked
 * nothing offers "Redraft with questions" (AI-517).
 */
function BreakdownQuestions({
  path,
  breakdown,
  questions,
  drafting,
  busy,
  blocker,
  draft,
  direct,
}: {
  path: TicketPath;
  breakdown: EpicBreakdown;
  questions: Question[];
  drafting: Run | undefined;
  /** A direct draft is running: its progress shows above, so no Redraft button. */
  busy: boolean;
  blocker: string | null;
  draft: EpicDraft;
  direct: EpicDraftStatus;
}) {
  const none = breakdown.questionIds.length === 0;
  if (none && breakdown.status !== "proposed" && !drafting) return null;
  const rows = breakdown.questionIds.map((id, i) => ({
    id,
    drafted: breakdown.proposal.questions[i],
    stored: questions.find((q) => q.id === id),
  }));
  const requiredOpen = rows.filter(
    (r) => r.drafted?.required && r.stored?.status === "open",
  ).length;
  const ready = breakdown.status === "proposed" && redraftReady(breakdown, questions);
  return (
    <div className="space-y-2 text-sm">
      {none && !drafting && !busy && (
        <p>
          This draft asked you no questions, so any open decision in it was chosen for you. Redraft
          it to have them asked.
        </p>
      )}
      {rows.length > 0 && (
        <>
          <p>
            {requiredOpen > 0
              ? `${requiredOpen} required ${requiredOpen === 1 ? "question waits" : "questions wait"} for you. The draft below uses the recommendations; answering the last required one redrafts it with your answers.`
              : "The draft below uses the recommendations where a question is unanswered."}
          </p>
          <ul aria-label="Breakdown questions" className="space-y-1">
            {rows.map((r) => (
              <li key={r.id} className="rounded-md border border-border p-2">
                <p className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {r.drafted?.question ?? r.stored?.text}
                  </span>
                  <Badge>{r.drafted?.required ? "Required" : "Optional"}</Badge>
                </p>
                <p className="text-xs text-muted-foreground wrap-anywhere">
                  {r.stored?.status === "answered"
                    ? `Answered: ${r.stored.answer ?? ""}`
                    : r.stored?.status === "withdrawn"
                      ? `Withdrawn; the draft uses: ${r.drafted?.recommendation.answer ?? ""}`
                      : `Waiting for you; the draft uses: ${r.drafted?.recommendation.answer ?? ""}`}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
      {drafting ? (
        <p role="status">
          <Link
            to="/p/$projectId/runs/$runId"
            params={{ projectId: path.projectId, runId: drafting.id }}
            className="underline underline-offset-2"
          >
            Agent task · plan-epic
          </Link>{" "}
          is redrafting {none ? "and asking its open decisions" : "with your answers"}. The new
          draft replaces this one.
        </p>
      ) : (
        ready &&
        !busy && (
          <StartDraft
            path={path}
            blocker={blocker}
            roadmap={false}
            again
            redraft={none ? "questions" : "answers"}
            draft={draft}
            direct={direct}
          />
        )
      )}
    </div>
  );
}

/**
 * A waiting draft: the summary, each drafted ticket, then Approve and Send back. Sending back
 * redrafts at once (AI-527); while a redraft runs the controls wait.
 */
function WaitingBreakdown({
  path,
  breakdown,
  busy,
  onSentBack,
}: {
  path: TicketPath;
  breakdown: EpicBreakdown;
  busy: boolean;
  onSentBack: () => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const { tickets } = breakdown.proposal;
  const approving = breakdown.status === "approving";
  // AI-482: approve into Up next, so auto-refine starts on the tickets in draft order.
  const [upNext, setUpNext] = useState(breakdown.toUpNext);
  const decide = useMutation({
    mutationFn: async (
      body: { decision: "approved"; upNext: boolean } | { decision: "rejected"; reason: string },
    ) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/tickets/{ticketId}/breakdown/decision", {
          params: { path },
          body,
        }),
      ),
    onSuccess: async (_, body) => {
      // The redraft starts first, so the panel goes straight from the draft to its progress.
      if (body.decision === "rejected") onSentBack();
      await queryClient.invalidateQueries();
    },
  });
  return (
    <div className="space-y-3 text-sm">
      <p className="whitespace-pre-wrap">{breakdown.proposal.summary}</p>
      <ol aria-label="Drafted tickets" className="space-y-2">
        {tickets.map((t, i) => (
          <li
            key={i}
            aria-label={`${i + 1}. ${t.title}`}
            className="space-y-1 rounded-md border border-border bg-raised p-2"
          >
            <p className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-mono text-xs text-muted-foreground tabular-nums">{i + 1}.</span>
              <span className="min-w-0 flex-1 font-medium wrap-anywhere">{t.title}</span>
              <TypeMarker type={t.type} />
              <Badge>{t.size}</Badge>
            </p>
            <p className="text-xs whitespace-pre-wrap text-muted-foreground">
              Size: {t.sizeReason}
            </p>
            <p className="whitespace-pre-wrap wrap-anywhere">{t.body}</p>
            <ul aria-label="Acceptance criteria" className="list-disc space-y-0.5 pl-5">
              {t.acceptanceCriteria.map((c, j) => (
                <li key={j} className="whitespace-pre-wrap wrap-anywhere">
                  {c}
                </li>
              ))}
            </ul>
            {t.touches.length > 0 && (
              <p className="text-xs text-muted-foreground wrap-anywhere">
                Touches: {t.touches.join(", ")}
              </p>
            )}
            {t.blockedBy.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Blocked by:{" "}
                {t.blockedBy.map((b) => `${b + 1}. ${tickets[b]?.title ?? "?"}`).join("; ")}
              </p>
            )}
          </li>
        ))}
      </ol>
      <Checkbox
        label="Send to Up next"
        description="Auto-refine starts on them in this order. Off: they land in Ideas."
        checked={upNext}
        disabled={decide.isPending || approving || busy}
        onCheckedChange={(on) => setUpNext(on === true)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          className="h-11 sm:h-8"
          disabled={decide.isPending || busy}
          onClick={() => decide.mutate({ decision: "approved", upNext })}
        >
          {approving
            ? `Finish approval: ${breakdown.ticketIds.length} of ${tickets.length} tickets created`
            : `Approve: create ${tickets.length} ${tickets.length === 1 ? "ticket" : "tickets"}`}
        </Button>
        {!approving && (
          <RejectControls
            decide={(reason) => decide.mutate({ decision: "rejected", reason })}
            pending={decide.isPending || busy}
            action="Send back"
            inputLabel="Note for the next draft"
            placeholder="What to change? (required)"
          />
        )}
      </div>
      {decide.error && <QueryError error={decide.error} />}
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
