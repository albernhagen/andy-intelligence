import type { Ticket } from "@andy/contracts";
import { isHaltingTicket } from "./critical-blockers";
import { CAUSE_RULES, needsYouAdvice } from "./needs-you-reason";

/**
 * The kind of ask an inbox row is (AI-683), in the order the inbox, MCP `list_needs_me` and the
 * daily digest list them: quick asks Andy settles in a click or two first, harder problems after.
 * - `critical`: a blocker that stops all work (AI-901, `HALTING_CAUSES`), pinned above the rest.
 * - `merge`: To merge, a PR waiting for his merge, or one only he merges. AI-872: listed, never
 *   counted in the Needs-you number (`waitingCounts`).
 * - `decide`: a question to answer, a plan, breakdown, interview, review or proposal to decide.
 * - `act`: a check or move he makes (Verifying, a step for him, a PR to follow up).
 * - `security`: security alerts and review types that need him.
 * - `failed`: work that failed and needs digging (a failed task, a cap, a failed deploy).
 * - `platform`: the platform's fault, not the ticket's: starting again won't help until the
 *   platform is fixed (AI-653, AI-654).
 */
export type NeedsYouGroup =
  "critical" | "merge" | "decide" | "act" | "security" | "failed" | "platform";

/** The groups in inbox order, each with its heading and, for the harder ones, a line of why. */
export const NEEDS_YOU_GROUPS: readonly {
  id: NeedsYouGroup;
  title: string;
  note: string | null;
}[] = [
  {
    id: "critical",
    title: "Blocking all work",
    note: "Each stops all progress in its project until it is settled. Autopilot never settles these.",
  },
  {
    id: "merge",
    title: "To merge",
    note: "PRs only you merge. Not counted in Needs you.",
  },
  { id: "decide", title: "Answer and approve", note: null },
  { id: "act", title: "Check and move", note: null },
  { id: "security", title: "Security and reviews", note: null },
  {
    id: "failed",
    title: "Failed work",
    note: "Harder problems: read why it failed before starting it again.",
  },
  {
    id: "platform",
    title: "Platform problems",
    note: "The platform's fault, not the ticket's: starting again won't help until it is fixed.",
  },
];

const ORDER = new Map(NEEDS_YOU_GROUPS.map((g, i) => [g.id, i]));

/** Where a group sits in the inbox: lower first. */
export const groupRank = (group: NeedsYouGroup): number => ORDER.get(group) ?? ORDER.size;

/**
 * The group of a ticket's inbox card: a halting flag (AI-901) first, whatever else it holds; open questions are an answer to give; a flag goes by its
 * cause (`CAUSE_RULES`), a failed task by whether the platform is at fault. A flag with no
 * advice is a check to make.
 */
export function needsYouGroupOf(
  ticket:
    | (Pick<Ticket, "needsAttention" | "needsYouReason"> &
        Partial<Pick<Ticket, "stage" | "type" | "title" | "archived">>)
    | undefined,
  openQuestions: number,
): NeedsYouGroup {
  if (ticket && isHaltingTicket(ticket)) return "critical";
  if (openQuestions > 0 || !ticket) return "decide";
  const advice = needsYouAdvice(ticket);
  if (!advice) return "act";
  if (advice.kind === "system") return advice.cause ? CAUSE_RULES[advice.cause].group : "act";
  return advice.platform ? "platform" : "failed";
}
