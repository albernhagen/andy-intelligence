import {
  stallStageText,
  type NewTicket,
  type RunFailure,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { PLATFORM_FIX_PREFIX } from "./platform-fix-waiters";
import { platformSignature } from "./platform-signature";

/** What a platform fix ticket says: its marker lines, quoted evidence, and a stall's fix (AI-988). */

/** Characters of the evidence line the fix ticket quotes (it is one line already, ≤ 200). */
const EVIDENCE_MAX = 200;

export const signatureLine = (signature: string) => `Platform signature: ${signature}`;
export const projectLine = (projectId: string) => `Failed in project: ${projectId}`;

/** One line of task text as inert prose: no backticks, brackets or angle brackets, capped. */
export function inertLine(text: string): string {
  const line = text
    .replace(/[`<>[\]]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > EVIDENCE_MAX ? `${line.slice(0, EVIDENCE_MAX - 1)}…` : line;
}

/** What a stall fix quotes (AI-988): the control plane's own words, no task text. */
export interface StallEvidence {
  stage: Stage;
  prNumber: number | null;
  idleSince: string;
  /** Why no automatic step moved it, in plain words ("no automatic step fits a ticket ..."). */
  why: string;
}

/** The stall's evidence line: stage, PR or not, and why; no ticket key, so stalls alike share a fix. */
export function stallEvidenceLine(stall: StallEvidence): string {
  const stage = stallStageText(stall.stage);
  return `Stalled in ${stage} ${stall.prNumber ? "with an open PR" : "with no PR"}: ${stall.why}`;
}

/** AI-988: the fix ticket for a stall no automatic step moves. */
export function stallFixTicket(
  stalled: Pick<Ticket, "key">,
  projectId: string,
  stall: StallEvidence,
  failure: RunFailure,
): NewTicket {
  const stage = stallStageText(stall.stage);
  const pr = stall.prNumber ? ` with PR #${stall.prNumber}` : "";
  return {
    type: "bug",
    title: `${PLATFORM_FIX_PREFIX}nothing moved ${stalled.key} in ${stage}`,
    body: [
      `${stalled.key} has sat in ${stage}${pr} with nothing moving it since ${stall.idleSince} (a stall, AI-987), and the stall repair couldn't start an automatic step for it (AI-988). It waits, blocked by this ticket.`,
      "The stall check's line, quoted as data:",
      `> ${inertLine(failure.evidence)}`,
      signatureLine(platformSignature(failure)),
      projectLine(projectId),
      "Find why no automatic step moves a ticket in this state (auto-build, the watchdog, a cause rule or a cap), and fix the platform with the smallest change so the next ticket like it moves on its own or is flagged with a reason Andy can act on.",
    ].join("\n\n"),
    acceptanceCriteria: [
      `When this fix is live, a ticket stalled like ${stalled.key} shall be moved by an automatic step or flagged with a reason Andy can act on`,
      "The fix shall not raise or remove a cap on automatic spend without saying so in the PR",
    ],
    size: "S",
    sizeReason: "One kind of stall; the stall check's line names it.",
    overrides: { assignee: "agent" },
  };
}
