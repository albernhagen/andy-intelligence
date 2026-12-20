import { Link } from "@tanstack/react-router";
import { isHaltingMerge } from "@andy/domain";
import { useWaitingCounts } from "@/components/useWaitingCounts";
import { inboxCards } from "@/lib/needs-you";
import { useNeedsYou } from "@/lib/queries";

/**
 * Items blocking all work (AI-901, ADR-0299), on every page while any exist: how many, the
 * first one's title, and a link straight to it in the inbox's "Blocking all work" section. No
 * dismiss control: it goes when the blocker is settled. Replaces the quota banner's pause line
 * (quota at the pause level is one of these now).
 */
export function BlockingBanner() {
  const needsYou = useNeedsYou();
  const counts = useWaitingCounts();
  const n = counts?.byGroup.critical ?? 0;
  if (!needsYou.data || n === 0) return null;
  const first = firstBlocker(needsYou.data);
  return (
    <p
      role="alert"
      className="border-b border-border bg-destructive/20 px-4 py-1.5 text-sm font-medium break-words text-destructive sm:px-6"
    >
      {n === 1 ? "1 item is blocking all work" : `${n} items are blocking all work`}
      {first && `: ${first.title}`}{" "}
      <Link
        to="/all/inbox"
        search={first ? { item: first.id } : {}}
        className="underline underline-offset-2"
      >
        {n === 1 ? "Settle it" : "Open them"}
      </Link>
    </p>
  );
}

type Inbox = NonNullable<ReturnType<typeof useNeedsYou>["data"]>;

/** The first halting row in inbox order: its row id (the inbox's `?item=`) and title. */
function firstBlocker(data: Inbox): { id: string; title: string } | null {
  const blocker = data.criticalBlockers[0];
  if (blocker) return { id: blocker.id, title: blocker.title };
  const merge = data.waitingMerges.merges.find(isHaltingMerge);
  if (merge) return { id: merge.prUrl, title: `${merge.ticketKey}: ${merge.ticketTitle}` };
  const card = inboxCards(data).active.find((c) => c.group === "critical");
  if (card?.ticket) return { id: card.ticketId, title: `${card.ticket.key}: ${card.ticket.title}` };
  return null;
}
