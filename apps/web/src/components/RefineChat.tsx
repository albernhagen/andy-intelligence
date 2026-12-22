import { ChatOffNote } from "@/components/ChatOffNote";
import { useEffect, useRef, useState } from "react";
import { TicketKey } from "@/components/TicketKey";
import {
  REFINE_CHAT_LIMITS,
  type RefineChatApplyResult,
  type RefineChatDraft,
  type RefineChatGap,
  type RefineChatView,
  type Ticket,
} from "@andy/contracts";
import { refineChatReply, shouldAsk } from "@andy/domain";
import { QueryError } from "@/components/Status";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";
import { queuedMessage, useStartRun } from "@/lib/queries";
import {
  useApplyRefineChat,
  useClearRefineChat,
  useRefineChat,
  useSendRefineChat,
} from "@/lib/refine-chat-queries";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";

/**
 * Refine a ticket in a chat with Claude (AI-436, ADR-0187), on the ticket's panel: Claude reads
 * the ticket, the brief, the architecture overview and the repo's file list, and every round
 * shows the fields it proposes and what is still a guess. Andy answers each gap in place. The
 * proposal is a draft until he applies it: then the ticket gets its fields, the gaps still open
 * are asked or assumed by refine's own rule, and the chat goes. With chat off, or after a failed
 * turn, the panel says why and offers the refine agent task. Replies and the proposal are
 * untrusted model text: plain text, never markdown or links.
 */

/** The first message when Andy starts with no note of his own. */
export const START_MESSAGE = "Refine this ticket.";

/** Whether the panel asks for this ticket's refine chat at all: a backlog ticket that isn't an epic. */
/** The chat's anchor: a Needs-you box's "Refine with Claude" links here (AI-656). */
export const REFINE_CHAT_ID = "refine-chat";

export function refineChatApplies(t: Pick<Ticket, "stage" | "type" | "archived">): boolean {
  return t.stage === "backlog" && t.type !== "epic" && !t.archived;
}

export function RefineChat({ ticket }: { ticket: Ticket }) {
  const projectId = ticket.projectId;
  const view = useRefineChat(projectId, ticket.id, refineChatApplies(ticket));
  const clear = useClearRefineChat(projectId);
  const data = view.data;
  if (!data) return view.error ? <QueryError error={view.error} what="the refine chat" /> : null;
  // Not refinable now (Ideas, an open question, a task running) and no chat: nothing to say;
  // the panel already shows why.
  if (data.problem && !data.chat) return null;
  return (
    <section id={REFINE_CHAT_ID} aria-label="Refine with Claude" className="space-y-2 scroll-mt-4">
      <h3 className="heading-section">Refine with Claude</h3>
      {data.busyWith ? (
        <div className={NOTE}>
          <p>
            A refine chat for{" "}
            <TicketKey
              projectId={projectId}
              ticketKey={data.busyWith.key}
              title={data.busyWith.title}
              keyClassName=""
              className="underline"
            />{" "}
            is under way. Apply it or start it over first: one refine chat at a time.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ActionButton
              mutation={clear}
              variables={data.busyWith.ticketId}
              pending="Discarding…"
              done={false}
              variant="outline"
              size="sm"
              className={BUTTON}
            >
              Discard that chat
            </ActionButton>
          </div>
        </div>
      ) : !data.status.on && !data.chat ? (
        <ChatOff ticket={ticket} reason={data.status.reason} />
      ) : (
        <Chat ticket={ticket} view={data} />
      )}
    </section>
  );
}

const NOTE = "rounded-lg border border-border bg-raised p-3 text-sm";
const PANEL = "space-y-3 rounded-lg border border-border bg-raised p-3 text-sm";
const BUTTON = "h-11 sm:h-8";

/** The refine agent task, offered where the chat can't answer. */
function RefineTask({ ticket }: { ticket: Ticket }) {
  const start = useStartRun({ projectId: ticket.projectId, ticketId: ticket.id });
  // Ideas are never refined by a task (ADR-0075); the chat works there (AI-632), the task doesn't.
  if (ticket.upNextRank === null)
    return (
      <p className="text-muted-foreground">
        The refine agent task runs once {ticket.key} is in Up next.
      </p>
    );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ActionButton
        mutation={start}
        variables={{ step: "refine" }}
        pending="Starting…"
        done={false}
        variant="outline"
        size="sm"
        className={BUTTON}
        disabled={start.isSuccess}
      >
        {start.isSuccess
          ? queuedMessage(start.data)
            ? "Refine task queued"
            : "Refine task started"
          : "Start refine task instead"}
      </ActionButton>
    </div>
  );
}

function ChatOff({ ticket, reason }: { ticket: Ticket; reason: string }) {
  return (
    <div className={`${NOTE} space-y-2`}>
      <ChatOffNote
        projectId={ticket.projectId}
        reason={reason}
        gain="to refine in seconds; the refine agent task below takes a few minutes"
        className=""
      />
      <RefineTask ticket={ticket} />
    </div>
  );
}

function Chat({ ticket, view }: { ticket: Ticket; view: RefineChatView }) {
  const projectId = ticket.projectId;
  const chat = useSendRefineChat(projectId, ticket.id);
  const clear = useClearRefineChat(projectId);
  const apply = useApplyRefineChat(projectId, ticket.id);
  const [note, setNote] = useState("");
  // AI-911: each box starts with the gap's default, Claude's recommendation; Andy edits only what
  // he disagrees with. Edits belong to one proposal, so a new one starts from its own defaults.
  const [edits, setEdits] = useState<{ runId: string | null; values: (string | undefined)[] }>({
    runId: null,
    values: [],
  });
  const messages = view.chat?.messages ?? [];
  const started = messages.length > 0 || chat.streaming !== null;
  const busy = chat.sending || clear.isPending || apply.isPending;
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  const problem = chat.result?.kind === "done" ? chat.result.draftProblem : null;
  const gaps = view.draft?.proposal.gaps ?? [];
  // AI-950: with nothing left to ask, applying is the next step, so it leads; not after a failed
  // turn or a refused draft, where the stored proposal may miss Andy's last message.
  const settled = Boolean(view.draft) && gaps.length === 0 && !chat.sending && !failed && !problem;
  const runId = view.draft?.runId ?? null;
  const edited = edits.runId === runId ? edits.values : [];
  const answers = gaps.map((g, i) => edited[i] ?? g.assumption);
  const composed = started
    ? refineChatReply(
        gaps.map((g) => g.question),
        answers,
        note,
      )
    : START_MESSAGE;
  const tooLong = composed.length > REFINE_CHAT_LIMITS.message;
  const asks = gaps.filter(shouldAsk).length;

  const send = async () => {
    if (!composed || tooLong || busy) return;
    const done = await chat.send(composed);
    // A failed turn keeps what Andy typed, so sending again is one click.
    if (done?.kind === "done") {
      setNote("");
      setEdits({ runId: null, values: [] });
    }
  };

  return (
    <form
      aria-label="Refine chat"
      className={PANEL}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {!started && apply.data && <Applied result={apply.data} />}
      {!started && (
        <p>
          Claude proposes this ticket&apos;s type, size, risk, scope and acceptance criteria in
          seconds, and asks what it would have to guess. It reads the ticket, the brief, the
          architecture overview and the repo&apos;s file names; it can&apos;t open files.
        </p>
      )}
      {started && <Conversation messages={messages} streaming={chat.streaming} />}
      {view.draft && <Proposal draft={view.draft} ticket={ticket} />}
      {problem && (
        <p role="status" className="text-muted-foreground">
          {problem}.
        </p>
      )}
      {(failed || (!view.status.on && view.chat)) && (
        <div role="alert" className="space-y-2 rounded-md border border-border p-2">
          <p>
            {failed
              ? `Claude couldn't answer: ${failed}. ${started ? "What you typed wasn't lost; send" : "Try"} it again, or use the refine agent task.`
              : `Chat with Claude is off now: ${view.status.on ? "" : view.status.reason}. Apply what you have, or use the refine agent task.`}
          </p>
          <RefineTask ticket={ticket} />
        </div>
      )}
      {started && gaps.length > 0 && (
        <fieldset className="space-y-3" disabled={chat.sending}>
          <legend className="font-medium">What Claude would have to guess</legend>
          <p className="text-xs text-muted-foreground">
            Each answer starts as Claude&apos;s recommendation. Change only what you disagree with,
            or clear an answer to leave it open, then send.
          </p>
          {gaps.map((gap, i) => (
            <Gap
              key={`${runId}-${i}`}
              index={i}
              gap={gap}
              value={answers[i] ?? ""}
              onChange={(value) => {
                const next = [...edited];
                next[i] = value;
                setEdits({ runId, values: next });
              }}
            />
          ))}
        </fieldset>
      )}
      {started && (
        <Field
          label={
            gaps.length > 0
              ? "Anything else, or what to change (optional)"
              : "Ask Claude for changes"
          }
        >
          <MarkdownTextarea
            name="message"
            autoComplete="off"
            maxLength={REFINE_CHAT_LIMITS.message}
            className="text-base sm:text-sm"
            value={note}
            disabled={chat.sending}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
            }}
          />
        </Field>
      )}
      {tooLong && (
        <p role="alert">
          That is over {REFINE_CHAT_LIMITS.message.toLocaleString("en-US")} characters in all:
          shorten an answer.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Each message is one paid Claude turn, within your spend caps. Nothing changes on the ticket
        until you apply the proposal.
      </p>
      {settled && (
        <p role="status" className="rounded-md border border-primary bg-background p-2">
          <span className="font-medium">Nothing left to ask.</span> The ticket hasn&apos;t changed
          yet: press Apply to the ticket to write this proposal, or send Claude a change first.
        </p>
      )}
      {view.draft && (
        <p className="text-xs text-muted-foreground">
          Apply writes the proposed fields over the ticket&apos;s own.
          {gaps.length > 0 &&
            ` Of the ${count(gaps.length, "guess")} still open, ${applyPreview(asks)}`}{" "}
          With nothing left to ask, the ticket moves to Ready.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          variant={settled ? "outline" : "default"}
          className={BUTTON}
          disabled={!composed || tooLong || busy}
        >
          {chat.sending
            ? "Claude is answering…"
            : !started
              ? "Refine with Claude"
              : gaps.length > 0
                ? "Send answers"
                : "Send to Claude"}
        </Button>
        {view.draft && (
          <ActionButton
            mutation={apply}
            pending="Applying…"
            done={false}
            variant={settled ? "default" : "outline"}
            size="sm"
            className={BUTTON}
            disabled={busy}
          >
            Apply to the ticket
          </ActionButton>
        )}
        {view.chat && (
          <ActionButton
            mutation={clear}
            variables={ticket.id}
            pending="Clearing…"
            done={false}
            variant="ghost"
            size="sm"
            className={BUTTON}
            disabled={busy}
          >
            Start over
          </ActionButton>
        )}
      </div>
      {chat.error ? <QueryError error={chat.error} /> : null}
    </form>
  );
}

/** What an apply does with the open gaps; the ticket's question caps can turn an ask into an assumption. */
const applyPreview = (asks: number) =>
  asks === 0
    ? "all would be recorded as assumptions."
    : `up to ${asks} would be asked as ${asks === 1 ? "a question" : "questions"} on the ticket (fewer if its question caps are reached) and the rest recorded as assumptions.`;

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}es`}`;

/** What an apply just did, shown where the chat was. */
function Applied({ result }: { result: RefineChatApplyResult }) {
  return (
    <p
      role="status"
      className="whitespace-pre-wrap rounded-md border border-border bg-background p-2"
    >
      Applied to the ticket: {result.asked} asked, {result.assumed} assumed.
      {result.notice ? ` ${result.notice}` : ""}
    </p>
  );
}

/** One gap: the question, its context, options and default, and a place to answer it. */
export function Gap({
  index,
  gap,
  value,
  onChange,
}: {
  index: number;
  gap: RefineChatGap;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <Field label={`${index + 1}. ${gap.question}`}>
        <MarkdownTextarea
          name={`answer-${index}`}
          autoComplete="off"
          rows={2}
          className="text-base sm:text-sm"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </Field>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer break-words">
          Why Claude recommends it{" "}
          <span>
            (if cleared or not sent,{" "}
            {shouldAsk(gap) ? "asked on the ticket" : "recorded as an assumption"})
          </span>
        </summary>
        <Markdown breaks className="mt-1">
          {gap.context}
        </Markdown>
        {gap.options.length > 0 && (
          <ul className="mt-1 list-disc break-words pl-5">
            {gap.options.map((o, i) => (
              <li key={i}>
                <InlineMarkdown>{o.label}</InlineMarkdown>:{" "}
                <InlineMarkdown>{o.consequence}</InlineMarkdown>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-1 break-words">
          Claude recommends: <InlineMarkdown>{gap.recommendation.answer}</InlineMarkdown>.{" "}
          <InlineMarkdown>{gap.recommendation.reason}</InlineMarkdown>
        </p>
      </details>
    </div>
  );
}

/** The messages so far and the reply streaming in, newest at the bottom. */
function Conversation({
  messages,
  streaming,
}: {
  messages: NonNullable<RefineChatView["chat"]>["messages"];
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
            {streaming.text || "Claude is reading the ticket and the repo's file list…"}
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

/** "now M" beside a proposed value that would replace a different one on the ticket. */
function Now({ value, proposed }: { value: string | null; proposed: string }) {
  if (value === null || value === proposed) return null;
  return <span className="text-xs text-muted-foreground"> (now {value})</span>;
}

/** The draft: the summary, the proposed scores with their reasons, and the lists. */
function Proposal({ draft, ticket }: { draft: RefineChatDraft; ticket: Ticket }) {
  const p = draft.proposal;
  return (
    <section
      aria-label="Proposal so far"
      className="space-y-2 rounded-md border border-border bg-background p-3"
    >
      <p className="text-xs text-muted-foreground">Proposal so far</p>
      <Markdown breaks>{p.summary}</Markdown>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 break-words">
        <dt className="text-muted-foreground">Type</dt>
        <dd>
          {p.type}
          <Now value={ticket.type} proposed={p.type} />
        </dd>
        <dt className="text-muted-foreground">Size</dt>
        <dd>
          {p.size}
          <Now value={ticket.size} proposed={p.size} />:{" "}
          <InlineMarkdown>{p.sizeReason}</InlineMarkdown>
        </dd>
        <dt className="text-muted-foreground">Risk</dt>
        <dd>
          {p.risk}
          <Now value={ticket.risk} proposed={p.risk} />:{" "}
          <InlineMarkdown>{p.riskReason}</InlineMarkdown>
        </dd>
        <dt className="text-muted-foreground">Confidence</dt>
        <dd>
          {p.confidence}
          <Now value={ticket.confidence} proposed={p.confidence} />:{" "}
          <InlineMarkdown>{p.confidenceReason}</InlineMarkdown>
        </dd>
        <dt className="text-muted-foreground">Product impact</dt>
        <dd>
          {p.productImpact}
          <Now value={ticket.productImpact} proposed={p.productImpact} />:{" "}
          <InlineMarkdown>{p.productImpactReason}</InlineMarkdown>
        </dd>
        <dt className="text-muted-foreground">Architecture impact</dt>
        <dd>
          {p.architectureImpact}
          <Now value={ticket.architectureImpact} proposed={p.architectureImpact} />:{" "}
          <InlineMarkdown>{p.architectureImpactReason}</InlineMarkdown>
        </dd>
      </dl>
      <Items label="Acceptance criteria" items={p.acceptanceCriteria} open />
      {/* ADR-0270: the criteria the post-deploy check would look at, once applied. */}
      <Items
        label="Checked after deploy"
        items={p.acceptanceCriteria.filter((c) => (p.postDeployCriteria ?? []).includes(c))}
      />
      <Items label="Out of scope" items={p.outOfScope} />
      <Items label="Touches" items={p.touches} />
      {p.body && (
        <details>
          <summary className="cursor-pointer">New description</summary>
          <Markdown className="mt-1 max-h-80 overflow-auto">{p.body}</Markdown>
        </details>
      )}
    </section>
  );
}

function Items({ label, items, open = false }: { label: string; items: string[]; open?: boolean }) {
  if (items.length === 0) return null;
  return (
    <details open={open}>
      <summary className="cursor-pointer">
        {label} ({items.length})
      </summary>
      <ul className="mt-1 list-disc space-y-1 break-words pl-5">
        {items.map((item, i) => (
          <li key={i}>
            <InlineMarkdown>{item}</InlineMarkdown>
          </li>
        ))}
      </ul>
    </details>
  );
}
