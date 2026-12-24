import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import type {
  DraftQuestion,
  PlanChange,
  PlanChangeProposal,
  PlanChangeView,
} from "@andy/contracts";
import { InlineMarkdown, safeUrl } from "@/components/Markdown";
import { PageHeader } from "@/components/PageHeader";
import { ListSkeleton } from "@/components/PageSkeleton";
import { QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { ActionButton, type ButtonMutation } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { showsError } from "@/lib/live";
import { planChangeApprovalRunning } from "@andy/domain";
import {
  planApprovalProgress,
  usePlanApprovalFinished,
  usePlanChange,
  usePlanChangeWrites,
  useWaitingPlanChanges,
} from "@/lib/plan-change-queries";

/**
 * The plan change (AI-774; AI-765 "Plan this change") at `/p/<project>/plan`: the one proposal
 * that turns the project's edits into milestones, epics and the first epic's tickets. Top to
 * bottom: the questions, What / Why / How, then What gets created; the footer bar holds Discard,
 * Send back and the one primary, Approve plan change. All proposal text is model output: plain
 * text or the shared safe markdown renderer.
 */
export function PlanChangePage() {
  // Annotated: the router's param types read as `any` inside pages it imports (see ReviewsPage).
  const { projectId = "" }: { projectId?: string } = useParams({ strict: false });
  return (
    <section>
      <PageHeader title="Plan change" />
      <PlanChangeBody projectId={projectId} />
    </section>
  );
}

type Writes = ReturnType<typeof usePlanChangeWrites>;

export function PlanChangeBody({ projectId }: { projectId: string }) {
  const read = usePlanChange(projectId);
  const writes = usePlanChangeWrites(projectId);
  usePlanApprovalFinished(projectId, read.data?.planChange);
  if (read.isPending) return <ListSkeleton rows={6} />;
  if (showsError(read) || !read.data)
    return (
      <QueryError error={read.error} what="the plan change" onRetry={() => void read.refetch()} />
    );
  const view = read.data;
  const pc = view.planChange;
  // Every write's error shows here, under the page, so its ActionButtons pass showError={false}.
  const errors = [writes.draft, writes.answer, writes.approve, writes.sendBack, writes.discard]
    .map((m) => m.error)
    .filter(Boolean);
  return (
    <div className="max-w-3xl space-y-4 pt-4">
      <Body projectId={projectId} view={view} pc={pc} writes={writes} />
      {errors.map((e, i) => (
        <QueryError key={i} error={e} />
      ))}
    </div>
  );
}

function Body({
  projectId,
  view,
  pc,
  writes,
}: {
  projectId: string;
  view: PlanChangeView;
  pc: PlanChange | null;
  writes: Writes;
}) {
  if (writes.draft.isPending || pc?.status === "drafting")
    return (
      <FooterBar line="It lands in the inbox when it is ready; you can leave this page.">
        <p role="status" className="mr-auto text-sm">
          Drafting…
        </p>
        <ActionButton
          mutation={writes.discard}
          pending="Discarding…"
          done={false}
          showError={false}
          variant="ghost"
          className="h-11 sm:h-8"
        >
          Cancel draft
        </ActionButton>
      </FooterBar>
    );
  if (pc?.status === "failed")
    return (
      <section aria-label="Drafting stopped" className="space-y-2">
        <h3 className="heading-section">Drafting stopped</h3>
        {pc.reason && (
          <p className="text-sm text-destructive">
            <InlineMarkdown>{pc.reason}</InlineMarkdown>
          </p>
        )}
        <p className="text-sm text-muted-foreground">Your edits are kept.</p>
        <FooterBar line="Try again drafts the plan change from your edits.">
          <ActionButton
            mutation={writes.discard}
            pending="Discarding…"
            done={false}
            showError={false}
            variant="ghost"
            className="h-11 sm:h-8"
          >
            Discard
          </ActionButton>
          <ActionButton
            mutation={writes.draft}
            pending="Drafting…"
            done={false}
            showError={false}
            className="ml-auto h-11 sm:h-8"
          >
            Try again
          </ActionButton>
        </FooterBar>
      </section>
    );
  if (pc && (pc.status === "approved" || pc.status === "approving"))
    return <Receipt pc={pc} writes={writes} />;
  if (pc?.status === "proposed" && pc.proposal)
    return <Proposal view={view} pc={pc} proposal={pc.proposal} writes={writes} />;
  // None yet, or discarded: offer Plan this change while edits wait.
  if (view.pendingEdits === 0) return <NoEdits projectId={projectId} />;
  return (
    <EmptyState
      title={`${view.pendingEdits} ${view.pendingEdits === 1 ? "edit" : "edits"} not planned yet.`}
      description={view.blocked ?? "Plan this change drafts milestones, epics and first tickets."}
      action={
        <ActionButton
          mutation={writes.draft}
          pending="Drafting…"
          done={false}
          showError={false}
          className="h-11 sm:h-9"
          disabled={view.blocked !== null}
        >
          Plan this change
        </ActionButton>
      }
    />
  );
}

/** Nothing to plan (AI-1009): the empty state's main button is the page where edits start. */
function NoEdits({ projectId }: { projectId: string }) {
  return (
    <EmptyState
      title="No edits to plan."
      description="Edit a section on the Product or Architecture page; it waits here to be planned."
      action={
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button asChild className="h-11 sm:h-9">
            <Link to="/p/$projectId/product" params={{ projectId }}>
              Open the Product page
            </Link>
          </Button>
          <Link
            to="/p/$projectId/architecture"
            params={{ projectId }}
            className="text-sm underline"
          >
            Architecture
          </Link>
        </div>
      }
    />
  );
}

function Proposal({
  view,
  pc,
  proposal,
  writes,
}: {
  view: PlanChangeView;
  pc: PlanChange;
  proposal: PlanChangeProposal;
  writes: Writes;
}) {
  const [note, setNote] = useState<string | null>(null);
  const epics = proposal.milestones.reduce((n, m) => n + m.epics.length, 0);
  const line = view.outOfDate
    ? "A section changed since this draft: redraft it before approving."
    : view.openRequired > 0
      ? `Answer ${view.openRequired} required ${view.openRequired === 1 ? "question" : "questions"} to approve.`
      : `Approve opens the docs PR and creates ${proposal.milestones.length} milestone ${plural(proposal.milestones.length, "change")}, ${epics} ${plural(epics, "epic")} and ${proposal.tickets.length} ${plural(proposal.tickets.length, "ticket")}.`;
  const busy = writes.approve.isPending || writes.sendBack.isPending || writes.discard.isPending;
  return (
    <>
      {proposal.questions.length > 0 && (
        <section aria-label="Questions" className="space-y-2">
          <h3 className="heading-section">Questions</h3>
          <ol className="divide-y divide-border rounded-md border border-border">
            {proposal.questions.map((q, i) => (
              <Question
                key={`${i}:${q.question}`}
                question={q}
                answer={pc.answers[String(i)] ?? null}
                index={i}
                save={writes.answer}
              />
            ))}
          </ol>
        </section>
      )}
      <section aria-label="Overview" className="space-y-1 text-sm">
        <p>
          <span className="font-medium">What:</span> {proposal.overview.what}
        </p>
        <p>
          <span className="font-medium">Why:</span> {proposal.overview.why}
        </p>
        <p>
          <span className="font-medium">How:</span> {proposal.overview.how}
        </p>
      </section>
      <CreatedTree proposal={proposal} />
      {note !== null && (
        <form className="flex gap-2" onSubmit={(e) => e.preventDefault()}>
          <Input
            aria-label="What to change"
            autoComplete="off"
            value={note}
            maxLength={2000}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What should the redraft change?"
            className="h-11 text-base sm:h-8 sm:text-sm"
          />
          <ActionButton
            type="submit"
            variant="outline"
            className="h-11 sm:h-8"
            mutation={writes.sendBack}
            variables={note.trim()}
            disabled={!note.trim() || busy}
            pending="Sending…"
            done={false}
            showError={false}
            onDone={() => setNote(null)}
          >
            Send back
          </ActionButton>
        </form>
      )}
      <FooterBar line={line}>
        <ActionButton
          mutation={writes.discard}
          pending="Discarding…"
          done={false}
          showError={false}
          variant="ghost"
          className="h-11 sm:h-8"
          disabled={busy}
        >
          Discard
        </ActionButton>
        {note === null && (
          <Button
            type="button"
            variant="outline"
            className="ml-auto h-11 sm:h-8"
            disabled={busy}
            onClick={() => setNote("")}
          >
            Send back
          </Button>
        )}
        {view.outOfDate ? (
          <ActionButton
            mutation={writes.draft}
            pending="Drafting…"
            done={false}
            showError={false}
            className={note === null ? "h-11 sm:h-8" : "ml-auto h-11 sm:h-8"}
            disabled={busy}
          >
            Redraft
          </ActionButton>
        ) : (
          <ActionButton
            mutation={writes.approve}
            pending="Approving…"
            done={false}
            showError={false}
            className={note === null ? "h-11 sm:h-8" : "ml-auto h-11 sm:h-8"}
            disabled={busy || view.openRequired > 0}
          >
            Approve plan change
          </ActionButton>
        )}
      </FooterBar>
    </>
  );
}

/** One question: required ones start unpicked, optional ones show the recommendation picked. */
export function Question({
  question,
  answer,
  index,
  save,
}: {
  question: DraftQuestion;
  answer: string | null;
  /** The question's place in the draft, which the answer write names. */
  index: number;
  /** Saves an answer; the page lists its error with the other writes' (AI-1128). */
  save: ButtonMutation<unknown, { index: number; text: string }>;
}) {
  const picked = answer ?? (question.required ? null : question.recommendation.answer);
  return (
    <li aria-label={`Question: ${question.question}`} className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-start gap-2">
        <Badge variant={question.required ? "attention" : "default"}>
          {question.required ? "Required" : "Optional"}
        </Badge>
        <InlineMarkdown className="font-medium">{question.question}</InlineMarkdown>
      </div>
      <ul aria-label="Answers" className="space-y-1">
        {question.options.map((o) => {
          const chosen = picked === o.label;
          return (
            <li key={o.label} className="flex flex-wrap items-center gap-2">
              <ActionButton
                size="sm"
                variant="outline"
                aria-pressed={chosen}
                className={chosen ? "h-11 border-selected-edge bg-selected sm:h-8" : "h-11 sm:h-8"}
                mutation={save}
                variables={{ index, text: o.label }}
                pending="Saving…"
                done={false}
                showError={false}
              >
                {o.label}
                {o.label === question.recommendation.answer && (
                  <Badge variant="success">Recommended</Badge>
                )}
              </ActionButton>
              <InlineMarkdown className="text-muted-foreground">{o.consequence}</InlineMarkdown>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

const ACTION_LABEL = { add: "Add", change: "Change", drop: "Drop" } as const;

/** What gets created: milestones, their epics, and the first epic's tickets with size. */
function CreatedTree({ proposal }: { proposal: PlanChangeProposal }) {
  // The first new epic gets the drafted tickets; later ones get theirs when each comes up.
  const firstAt =
    proposal.ticketsFor?.kind === "new" ? proposal.milestones.findIndex((m) => m.epics.length) : -1;
  return (
    <section aria-label="What gets created" className="space-y-2">
      <h3 className="heading-section">What gets created</h3>
      {proposal.milestones.length === 0 && proposal.tickets.length === 0 && (
        <p className="text-sm text-muted-foreground">Only the docs PR: nothing new to build.</p>
      )}
      <ul className="space-y-2 text-sm">
        {proposal.milestones.map((m, mi) => (
          <li key={`${mi}:${m.name}`} className="space-y-1">
            <p className="flex flex-wrap items-center gap-2">
              <Badge variant={m.action === "drop" ? "danger" : "default"}>
                {ACTION_LABEL[m.action]}
              </Badge>
              <span className="font-medium">{m.name}</span>
              <span className="text-muted-foreground">{m.outcome}</span>
            </p>
            {m.epics.length > 0 && (
              <ul className="ml-4 space-y-1 border-l border-border pl-3">
                {m.epics.map((e, ei) => {
                  const first = mi === firstAt && ei === 0;
                  return (
                    <li key={`${ei}:${e.title}`} className="space-y-1">
                      <p>
                        <span className="font-medium">{e.title}</span>{" "}
                        <span className="text-muted-foreground">{e.outcome}</span>
                      </p>
                      {first ? (
                        <TicketList proposal={proposal} />
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          Tickets drafted when it comes up.
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {proposal.ticketsFor?.kind === "existing" && (
        <div className="space-y-1 text-sm">
          <p className="font-medium">Tickets for {proposal.ticketsFor.epicKey}</p>
          <TicketList proposal={proposal} />
        </div>
      )}
    </section>
  );
}

function TicketList({ proposal }: { proposal: PlanChangeProposal }) {
  return (
    <ul aria-label="Tickets" className="ml-4 space-y-0.5 border-l border-border pl-3">
      {proposal.tickets.map((t, i) => (
        <li key={`${i}:${t.title}`} className="flex items-center gap-2">
          <span className="min-w-0 truncate">{t.title}</span>
          <span className="ml-auto font-mono text-xs text-muted-foreground tabular-nums">
            {t.size}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * After approval: what was created, with the docs PR's link. AI-896: while an approval runs (in
 * the background, or another tab's) its progress; one that stopped part way offers Finish
 * approval, which resumes it.
 */
function Receipt({ pc, writes }: { pc: PlanChange; writes: Writes }) {
  const created = pc.created;
  const pr = created?.pullRequest ?? null;
  const href = pr ? safeUrl(pr.url) : null;
  const approving = pc.status === "approving";
  const running = approving && planChangeApprovalRunning(pc, new Date());
  return (
    <section aria-label="Approved" className="space-y-2 text-sm">
      <h3 className="heading-section">
        {running
          ? "Approving in the background"
          : approving
            ? "Approval stopped part way"
            : "Plan change approved"}
      </h3>
      {approving && (
        <p role="status" className="tabular-nums text-muted-foreground">
          {planApprovalProgress(pc)}
          {running ? ". You can leave this page." : "."}
        </p>
      )}
      <ul className="space-y-1">
        {pr && (
          <li>
            Docs PR:{" "}
            {href ? (
              <a href={href} target="_blank" rel="noreferrer" className="underline">
                PR #{pr.number}
              </a>
            ) : (
              `PR #${pr.number}`
            )}
          </li>
        )}
        {!approving && (
          <>
            <li className="tabular-nums">
              {created?.milestoneIds.length ?? 0}{" "}
              {plural(created?.milestoneIds.length ?? 0, "milestone")}
            </li>
            <li className="tabular-nums">
              {created?.epicIds.length ?? 0} {plural(created?.epicIds.length ?? 0, "epic")}
            </li>
            <li className="tabular-nums">
              {created?.ticketIds.length ?? 0} {plural(created?.ticketIds.length ?? 0, "ticket")}
            </li>
          </>
        )}
      </ul>
      {approving && !running && (
        <FooterBar line="Finish approval carries on from the last record created.">
          <ActionButton
            mutation={writes.approve}
            pending="Approving…"
            done={false}
            showError={false}
            className="ml-auto h-11 sm:h-8"
          >
            Finish approval
          </ActionButton>
        </FooterBar>
      )}
    </section>
  );
}

/** The footer bar: the grey line left, then the buttons (Discard furthest left, primary right). */
function FooterBar({ line, children }: { line: string; children: React.ReactNode }) {
  return (
    <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-border bg-background py-2">
      <p className="w-full text-xs text-muted-foreground sm:w-auto sm:flex-1">{line}</p>
      {children}
    </div>
  );
}

const plural = (n: number, word: string) => (n === 1 ? word : `${word}s`);

/** Inbox rows (AI-774): one per waiting plan change, linking to its page. */
export function PlanChangesWaiting({ projectId }: { projectId?: string | undefined }) {
  const { shown, error, refetch } = useWaitingPlanChanges(projectId);
  if (error)
    return (
      <QueryError error={error} what="the plan changes waiting" onRetry={() => void refetch()} />
    );
  if (shown.length === 0) return null;
  return (
    <section aria-label="Plan changes" className="space-y-1">
      <ul className="space-y-0.5">
        {shown.map((w) => (
          <li key={w.projectId}>
            <Link
              to="/p/$projectId/plan"
              params={{ projectId: w.projectId }}
              data-nav-item
              data-nav-open
              className="flex min-h-11 flex-col justify-center rounded-md px-2 py-1 hover:bg-muted sm:min-h-8"
            >
              <span className="min-w-0 truncate text-sm">
                <span className="font-mono text-xs text-muted-foreground">{w.projectKey}:</span>{" "}
                {w.status === "failed"
                  ? "Plan change: drafting stopped"
                  : "Plan change: answer and approve"}
              </span>
              <span className="truncate text-xs text-muted-foreground">{w.summary}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
