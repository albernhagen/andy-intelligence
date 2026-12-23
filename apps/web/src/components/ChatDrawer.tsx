import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import {
  ITEM_CHAT_LIMITS,
  type ChatAnchorRef,
  type ChatProposal,
  type StoredChatMessage,
} from "@andy/contracts";
import { Markdown } from "@/components/Markdown";
import { QueryError } from "@/components/Status";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import {
  anchorFromPath,
  useClearChat,
  useItemChat,
  useSendChat,
  useSettleProposal,
} from "@/lib/item-chat";
import { cn } from "@/lib/utils";
import { CHAT_STARTER, OpenChatContext, useOpenChat, type ChatTarget } from "./chat-opener";

/**
 * Chat with Andy Intelligence (AI-645, ADR-0234): the Chat button and its right-side drawer.
 * It opens on the current page's item (a ticket or epic, an agent task, a milestone) or the
 * project, shown as a chip Andy can clear to talk about the project instead. Each item keeps its
 * own conversation, resumed on open; nothing sends until Andy does. Outside a project there is
 * no button. The copy names no model provider. The chat can propose actions (AI-646): each is a
 * card with what it changes and its exact args, and runs only on Confirm.
 *
 * AI-647: "Chat about this" on a Needs-you item opens the drawer on that item with one starter,
 * which sends only when clicked. A link with `chat=1` (the Needs-you email and digest) opens the
 * drawer on its page's item the same way.
 */

/**
 * The shell's one drawer, opened by the Chat button, "Chat about this" or a `chat=1` link.
 * Wraps the screens so any of them can open it.
 */
export function ChatProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<ChatTarget | null>(null);
  useChatLink(setTarget);
  return (
    <OpenChatContext.Provider value={setTarget}>
      {children}
      {target && (
        <ChatDrawer
          key={`${target.projectId}:${target.anchor}`}
          target={target}
          onClose={() => setTarget(null)}
        />
      )}
    </OpenChatContext.Provider>
  );
}

/**
 * A link with `chat=1` opens the drawer on its page's item, once per page visit (AI-647). The
 * parameter stays in the address, so a reload opens it again.
 */
function useChatLink(open: (target: ChatTarget) => void) {
  const location = useRouterState({ select: (s) => s.location });
  const chat = (location.search as Record<string, unknown> | null)?.chat;
  const handled = useRef<string | null>(null);
  const page = anchorFromPath(location.pathname);
  const projectId = chat === 1 || chat === "1" ? page?.projectId : undefined;
  const anchor = page?.anchor;
  const href = location.href;
  useEffect(() => {
    if (!projectId || !anchor || handled.current === href) return;
    handled.current = href;
    open({ projectId, anchor, starter: true });
  }, [projectId, anchor, href, open]);
}

export function ChatButton({ className }: { className?: string }) {
  const page = useChatPage();
  const open = useOpenChat();
  if (!page) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn("h-8", className)}
      onClick={() => open({ ...page, starter: false })}
    >
      Chat
    </Button>
  );
}

/** The phone's header menu entry: the drawer on the current page's item, or null outside one. */
export function useOpenPageChat(): (() => void) | null {
  const page = useChatPage();
  const open = useOpenChat();
  return page ? () => open({ ...page, starter: false }) : null;
}

/** The current page's chat anchor, or null outside a project (no Chat there). */
export function useChatPage() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return anchorFromPath(pathname);
}

function ChatDrawer({ target, onClose }: { target: ChatTarget; onClose: () => void }) {
  const [anchor, setAnchor] = useState<ChatAnchorRef>(target.anchor);
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right">
        <SheetTitle>Chat with Andy Intelligence</SheetTitle>
        <Conversation
          key={anchor}
          projectId={target.projectId}
          anchor={anchor}
          starter={target.starter && anchor === target.anchor}
          onClearAnchor={anchor === "project" ? null : () => setAnchor("project")}
        />
      </SheetContent>
    </Sheet>
  );
}

type SendChat = ReturnType<typeof useSendChat>;
type ClearChat = ReturnType<typeof useClearChat>;

function Conversation({
  projectId,
  anchor,
  starter,
  onClearAnchor,
}: {
  projectId: string;
  anchor: ChatAnchorRef;
  starter: boolean;
  onClearAnchor: (() => void) | null;
}) {
  const view = useItemChat(projectId, anchor);
  const chat = useSendChat(projectId, anchor);
  const clear = useClearChat(projectId, anchor);
  const messages = view.data?.chat?.messages ?? [];
  const status = view.data?.status;
  const off = status && !status.on ? status.reason : null;
  const { reset } = chat;
  useEffect(() => {
    if (clear.isSuccess) reset();
  }, [clear.isSuccess, reset]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <AnchorChip label={view.data?.label ?? anchor} onClear={onClearAnchor} />
      <Log messages={messages} streaming={chat.streaming}>
        {(view.data?.chat?.proposals ?? []).map((p) => (
          <ProposalCard key={p.id} projectId={projectId} anchor={anchor} proposal={p} />
        ))}
      </Log>
      <Starter show={starter && Boolean(view.data) && messages.length === 0 && !off} chat={chat} />
      <Notices off={off} chat={chat} errors={[chat.error, clear.error, view.error]} />
      <Composer
        id={`chat-${projectId}`}
        chat={chat}
        clear={clear}
        off={off}
        started={messages.length > 0}
      />
    </div>
  );
}

/** AI-647: the one starter on a "Chat about this" open; one click sends it, opening sent nothing. */
function Starter({ show, chat }: { show: boolean; chat: SendChat }) {
  if (!show || chat.sending) return null;
  return (
    <div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-11 sm:h-8"
        onClick={() => void chat.send(CHAT_STARTER)}
      >
        {CHAT_STARTER}
      </Button>
    </div>
  );
}

/** What the chat is about; × talks about the project instead. */
function AnchorChip({ label, onClear }: { label: string; onClear: (() => void) | null }) {
  return (
    <SheetDescription asChild>
      <div className="flex items-center gap-2 text-sm">
        <span className="text-muted-foreground">About</span>
        <span className="inline-flex min-w-0 items-center gap-1 rounded-md border border-border px-2 py-0.5">
          <span className="truncate">{label}</span>
          {onClear && (
            <button
              type="button"
              aria-label="Talk about the project instead"
              className="text-muted-foreground hover:text-foreground"
              onClick={onClear}
            >
              ×
            </button>
          )}
        </span>
      </div>
    </SheetDescription>
  );
}

function Log({
  messages,
  streaming,
  children,
}: {
  messages: StoredChatMessage[];
  streaming: SendChat["streaming"];
  children: ReactNode;
}) {
  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto text-sm" aria-live="polite">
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
      {children}
      {streaming && (
        <div>
          <p className="font-medium">{streaming.message}</p>
          <p className="text-muted-foreground">{streaming.text || "Writing a reply…"}</p>
        </div>
      )}
    </div>
  );
}

const SETTLED: Record<ChatProposal["status"], string> = {
  proposed: "Waiting for you",
  dropped: "Not offered",
  confirming: "Running…",
  done: "Done",
  failed: "Failed",
  dismissed: "Dismissed",
  stale: "Stale",
};

/**
 * One proposed action: what it changes in plain words, the model's reason, the exact tool and
 * args that will run, and Confirm or Dismiss while it waits; after, how it ended.
 */
function ProposalCard({
  projectId,
  anchor,
  proposal: p,
}: {
  projectId: string;
  anchor: ChatAnchorRef;
  proposal: ChatProposal;
}) {
  const confirm = useSettleProposal(projectId, anchor, "confirm");
  const dismiss = useSettleProposal(projectId, anchor, "dismiss");
  const busy = confirm.isPending || dismiss.isPending;
  return (
    <div className="space-y-1 rounded-lg border border-border p-2" aria-label="Proposed action">
      <p className="font-medium">{p.summary}</p>
      {p.why && <p className="text-muted-foreground">{p.why}</p>}
      <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs">
        {p.tool} {JSON.stringify(p.args, null, 2)}
      </pre>
      {p.status === "proposed" ? (
        <div className="flex flex-wrap justify-end gap-2">
          <ActionButton
            mutation={dismiss}
            variables={p.id}
            pending="Dismissing…"
            done={false}
            variant="ghost"
            className="h-11 sm:h-9"
            disabled={busy}
          >
            Dismiss
          </ActionButton>
          <ActionButton
            mutation={confirm}
            variables={p.id}
            pending="Running…"
            done={false}
            variant="outline"
            className="h-11 sm:h-9"
            disabled={busy}
          >
            Confirm
          </ActionButton>
        </div>
      ) : (
        <p
          role="status"
          className={cn(
            "text-xs",
            p.status === "failed" || p.status === "stale"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {SETTLED[p.status]}
          {p.result ? `: ${p.result.replace(/^Dropped: /, "")}` : ""}
        </p>
      )}
    </div>
  );
}

/** Why chat is off or a turn failed, and any refusal (a cap names Start over). */
function Notices({ off, chat, errors }: { off: string | null; chat: SendChat; errors: unknown[] }) {
  const failed = chat.result && chat.result.kind !== "done" ? chat.result.reason : null;
  return (
    <>
      {off && (
        <p role="status" className="text-sm text-muted-foreground">
          Chat is off: {off}.
        </p>
      )}
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          The reply failed: {failed}. Your message wasn't stored; send it again.
        </p>
      )}
      {errors.map((error, i) => (error ? <QueryError key={i} error={error} /> : null))}
    </>
  );
}

function Composer({
  id,
  chat,
  clear,
  off,
  started,
}: {
  id: string;
  chat: SendChat;
  clear: ClearChat;
  off: string | null;
  started: boolean;
}) {
  const [text, setText] = useState("");
  const canSend = text.trim() !== "" && !chat.sending && !off;
  const send = async () => {
    if (!canSend) return;
    const result = await chat.send(text.trim());
    if (result?.kind === "done") setText("");
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <label className="sr-only" htmlFor={id}>
        Message
      </label>
      <textarea
        id={id}
        rows={3}
        value={text}
        maxLength={ITEM_CHAT_LIMITS.message}
        disabled={Boolean(off)}
        placeholder="Ask about this, e.g. why did the build fail and what now?"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          }
        }}
        className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm"
      />
      <div className="flex justify-end gap-2">
        {started && (
          <ActionButton
            mutation={clear}
            pending="Clearing…"
            done={false}
            variant="ghost"
            className="h-11 sm:h-9"
            disabled={chat.sending}
          >
            Start over
          </ActionButton>
        )}
        <Button type="submit" variant="outline" className="h-11 sm:h-9" disabled={!canSend}>
          {chat.sending ? "Sending…" : "Send"}
        </Button>
      </div>
    </form>
  );
}
