import type { Ticket, WorkTracker } from "@andy/contracts";
import { LEGACY_PLAN_CAUSES } from "./needs-you-reason";

function log(severity: "INFO" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "legacy-plan-flags", ...fields }));
}

/** Flagged tickets one pass settles at most (ADR-0191: reads are capped before fan-out). */
const LEGACY_PLAN_SCAN_MAX = 50;

/** The comment on a settled plan-approval flag (AI-899). */
export const LEGACY_PLAN_TEXT = {
  ready:
    "Plan approval was removed, so this flag needed nothing from you: cleared, and the ticket is back in Ready, where auto-build takes it (the build plans itself first).",
  cleared: "Plan approval was removed, so this flag needed nothing from you: cleared.",
} as const;

/**
 * Flags of the removed plan approval (AI-899, ADR-0298; AI-769 removed the step), from the
 * project's flagged tickets: the flag clears, and a ticket in In progress with its Ready checklist
 * met goes back to Ready, where auto-build takes it under its usual caps (not as Andy's start:
 * nobody asked for this spend). A system clean-up, not a decision, so it isn't in the Autopilot
 * log. Autopilot's task pass calls it. One ticket's
 * failure doesn't stop the rest; never throws.
 */
export async function settleLegacyPlans(
  tracker: Pick<WorkTracker, "addComment" | "updateTicket">,
  projectId: string,
  flagged: readonly Ticket[],
): Promise<void> {
  const legacy = flagged.filter(
    (t) =>
      !t.archived &&
      t.needsYouReason?.kind === "system" &&
      LEGACY_PLAN_CAUSES.has(t.needsYouReason.cause),
  );
  for (const ticket of legacy.slice(0, LEGACY_PLAN_SCAN_MAX)) {
    try {
      const toReady =
        ticket.stage === "ready" || (ticket.stage === "in_progress" && ticket.dorStatus === "met");
      await tracker.updateTicket(
        projectId,
        ticket.id,
        {
          fields: { needsAttention: false, needsYouReason: null },
          ...(toReady && ticket.stage === "in_progress"
            ? {
                stage: { to: "ready" as const, forced: false, reason: "plan approval was removed" },
              }
            : {}),
          ifUpdatedAt: ticket.updatedAt,
        },
        "system",
      );
      // After the flag change: a failed write leaves no comment to repeat on the next pass.
      await tracker.addComment(
        projectId,
        ticket.id,
        toReady ? LEGACY_PLAN_TEXT.ready : LEGACY_PLAN_TEXT.cleared,
        "system",
      );
      log("INFO", "legacy plan flag settled", { projectId, ticket: ticket.key, toReady });
    } catch (err) {
      log("ERROR", "legacy plan flag not settled", {
        projectId,
        ticket: ticket.key,
        error: String(err),
      });
    }
  }
}
