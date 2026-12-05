import { useEffect, useRef, useState } from "react";
import { BRIEF_CHAT_LIMITS, type BriefChatMessage, type BriefDraft } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { QueryError } from "@/components/Status";
import { fetchLabel } from "@/lib/brief-chat";
import { useClearBriefChat, useSendBriefChat, type BriefChatStreaming } from "@/lib/setup-queries";
import { DraftReview } from "./BriefNotes";
import { MainButton, StepCard } from "./StepCard";
import { Markdown } from "@/components/Markdown";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";

/**
 * The brief step's first page when chat with Claude is on (AI-421, ADR-0172): Andy sends his
 * notes, Claude's reply streams in seconds and its draft fills in place, with its questions; he
 * answers them in place (the last required answer redrafts, AI-502) and sends anything else as
 * the next round without leaving the page. "Use this draft" fills the form as the agent's draft
 * does. Nothing reaches the repo until he proposes the brief. A failed or refused turn says why and offers the agent draft.
 */
export function BriefChatPage({
  projectId,
  notes,
  onNotes,
  messages,
  draft,
  onUse,
  onSkip,
  onDone,
  onAgent,
  onRedraftRun,
}: {
  projectId: string;
  notes: string;
  onNotes: (notes: string) => void;
  messages: BriefChatMessage[];
  draft: BriefDraft | null;
  onUse: (answers: BriefDraft["output"]["answers"]) => void;
  onSkip: () => void;
  onDone: () => void;
  /** Switches the page to the draft-brief agent (the fallback). */
  onAgent: () => void;
  /** An answer's redraft fell back to a draft-brief task: the step follows it. */
  onRedraftRun: (runId: string) => void;
}) {
  const chat = useSendBriefChat(projectId);
  const clear = useClearBriefChat(projectId);
  const [more, setMore] = useState("");
  const started = messages.length > 0;
  const questions = draft?.output.questions ?? [];
  const next = started ? more.trim() : notes.trim();
  const canSend = next.trim() !== "" && !chat.sending;
  const sendIt = async () => {
    if (!canSend) return;
    const result = await chat.send(next);
    if (result?.kind === "done") setMore("");
  };
  const useIt = draft && !chat.sending ? () => onUse(draft.output.answers) : undefined;
  // The main button sends while there's something to send, else uses the draft.
  const main = canSend || !useIt ? sendIt : useIt;
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  const problem = chat.result?.kind === "done" ? chat.result.draftProblem : null;

  return (
    <StepCard
      step="brief"
      meta="page 1 of 5 · optional"
      title={started ? "Draft it with Claude" : "Start from your notes"}
      onSubmit={canSend || useIt ? () => void main() : undefined}
      hint={
        started
          ? "Answer what you can and send: Claude updates the draft in seconds. Use this draft when it reads right; you edit it on the next pages."
          : "Paste everything: ideas, links, docs. Claude reads them and the pages you link, then drafts every answer in seconds."
      }
      actions={
        <>
          <Button variant="outline" className="h-11 sm:h-9" onClick={onDone}>
            Save and finish later
          </Button>
          <Button variant="outline" className="h-11 sm:h-9" onClick={onSkip}>
            {draft ? "Go to the form" : "Skip, fill in by hand"}
          </Button>
          {draft && canSend && (
            <Button variant="outline" className="h-11 sm:h-9" onClick={useIt}>
              Use this draft
            </Button>
          )}
          <MainButton onClick={() => void main()} disabled={!canSend && !useIt}>
            {canSend || !useIt
              ? started
                ? chat.sending
                  ? "Sending…"
                  : "Send"
                : "Draft it with Claude"
              : "Use this draft"}
          </MainButton>
        </>
      }
    >
      {!started && (
        <Field
          label="Your notes"
          help="Links you paste let Claude open pages on those sites only. Private pages (sign-in needed) can't be read: paste their text."
        >
          <MarkdownTextarea
            value={notes}
            rows={12}
            maxLength={BRIEF_CHAT_LIMITS.message}
            placeholder="Ideas, goals, links, pasted docs, in any order"
            onChange={(e) => onNotes(e.target.value)}
            disabled={chat.sending}
            className="text-base sm:text-sm"
          />
        </Field>
      )}
      {(started || chat.streaming) && (
        <Conversation messages={messages} streaming={chat.streaming} />
      )}
      {failed && (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm"
        >
          <p>
            Claude couldn&apos;t answer: {failed}. Your message wasn&apos;t lost; send it again, or
            let the agent draft it (about 5 to 30 minutes).
          </p>
          <div>
            <Button variant="outline" className="h-11 sm:h-9" onClick={onAgent}>
              Use the agent draft instead
            </Button>
          </div>
        </div>
      )}
      {problem && (
        <p className="text-sm text-muted-foreground" role="status">
          {problem}.
        </p>
      )}
      {chat.error ? <QueryError error={chat.error} /> : null}
      {draft && started && (
        <DraftReview draft={draft} projectId={projectId} onRedraftRun={onRedraftRun} />
      )}
      {started && (
        <div className="flex flex-col gap-2">
          <Field
            label={questions.length > 0 ? "Anything else?" : "Your reply"}
            help="Optional. Links you add here can be opened too. Cmd+Enter sends."
          >
            <MarkdownTextarea
              autoGrow
              value={more}
              rows={2}
              maxLength={BRIEF_CHAT_LIMITS.message}
              placeholder="e.g. Goals: lead with offline mode; leave billing out"
              onChange={(e) => setMore(e.target.value)}
              className="text-base sm:text-sm"
            />
          </Field>
          <div>
            <Button
              variant="ghost"
              className="h-11 sm:h-9"
              disabled={chat.sending || clear.isPending}
              onClick={() => clear.mutate()}
            >
              Start the chat over
            </Button>
          </div>
          {clear.error && <QueryError error={clear.error} />}
        </div>
      )}
    </StepCard>
  );
}

/** The messages so far and the reply streaming in, newest at the bottom. */
function Conversation({
  messages,
  streaming,
}: {
  messages: BriefChatMessage[];
  streaming: BriefChatStreaming | null;
}) {
  const end = useRef<HTMLDivElement>(null);
  const size = messages.length + (streaming?.text.length ?? 0) + (streaming?.fetches.length ?? 0);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "nearest" });
  }, [size]);
  return (
    <div
      className="flex max-h-[28rem] flex-col gap-2 overflow-y-auto rounded-md border border-border p-3 text-sm"
      aria-label="Conversation with Claude"
    >
      {messages.map((m, i) => (
        <Bubble key={`${m.at}-${i}`} role={m.role} text={m.text} fetched={m.fetched} />
      ))}
      {streaming && (
        <>
          <Bubble role="user" text={streaming.message} fetched={[]} />
          <div className="flex flex-col gap-1" role="status" aria-live="polite">
            {streaming.fetches.map((f, i) => (
              <p key={`${f.url}-${i}`} className="text-xs text-muted-foreground">
                {f.ok ? "Read" : "Couldn't read"} {fetchLabel(f.url)}
              </p>
            ))}
            <div className="break-words rounded-md bg-muted p-2">
              {streaming.text ? (
                <Markdown breaks>{streaming.text}</Markdown>
              ) : (
                "Claude is thinking…"
              )}
            </div>
          </div>
        </>
      )}
      <div ref={end} />
    </div>
  );
}

/** Messages longer than this fold behind a plain excerpt (exported for tests). */
export const LONG = 400;

export function Bubble({
  role,
  text,
  fetched,
}: {
  role: "user" | "assistant";
  text: string;
  fetched: { url: string; ok: boolean }[];
}) {
  const mine = role === "user";
  const long = text.length > LONG;
  const [open, setOpen] = useState(false);
  return (
    <div className={mine ? "ml-6 self-end" : "mr-6"}>
      <p className="sr-only">{mine ? "You:" : "Claude:"}</p>
      {fetched.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Read {fetched.filter((f) => f.ok).length} of {fetched.length} pages:{" "}
          {fetched.map((f) => fetchLabel(f.url)).join(", ")}
        </p>
      )}
      <div className={`break-words rounded-md p-2 ${mine ? "bg-accent" : "bg-muted"}`}>
        {long ? (
          <details onToggle={(e) => setOpen(e.currentTarget.open)}>
            {/* Closed: a plain excerpt (a cut can split markdown). Open: the whole text once. */}
            <summary className="cursor-pointer">
              {open ? "Show less" : `${text.slice(0, LONG)}…`}
            </summary>
            <Markdown breaks>{text}</Markdown>
          </details>
        ) : (
          <Markdown breaks>{text}</Markdown>
        )}
      </div>
    </div>
  );
}
