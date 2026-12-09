import { useEffect, useRef, useState } from "react";
import { TicketKey } from "@/components/TicketKey";
import { IDEATE_CHAT_LIMITS, type IdeateChatDraft, type IdeateChatView } from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { useClearIdeateChat, useRecordIdeateChat, useSendIdeateChat } from "@/lib/ideate-queries";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";

/**
 * Ideate with Claude (AI-433, ADR-0180): Andy types an idea, Claude replies in seconds and
 * proposes an epic with its spec draft; he asks for changes over more rounds and records it when
 * it is right. Nothing is created before he records. Replies and the proposal are untrusted model
 * text: plain text, never markdown or links.
 */
export function IdeateChat({
  projectId,
  view,
  onAgent,
  onClose,
}: {
  projectId: string;
  view: IdeateChatView;
  /** Switches the form to the ideate agent task (the fallback). */
  onAgent: () => void;
  onClose: () => void;
}) {
  const chat = useSendIdeateChat(projectId);
  const clear = useClearIdeateChat(projectId);
  const record = useRecordIdeateChat(projectId);
  const [text, setText] = useState("");
  const messages = view.chat?.messages ?? [];
  const started = messages.length > 0 || chat.streaming !== null;
  const busy = chat.sending || record.isPending || clear.isPending;
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  const problem = chat.result?.kind === "done" ? chat.result.draftProblem : null;

  const send = async () => {
    const message = text.trim();
    if (!message || busy) return;
    const done = await chat.send(message);
    // A failed turn keeps the message in the box, so sending again is one click.
    if (done?.kind === "done") setText("");
  };

  if (record.data) {
    const made = record.data;
    const ticket = made.outcome === "epic" ? made.epic : made.ticket;
    const pr = made.outcome === "epic" ? made.specPullRequest : null;
    return (
      <section aria-label="Shape an idea with Claude" className={PANEL}>
        <p role="status">
          Recorded: <TicketKey ticketKey={ticket.key} /> is in Ideas.{" "}
          {pr ? (
            <a href={pr.url} target="_blank" rel="noreferrer" className="underline">
              Spec draft PR #{pr.number}
            </a>
          ) : (
            "The spec draft PR couldn't be opened; the epic's comment says why."
          )}
        </p>
        <Button type="button" variant="outline" size="sm" className={BUTTON} onClick={onClose}>
          Close
        </Button>
      </section>
    );
  }

  return (
    <form
      aria-label="Shape an idea with Claude"
      className={PANEL}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {started && <Conversation messages={messages} streaming={chat.streaming} />}
      {view.draft && <Proposal draft={view.draft} />}
      {problem && (
        <p role="status" className="text-muted-foreground">
          {problem}.
        </p>
      )}
      {failed && (
        <p role="alert" className="rounded-md border border-border p-2">
          Claude couldn&apos;t answer: {failed}. Your message wasn&apos;t lost; send it again.
        </p>
      )}
      <Field label={started ? "Ask Claude for changes" : "Idea"}>
        <MarkdownTextarea
          name="message"
          autoComplete="off"
          maxLength={IDEATE_CHAT_LIMITS.message}
          className="text-base sm:text-sm"
          value={text}
          disabled={chat.sending}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
          }}
        />
      </Field>
      <p className="text-xs text-muted-foreground">
        Claude reads the brief and proposes an epic with a spec draft. Each message is one paid
        Claude turn, within your spend caps. Nothing is created until you record it.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          variant={view.draft ? "outline" : "default"}
          className={BUTTON}
          disabled={!text.trim() || busy}
        >
          {chat.sending ? "Claude is answering…" : "Send to Claude"}
        </Button>
        {view.draft && (
          <Button
            type="button"
            size="sm"
            className={BUTTON}
            disabled={busy}
            onClick={() =>
              record.mutate(undefined, {
                onSuccess: (made) =>
                  toast({
                    title: `Recorded ${made.outcome === "epic" ? made.epic.key : made.ticket.key} in Ideas`,
                  }),
              })
            }
          >
            {record.isPending ? "Recording…" : "Record epic"}
          </Button>
        )}
        {view.chat && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={BUTTON}
            disabled={busy}
            onClick={() => clear.mutate()}
          >
            Start over
          </Button>
        )}
        <Button type="button" variant="ghost" size="sm" className={BUTTON} onClick={onAgent}>
          Use an agent task instead
        </Button>
        <Button type="button" variant="ghost" size="sm" className={BUTTON} onClick={onClose}>
          Close
        </Button>
      </div>
      {chat.error ? <QueryError error={chat.error} /> : null}
      {record.error && <QueryError error={record.error} />}
      {clear.error && <QueryError error={clear.error} />}
    </form>
  );
}

const PANEL = "max-w-2xl space-y-2 rounded-lg border border-border bg-raised p-3 text-sm";
const BUTTON = "h-11 sm:h-8";

/** The messages so far and the reply streaming in, newest at the bottom. */
function Conversation({
  messages,
  streaming,
}: {
  messages: NonNullable<IdeateChatView["chat"]>["messages"];
  streaming: { message: string; text: string } | null;
}) {
  const end = useRef<HTMLDivElement>(null);
  const size = messages.length + (streaming?.text.length ?? 0);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "nearest" });
  }, [size]);
  return (
    <div
      className="flex max-h-80 flex-col gap-2 overflow-y-auto rounded-md border border-border p-2"
      aria-label="Conversation with Claude"
    >
      {messages.map((m, i) => (
        <Bubble key={`${m.at}-${i}`} mine={m.role === "user"} text={m.text} />
      ))}
      {streaming && (
        <>
          <Bubble mine text={streaming.message} />
          <p
            className="mr-6 whitespace-pre-wrap break-words rounded-md bg-muted p-2"
            role="status"
            aria-live="polite"
          >
            {streaming.text || "Claude is reading the brief…"}
          </p>
        </>
      )}
      <div ref={end} />
    </div>
  );
}

function Bubble({ mine, text }: { mine: boolean; text: string }) {
  return (
    <div className={mine ? "ml-6 self-end" : "mr-6"}>
      <p className="sr-only">{mine ? "You:" : "Claude:"}</p>
      <Markdown breaks className={`break-words rounded-md p-2 ${mine ? "bg-accent" : "bg-muted"}`}>
        {text}
      </Markdown>
    </div>
  );
}

/** What recording will create: the epic, and the spec draft folded away. */
function Proposal({ draft }: { draft: IdeateChatDraft }) {
  const { epic, spec } = draft.proposal;
  return (
    <section
      aria-label="Proposed epic"
      className="space-y-2 rounded-md border border-border bg-background p-3"
    >
      <p className="text-xs text-muted-foreground">Proposed epic</p>
      <h3 className="break-words font-medium">{epic.title}</h3>
      <Markdown breaks>{epic.outcome}</Markdown>
      <details>
        <summary className="cursor-pointer">
          {epic.acceptanceCriteria.length} acceptance criteria, {epic.slices.length} candidate
          tickets
        </summary>
        <ul className="mt-1 list-disc space-y-1 break-words pl-5">
          {epic.acceptanceCriteria.map((c, i) => (
            <li key={i}>
              <InlineMarkdown>{c}</InlineMarkdown>
            </li>
          ))}
        </ul>
        <ol className="mt-2 list-decimal space-y-1 break-words pl-5">
          {epic.slices.map((s, i) => (
            <li key={i}>
              {s.title}: <InlineMarkdown>{s.summary}</InlineMarkdown>
            </li>
          ))}
        </ol>
      </details>
      <details>
        <summary className="cursor-pointer break-all">Spec draft: {spec.path}</summary>
        <Markdown className="mt-1 max-h-80 overflow-auto">{spec.markdown}</Markdown>
      </details>
    </section>
  );
}
