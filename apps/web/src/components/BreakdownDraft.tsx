import { useEffect, useState, type ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BreakdownQuestion, EpicBreakdown, Question } from "@andy/contracts";
import { breakdownQuestionPlacement } from "@andy/domain";
import { RejectControls } from "@/components/ProjectPlan";
import { QuestionCard } from "@/components/QuestionCard";
import { QueryError } from "@/components/Status";
import { TypeMarker } from "@/components/TicketMarkers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { unwrap, useApi } from "@/lib/api";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { kickAutoPlan } from "@/lib/auto-plan-kick";
import { scrollIntoViewGently } from "@/lib/motion";

/**
 * A waiting epic breakdown (AI-526): each question sits on the drafted ticket it changes, so Andy
 * answers it beside what it decides. On top, how many are answered and a jump list of the open
 * ones; then the questions about the whole epic; then each drafted ticket with its own questions
 * (answerable in place) and an open count; then Approve and Send back. A question that changes
 * several tickets sits on the first and is linked from the others. Which tickets a question changes
 * is read from its wording (`breakdownQuestionTickets`), and the page says so. Every drafted field is
 * untrusted agent output: plain text, never markdown (QuestionCard renders safe markdown only).
 */

type TicketPath = { projectId: string; ticketId: string };

/** The page anchor of one breakdown question, for the jump list and the inbox's links. */
export const questionAnchor = (questionId: string) => `bq-${questionId}`;

/** One asked question: what the draft said, what is stored, and where it sits. */
type Asked = {
  id: string;
  index: number;
  drafted: BreakdownQuestion | undefined;
  stored: Question | undefined;
  home: number | null;
  others: number[];
};

const isOpen = (a: Asked) => a.stored?.status === "open";

export function askedQuestions(breakdown: EpicBreakdown, questions: Question[]): Asked[] {
  const placement = breakdownQuestionPlacement(breakdown.proposal);
  return breakdown.questionIds.map((id, index) => ({
    id,
    index,
    drafted: breakdown.proposal.questions[index],
    stored: questions.find((q) => q.id === id),
    home: placement[index]?.home ?? null,
    others: placement[index]?.others ?? [],
  }));
}

/** "Scaffold the web app" as the page numbers it: "4. Scaffold the web app". */
const ticketName = (breakdown: EpicBreakdown, index: number) =>
  `${index + 1}. ${breakdown.proposal.tickets[index]?.title ?? "?"}`;

export function WaitingDraft({
  path,
  breakdown,
  questions,
  redraft,
  busy = false,
  onSentBack,
}: {
  path: TicketPath;
  breakdown: EpicBreakdown;
  questions: Question[];
  /** The redraft line: a direct draft's progress, the running task's link, "Redraft with answers", or nothing. */
  redraft: ReactNode;
  /** A direct redraft is running (AI-527): Approve and Send back wait. */
  busy?: boolean;
  /** After Send back: the redraft starts at once (AI-527). */
  onSentBack?: () => void;
}) {
  const asked = askedQuestions(breakdown, questions);
  useScrollToQuestion(asked.length > 0 && questions.length > 0);
  const epicWide = asked.filter((a) => a.home === null);
  return (
    <div className="space-y-3 text-sm">
      <QuestionsOverview asked={asked} />
      {redraft}
      <Markdown breaks>{breakdown.proposal.summary}</Markdown>
      {epicWide.length > 0 && (
        <section
          aria-label="Questions about the whole epic"
          className="space-y-2 rounded-md border border-border p-2"
        >
          <h4 className="text-xs font-medium text-muted-foreground">Whole epic</h4>
          {epicWide.map((a) => (
            <AskedQuestion key={a.id} asked={a} breakdown={breakdown} />
          ))}
        </section>
      )}
      <DraftedTickets breakdown={breakdown} asked={asked} />
      <Decide path={path} breakdown={breakdown} busy={busy} onSentBack={onSentBack} />
    </div>
  );
}

/**
 * The questions at a glance: answered of asked, required ones still open, what the draft does
 * meanwhile, and each open question as a link to where it sits.
 */
function QuestionsOverview({ asked }: { asked: Asked[] }) {
  if (asked.length === 0) return null;
  const open = asked.filter(isOpen);
  const answered = asked.filter((a) => a.stored?.status === "answered").length;
  const requiredOpen = open.filter((a) => a.drafted?.required).length;
  return (
    <section
      aria-label="Question progress"
      className="space-y-2 rounded-md border border-border bg-raised p-2"
    >
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium tabular-nums">
          {answered} of {asked.length} questions answered
        </span>
        {requiredOpen > 0 && (
          <Badge variant="attention">
            {requiredOpen} required {requiredOpen === 1 ? "waits" : "wait"}
          </Badge>
        )}
      </p>
      <progress
        aria-label="Questions answered"
        max={asked.length}
        value={asked.length - open.length}
        className="h-1.5 w-full overflow-hidden rounded-full accent-primary"
      />
      <p className="text-muted-foreground">
        {requiredOpen > 0
          ? "The draft uses the recommendations until you answer. Answering the last required question redrafts it with your answers."
          : open.length > 0
            ? "The draft uses the recommendations where a question is unanswered. You can approve it now."
            : "Every question is answered or withdrawn."}{" "}
        Each question sits on the ticket its wording names (read from the text, so check it).
      </p>
      {open.length > 0 && (
        <ul aria-label="Open questions" className="space-y-0.5">
          {open.map((a) => (
            <li key={a.id}>
              <a
                href={`#${questionAnchor(a.id)}`}
                onClick={(e) => {
                  e.preventDefault();
                  jumpTo(a.id);
                }}
                className="flex min-h-11 flex-wrap items-center gap-x-2 rounded-md px-1 py-0.5 hover:bg-muted sm:min-h-8"
              >
                <InlineMarkdown noLinks className="min-w-0 flex-1 wrap-anywhere">
                  {a.drafted?.question ?? a.stored?.text ?? ""}
                </InlineMarkdown>
                <span className="text-xs text-muted-foreground">
                  {a.home === null ? "Whole epic" : `On ${a.home + 1}.`}
                  {a.drafted?.required ? " · Required" : ""}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Scrolls a question into view and moves focus to it, so a keyboard user lands there too. */
function jumpTo(questionId: string) {
  const el = document.getElementById(questionAnchor(questionId));
  if (!el) return;
  scrollIntoViewGently(el, { block: "start" });
  el.focus({ preventScroll: true });
  history.replaceState(null, "", `#${questionAnchor(questionId)}`);
}

/** A link from elsewhere (the inbox) names a question in the hash: scroll to it once it renders. */
function useScrollToQuestion(ready: boolean) {
  const hash = useRouterState({ select: (s) => s.location.hash });
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (done || !ready || !hash.startsWith("bq-")) return;
    const el = document.getElementById(hash);
    if (!el) return;
    el.scrollIntoView({ block: "start" });
    setDone(true);
  }, [hash, ready, done]);
}

/** One question in place: Required or Optional, then the card that answers it. */
function AskedQuestion({ asked: a, breakdown }: { asked: Asked; breakdown: EpicBreakdown }) {
  const required = a.drafted?.required ?? false;
  return (
    <div id={questionAnchor(a.id)} tabIndex={-1} className="scroll-mt-16 outline-none">
      {a.stored ? (
        <QuestionCard
          question={a.stored}
          heading={
            <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant={required && isOpen(a) ? "attention" : "default"}>
                {required ? "Required" : "Optional"}
              </Badge>
              {a.others.length > 0 && (
                <span>Also names {a.others.map((i) => ticketName(breakdown, i)).join("; ")}</span>
              )}
            </p>
          }
        />
      ) : (
        // The stored question hasn't loaded (or was removed): the draft's own words.
        <p className="rounded-md border border-border p-2 wrap-anywhere">
          <InlineMarkdown>{a.drafted?.question ?? ""}</InlineMarkdown>{" "}
          <span className="text-muted-foreground">
            The draft uses:{" "}
            <InlineMarkdown>{a.drafted?.recommendation.answer ?? ""}</InlineMarkdown>
          </span>
        </p>
      )}
    </div>
  );
}

/** The drafted tickets, each with its questions in place and how many are open. */
function DraftedTickets({ breakdown, asked }: { breakdown: EpicBreakdown; asked: Asked[] }) {
  const { tickets } = breakdown.proposal;
  return (
    <ol aria-label="Drafted tickets" className="space-y-2">
      {tickets.map((t, i) => {
        const here = asked.filter((a) => a.home === i);
        const elsewhere = asked.filter((a) => a.others.includes(i));
        const mine = [...here, ...elsewhere];
        const open = mine.filter(isOpen);
        const requiredOpen = open.filter((a) => a.drafted?.required).length;
        return (
          <li
            key={i}
            aria-label={`${i + 1}. ${t.title}`}
            className={`space-y-1 rounded-md border bg-raised p-2 ${requiredOpen > 0 ? "border-attention/60" : "border-border"}`}
          >
            <p className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-mono text-xs text-muted-foreground tabular-nums">{i + 1}.</span>
              <InlineMarkdown className="min-w-0 flex-1 font-medium wrap-anywhere">
                {t.title}
              </InlineMarkdown>
              {mine.length > 0 && <QuestionCount open={open.length} required={requiredOpen} />}
              <TypeMarker type={t.type} />
              <Badge>{t.size}</Badge>
            </p>
            <p className="text-xs text-muted-foreground">
              Size: <InlineMarkdown>{t.sizeReason}</InlineMarkdown>
            </p>
            <Markdown breaks className="wrap-anywhere">
              {t.body}
            </Markdown>
            <ul aria-label="Acceptance criteria" className="list-disc space-y-0.5 pl-5">
              {t.acceptanceCriteria.map((c, j) => (
                <li key={j} className="wrap-anywhere">
                  <InlineMarkdown>{c}</InlineMarkdown>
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
                Blocked by: {t.blockedBy.map((b) => ticketName(breakdown, b)).join("; ")}
              </p>
            )}
            {mine.length > 0 && (
              <div
                role="group"
                aria-label={`Questions on ${i + 1}. ${t.title}`}
                className="space-y-2 pt-1"
              >
                {here.map((a) => (
                  <AskedQuestion key={a.id} asked={a} breakdown={breakdown} />
                ))}
                {elsewhere.map((a) => (
                  <p key={a.id} className="text-xs text-muted-foreground wrap-anywhere">
                    Also named by a question on {a.home === null ? "?" : `${a.home + 1}.`}:{" "}
                    <a
                      href={`#${questionAnchor(a.id)}`}
                      onClick={(e) => {
                        e.preventDefault();
                        jumpTo(a.id);
                      }}
                      className="text-foreground underline underline-offset-2"
                    >
                      <InlineMarkdown noLinks>
                        {a.drafted?.question ?? a.stored?.text ?? ""}
                      </InlineMarkdown>
                    </a>
                    {isOpen(a) ? "" : " (answered)"}
                  </p>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** "2 questions open · 1 required", or "Questions answered". */
function QuestionCount({ open, required }: { open: number; required: number }) {
  if (open === 0) return <Badge variant="success">Questions answered</Badge>;
  return (
    <Badge variant={required > 0 ? "attention" : "default"}>
      {open} {open === 1 ? "question" : "questions"} open
      {required > 0 ? ` · ${required} required` : ""}
    </Badge>
  );
}

/** Approve (into Ideas or Up next) or Send back with a note, which redrafts at once (AI-527). */
function Decide({
  path,
  breakdown,
  busy,
  onSentBack,
}: {
  path: TicketPath;
  breakdown: EpicBreakdown;
  busy: boolean;
  onSentBack?: () => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const { tickets } = breakdown.proposal;
  const approving = breakdown.status === "approving";
  // AI-482, AI-639: approve and send on (Ready, else Up next), so auto-build and auto-refine take them.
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
      if (body.decision === "rejected") onSentBack?.();
      // AI-546: the next epic's draft may be due (auto-plan; the cap or a dial held it back).
      kickAutoPlan(api, queryClient, path.projectId);
      await queryClient.invalidateQueries();
    },
  });
  return (
    <div className="space-y-3">
      <Checkbox
        label="Send on to build"
        description="Ready ones go to Ready for auto-build; the rest to Up next for auto-refine, in this order. Off: they land in Ideas."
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
