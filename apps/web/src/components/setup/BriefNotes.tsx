import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { BRIEF_DRAFT_LIMITS, linkedHostsOf, type BriefDraft } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Textarea } from "@/components/ui/input";
import { Linkify } from "@/components/Linkify";
import { QueryError } from "@/components/Status";
import { toast } from "@/components/ui/toast";
import { composeFeedback } from "@/lib/brief-draft";
import { isActiveRun, useRun } from "@/lib/queries";
import { useStartBriefDraft } from "@/lib/setup-queries";
import { MainButton, StepCard } from "./StepCard";

/**
 * The brief step's first page (AI-412, ADR-0167): Andy pastes his notes (ideas, links, docs);
 * a draft-brief agent task reads them, the repo and pages on the hosts they link, and drafts
 * every answer with a research summary, sources and questions. He uses the draft to fill the
 * form, or redrafts with feedback. Skipping goes straight to the form, as before.
 */
export function NotesPage({
  chatOff = null,
  onChat,
  projectId,
  notes,
  onNotes,
  draftRun,
  onDraftRun,
  agentDraft,
  agentDraftError,
  onUse,
  onSkip,
  onDone,
}: {
  /** Why chat with Claude is off (AI-421); null when it's on or not known yet. */
  chatOff?: string | null;
  /** Back to the chat, when Andy switched to the agent from it. */
  onChat?: () => void;
  projectId: string;
  notes: string;
  onNotes: (notes: string) => void;
  /** The draft-brief task started from this browser and not yet seen to end. */
  draftRun: string | null;
  onDraftRun: (runId: string | null) => void;
  agentDraft: BriefDraft | null;
  agentDraftError: unknown;
  onUse: (answers: BriefDraft["output"]["answers"]) => void;
  onSkip: () => void;
  onDone: () => void;
}) {
  const start = useStartBriefDraft(projectId);
  const [feedback, setFeedback] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const composed = composeFeedback(
    feedback,
    agentDraft?.output.questions ?? [],
    answers,
    BRIEF_DRAFT_LIMITS.feedback,
  );
  // AI-419: the control plane also adds discovery's links, which this page doesn't read.
  const linked = linkedHostsOf(notes, ...Object.values(answers), feedback);
  const hosts = linked.slice(0, BRIEF_DRAFT_LIMITS.fetchHosts);
  const pastCap = linked.length - hosts.length;
  const running = draftRun !== null;
  const canDraft = notes.trim() !== "" && !running && !start.isPending;
  // AI-419: one action. A redraft sends the current notes, plus answers and feedback if any.
  const draftIt = () => {
    if (!canDraft) return;
    start.mutate(
      {
        notes: notes.trim(),
        ...(agentDraft && composed ? { feedback: composed } : {}),
      },
      {
        onSuccess: (run) => {
          onDraftRun(run.id);
          setFeedback("");
          setAnswers({});
          toast({ title: "Drafting the brief", description: "About 5 to 30 minutes." });
        },
      },
    );
  };

  return (
    <StepCard
      step="brief"
      meta="page 1 of 5 · optional"
      title="Start from your notes"
      onSubmit={agentDraft && !running ? () => onUse(agentDraft.output.answers) : undefined}
      hint="Paste everything: ideas, links, docs. An agent reads them, the repo and pages on the sites you link, then drafts every answer for you to edit. Saved in this browser as you type."
      actions={
        <>
          <Button variant="outline" className="h-11 sm:h-9" onClick={onDone}>
            Save and finish later
          </Button>
          <Button variant="outline" className="h-11 sm:h-9" onClick={onSkip}>
            {agentDraft ? "Go to the form" : "Skip, fill in by hand"}
          </Button>
          {agentDraft ? (
            <MainButton onClick={() => onUse(agentDraft.output.answers)} disabled={running}>
              Use this draft
            </MainButton>
          ) : (
            <MainButton onClick={draftIt} disabled={!canDraft}>
              Draft it for me
            </MainButton>
          )}
        </>
      }
    >
      {chatOff && (
        <p className="text-sm text-muted-foreground" role="status">
          Chat with Claude is off: {chatOff}. Turn it on in{" "}
          <Link
            to="/p/$projectId/settings"
            params={{ projectId }}
            hash="routing"
            className="underline"
          >
            this project&apos;s routing settings
          </Link>{" "}
          to draft in seconds; the agent below takes 5 to 30 minutes.
        </p>
      )}
      {onChat && (
        <div>
          <Button variant="ghost" className="h-11 sm:h-9" onClick={onChat}>
            Back to the chat with Claude
          </Button>
        </div>
      )}
      <Field
        label="Your notes"
        help={
          hosts.length > 0 ? (
            <>
              The agent may open pages on:{" "}
              {hosts.map((h, i) => (
                <span key={h}>
                  {i > 0 && ", "}
                  <a
                    href={`https://${h}`}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="underline"
                  >
                    {h}
                  </a>
                </span>
              ))}
              .
              {pastCap > 0 &&
                ` ${pastCap} more past the cap of ${BRIEF_DRAFT_LIMITS.fetchHosts} won't be opened: links come first, so prefer https:// links.`}{" "}
              Sites linked in your answers below and in discovery count too. Private pages (sign-in
              needed) can&apos;t be read: paste their text.
            </>
          ) : (
            "Optional. Links you paste (here, in your answers or in discovery) let the agent open pages on those sites only."
          )
        }
      >
        <Textarea
          value={notes}
          rows={12}
          maxLength={BRIEF_DRAFT_LIMITS.notes}
          placeholder="Ideas, goals, links, pasted docs, in any order"
          onChange={(e) => onNotes(e.target.value)}
          className="text-base sm:text-sm"
        />
      </Field>
      {running && (
        <DraftRunStatus projectId={projectId} runId={draftRun} onEnded={() => onDraftRun(null)} />
      )}
      {agentDraft && (
        <DraftReview
          draft={agentDraft}
          answers={answers}
          onAnswer={(q, a) => setAnswers((all) => ({ ...all, [q]: a }))}
        />
      )}
      {agentDraft && (
        <div className="flex flex-col gap-2">
          <Field
            label="Anything else to change?"
            help="Optional. Redraft sends your current notes, your answers above and this."
          >
            <Textarea
              value={feedback}
              rows={3}
              maxLength={BRIEF_DRAFT_LIMITS.feedback}
              placeholder="e.g. Goals: lead with offline mode; leave billing out"
              onChange={(e) => setFeedback(e.target.value)}
              className="text-base sm:text-sm"
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className="h-11 sm:h-9"
              disabled={!canDraft}
              onClick={draftIt}
            >
              Redraft
            </Button>
          </div>
        </div>
      )}
      {start.error && <QueryError error={start.error} />}
      {agentDraftError ? <QueryError error={agentDraftError} /> : null}
    </StepCard>
  );
}

/** The running task's state; when it ends, the draft is read again and the step told. */
function DraftRunStatus({
  projectId,
  runId,
  onEnded,
}: {
  projectId: string;
  runId: string;
  onEnded: () => void;
}) {
  const run = useRun(projectId, runId);
  const queryClient = useQueryClient();
  const data = run.data;
  const ended = data !== undefined && !isActiveRun(data);
  const told = useRef(false);
  useEffect(() => {
    if (!ended || told.current) return;
    told.current = true;
    void queryClient.invalidateQueries({ queryKey: ["brief-draft", projectId] });
    if (data.status === "succeeded") toast({ title: "The brief draft is ready" });
    else
      toast({
        title: "Drafting the brief didn't finish",
        description: data.error ?? `It ${data.status}.`,
      });
    onEnded();
  }, [ended, data, projectId, queryClient, onEnded]);
  if (run.error) return <QueryError error={run.error} />;
  return (
    <p className="text-sm text-muted-foreground" role="status">
      {data?.status === "running" ? "Drafting the brief…" : "Drafting the brief: queued…"} You can
      leave this page; the draft shows here when it lands.
    </p>
  );
}

/** The agent's questions, sources and research summary, beside the draft it filled. */
export function DraftReview({
  draft,
  answers,
  onAnswer,
}: {
  draft: BriefDraft;
  answers: Record<string, string>;
  onAnswer: (question: string, answer: string) => void;
}) {
  const { questions, sources, research } = draft.output;
  const when = new Date(draft.draftedAt).toLocaleString();
  return (
    <div className="flex flex-col gap-3 rounded-md border border-border p-3 text-sm">
      <p className="font-medium">Draft from {when}</p>
      {questions.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="font-medium">Questions for you</p>
          {questions.map((q) => (
            <Field key={q} label={<Linkify>{q}</Linkify>} help="Optional">
              <Textarea
                value={answers[q] ?? ""}
                rows={2}
                maxLength={BRIEF_DRAFT_LIMITS.question}
                placeholder="Your answer"
                onChange={(e) => onAnswer(q, e.target.value)}
                className="text-base sm:text-sm"
              />
            </Field>
          ))}
        </div>
      )}
      {sources.length > 0 && (
        <details>
          <summary className="cursor-pointer">
            Sources: {sources.filter((s) => s.read).length} of {sources.length} read
          </summary>
          <ul className="list-disc pl-5">
            {sources.map((s) => (
              <li key={s.ref} className="break-words">
                <span className={s.read ? "" : "text-muted-foreground"}>
                  {s.read ? "Read" : "Not read"}: <Linkify>{s.ref}</Linkify>
                </span>{" "}
                · <Linkify>{s.note}</Linkify>
              </li>
            ))}
          </ul>
        </details>
      )}
      <details>
        <summary className="cursor-pointer">Research summary</summary>
        <pre className="whitespace-pre-wrap break-words font-sans">
          <Linkify>{research}</Linkify>
        </pre>
      </details>
    </div>
  );
}
