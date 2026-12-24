import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  SECTION_CHAT_LIMITS,
  type StoredChatMessage,
  type ChatStatus,
  type SectionChatProposal,
} from "@andy/contracts";
import { SECTIONS } from "@andy/domain";
import { Markdown } from "@/components/Markdown";
import { QueryError } from "@/components/Status";
import { ActionButton, type ButtonMutation } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { useAskActions, useAskForChanges, useSendAsk } from "@/lib/ask-for-changes";

/**
 * Ask for changes (AI-742, the AI-765 design's one chat box): the bar at the bottom of the
 * Product and Architecture pages. Andy types an ask; the reply streams and proposes new text for
 * named sections, each stored at once as an edit the page shows in place, with Keep, Change it
 * (asks again about that section) and Discard. A refused, failed or off turn says why. Built to be
 * reused by every chat in the product; the copy names no model provider.
 */
export function AskForChanges({ projectId }: { projectId: string }) {
  const view = useAskForChanges(projectId);
  const ask = useSendAsk(projectId);
  const { settle, clear } = useAskActions(projectId);
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const messages = view.data?.chat?.messages ?? [];
  const proposals = view.data?.proposals ?? [];
  const off = offReason(view.data?.status);
  const canSend = text.trim() !== "" && !ask.sending && !off;
  const started = messages.length > 0 || proposals.length > 0;

  const send = async () => {
    if (!canSend) return;
    const result = await ask.send(text.trim());
    if (result?.kind === "done") setText("");
  };
  const changeIt = (p: SectionChatProposal) => {
    setText(`Change ${SECTIONS[p.sectionId].title}: `);
    box.current?.focus();
  };

  return (
    <div
      role="region"
      aria-label="Ask for changes"
      className="sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 mt-6 space-y-2 border-t border-border bg-background py-2 sm:bottom-0"
    >
      {started && (
        <ChatLog
          projectId={projectId}
          messages={messages}
          proposals={proposals}
          settle={settle}
          onChange={changeIt}
        />
      )}
      <Notices
        streaming={ask.streaming}
        off={off}
        result={ask.result}
        errors={[{ error: ask.error }, { error: view.error, what: "the chat" }]}
      />
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <label className="sr-only" htmlFor={`ask-${projectId}`}>
          Ask for changes
        </label>
        <textarea
          id={`ask-${projectId}`}
          ref={box}
          rows={1}
          value={text}
          maxLength={SECTION_CHAT_LIMITS.message}
          disabled={Boolean(off)}
          placeholder="Ask for changes, e.g. rewrite Users for clinic managers"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          className="min-h-11 flex-1 resize-y rounded-md border border-input bg-background px-3 py-2 text-sm sm:min-h-9"
        />
        {started && (
          <ActionButton
            mutation={clear}
            pending="Clearing…"
            done={false}
            variant="ghost"
            className="h-11 sm:h-9"
            disabled={ask.sending}
          >
            Start the chat over
          </ActionButton>
        )}
        <Button type="submit" variant="outline" className="h-11 sm:h-9" disabled={!canSend}>
          {ask.sending ? "Sending…" : "Send"}
        </Button>
      </form>
    </div>
  );
}

type SendAsk = ReturnType<typeof useSendAsk>;

function offReason(status: ChatStatus | undefined): string | null {
  return status && !status.on ? status.reason : null;
}

/** The Keep or Discard write on a proposed edit; its buttons show its state (AI-1128). */
type SettleMutation = ButtonMutation<unknown, { id: string; action: "keep" | "discard" }>;

/** The conversation so far and the proposed edits, each with Keep, Change it and Discard. */
function ChatLog({
  projectId,
  messages,
  proposals,
  settle,
  onChange,
}: {
  projectId: string;
  messages: StoredChatMessage[];
  proposals: SectionChatProposal[];
  settle: SettleMutation;
  onChange: (p: SectionChatProposal) => void;
}) {
  return (
    <div className="max-h-[50vh] space-y-2 overflow-y-auto text-sm" aria-live="polite">
      {messages.map((m, i) =>
        m.role === "user" ? (
          <p key={i} className="font-medium">
            {m.text}
          </p>
        ) : (
          <div key={i} className="text-muted-foreground">
            <Markdown>{m.text}</Markdown>
          </div>
        ),
      )}
      {proposals.length > 0 && (
        <ul className="space-y-1" aria-label="Proposed edits">
          {proposals.map((p) => (
            <ProposalRow
              key={p.id}
              projectId={projectId}
              proposal={p}
              settle={settle}
              onChange={() => onChange(p)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** The streaming reply, and why chat is off, a turn failed or stored nothing. */
function Notices({
  streaming,
  off,
  result,
  errors,
}: {
  streaming: SendAsk["streaming"];
  off: string | null;
  result: SendAsk["result"];
  errors: Array<{ error: unknown; what?: string }>;
}) {
  const failed = result && result.kind !== "done" ? result.reason : null;
  const problem = result?.kind === "done" ? result.problem : null;
  return (
    <>
      {streaming && (
        <div className="text-sm" aria-live="polite">
          <p className="font-medium">{streaming.message}</p>
          <p className="text-muted-foreground">{streaming.text || "Writing a reply…"}</p>
        </div>
      )}
      {off && (
        <p role="status" className="text-sm text-muted-foreground">
          Chat is off: {off}.
        </p>
      )}
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          The reply failed: {failed}. Your ask wasn't stored; send it again.
        </p>
      )}
      {problem && <p className="text-sm text-muted-foreground">No edits stored: {problem}.</p>}
      {errors.map(({ error, what }, i) =>
        error ? <QueryError key={i} error={error} {...(what ? { what } : {})} /> : null,
      )}
    </>
  );
}

const STATUS_LINE: Record<SectionChatProposal["status"], string> = {
  proposed: "Drafted by chat, not planned",
  kept: "Kept, not planned",
  discarded: "Discarded",
  failed: "Not stored",
};

function ProposalRow({
  projectId,
  proposal: p,
  settle,
  onChange,
}: {
  projectId: string;
  proposal: SectionChatProposal;
  settle: SettleMutation;
  onChange: () => void;
}) {
  const busy = settle.isPending;
  const title = SECTIONS[p.sectionId].title;
  const open = p.status === "proposed" || p.status === "kept";
  return (
    <li className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1">
      <Link
        to={
          SECTIONS[p.sectionId].page === "product"
            ? "/p/$projectId/product"
            : "/p/$projectId/architecture"
        }
        params={{ projectId }}
        // Cast: the router reads an undefined hash as none; only its types refuse undefined.
        hash={p.sectionId.split(".")[1] as string}
        className="font-medium underline-offset-2 hover:underline"
      >
        {title}
      </Link>
      <span className="text-muted-foreground">
        {STATUS_LINE[p.status]}
        {p.problem ? `: ${p.problem}` : ""}
      </span>
      {open && (
        <span className="ml-auto flex gap-1">
          {p.status === "proposed" && (
            <ActionButton
              size="sm"
              variant="outline"
              mutation={settle}
              variables={{ id: p.id, action: "keep" }}
              pending="Keeping…"
              done={false}
            >
              Keep
            </ActionButton>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={onChange}>
            Change it
          </Button>
          <ActionButton
            size="sm"
            variant="ghost"
            mutation={settle}
            variables={{ id: p.id, action: "discard" }}
            pending="Discarding…"
            done={false}
          >
            Discard
          </ActionButton>
        </span>
      )}
    </li>
  );
}
