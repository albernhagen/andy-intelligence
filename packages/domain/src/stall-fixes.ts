import type { NewTicket, Ticket } from "@andy/contracts";
import { fnv1a, inertLine, projectLine, signatureLine } from "./platform-fix-text";

/**
 * The platform ticket a stall no automatic step moved files (AI-988), through the platform-fix
 * path (`PlatformFixes.stalled`): its title, evidence, signature and cap.
 */

/** Tickets filed for stalls no automatic step moved, per project per rolling 24 hours (AI-988). */
export const STALL_FIX_DAILY_CAP = 2;
/** AI-988: the title prefix of a ticket that finds why a stalled ticket isn't moving. */
export const STALL_FIX_PREFIX = "Stall: nothing moves ";

/** What a stall's platform ticket quotes (AI-988): the platform's own records, no task text. */
export interface StallEvidence {
  prNumber: number | null;
  idleSince: string;
  firstSeenAt: string;
  /** The step that fitted, or null when none did. */
  step: string | null;
  /** Why no step was started, in a sentence (platform text: a cap or a start's refusal). */
  why: string;
}

const STAGE_WORDS: Partial<Record<Ticket["stage"], string>> = {
  in_progress: "In progress",
  ready_for_review: "Ready for review",
  verifying: "Verifying",
};
export const stageWords = (stage: Ticket["stage"]) => STAGE_WORDS[stage] ?? stage;

/** Stalls of one stage with the same missing step share one ticket per project. */
export const stallSignature = (projectId: string, stage: string, step: string | null): string =>
  `stall-${fnv1a(`${projectId}:${stage}:${step ?? "none"}`)}`;

/** The ticket that finds why a stalled ticket isn't moving; evidence from the stall record. */
export function stallFixTicket(
  stalled: Pick<Ticket, "key" | "stage">,
  projectId: string,
  evidence: StallEvidence,
): NewTicket {
  const stage = stageWords(stalled.stage);
  return {
    type: "bug",
    title: `${STALL_FIX_PREFIX}${stalled.key} in ${stage}`,
    body: [
      `${stalled.key} has sat in ${stage} with nothing moving it since ${evidence.idleSince} (found stalled ${evidence.firstSeenAt}): no agent task runs or waits for it, no dated wait resumes it, and it isn't waiting only for a merge (AI-987). ${stalled.key} waits, blocked by this ticket.`,
      `What the stall check tried: ${inertLine(evidence.why)}`,
      ...(evidence.prNumber ? [`Its open PR: #${evidence.prNumber}`] : []),
      signatureLine(stallSignature(projectId, stalled.stage, evidence.step)),
      projectLine(projectId),
      "Find why no automatic step moves a ticket in this state, and fix the platform with the smallest change: a step that should start on its own, or a refusal that should say what to change. Later stalls of the same kind in this project wait on this ticket too.",
    ].join("\n\n"),
    acceptanceCriteria: [
      `When a ticket sits in ${stage} like ${stalled.key} did, an automatic step shall move it, or the platform shall flag it with what to change`,
    ],
    size: "S",
    sizeReason: "One kind of stall; the stall record names it.",
    overrides: { assignee: "agent" },
  };
}
