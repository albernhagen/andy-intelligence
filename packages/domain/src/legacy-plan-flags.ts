import type { Ticket, WorkTracker } from "@andy/contracts";
import { LEGACY_PLAN_CAUSES } from "./needs-you-reason";
import type { RunService } from "./runs";

function log(severity: "INFO" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "legacy-plan-flags", ...fields }));
}

/** Flagged tickets one pass settles at most (ADR-0191: reads are capped before fan-out). */
const LEGACY_PLAN_SCAN_MAX = 50;

/** The comment on a settled plan-approval flag (AI-899). */
export const LEGACY_PLAN_TEXT = {
  queued:
    "Plan approval was removed, so this flag needed nothing from you: cleared, and the build queued. The build plans itself first.",
  cleared: "Plan approval was removed, so this flag needed nothing from you: cleared.",
} as const;

/**
 * Flags of the removed plan approval (AI-899, ADR-0298; AI-769 removed the step), from the
 * project's flagged tickets: the flag clears and a ticket in Ready or In progress gets its build
 * queued, started first when a slot frees; one elsewhere is only unflagged. A system clean-up,
 * not a decision, so it isn't in the Autopilot log. Autopilot's task pass calls it. One ticket's
 * failure doesn't stop the rest; never throws.
 */
export async function settleLegacyPlans(
  tracker: Pick<WorkTracker, "addComment" | "updateTicket">,
  runs: Pick<RunService, "queueStart">,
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
      const buildable = ticket.stage === "ready" || ticket.stage === "in_progress";
      await tracker.addComment(
        projectId,
        ticket.id,
        buildable ? LEGACY_PLAN_TEXT.queued : LEGACY_PLAN_TEXT.cleared,
        "system",
      );
      if (buildable) {
        await runs.queueStart(projectId, ticket.id, "build", "system");
      } else {
        await tracker.updateTicket(
          projectId,
          ticket.id,
          {
            fields: { needsAttention: false, needsYouReason: null },
            ifUpdatedAt: ticket.updatedAt,
          },
          "system",
        );
      }
      log("INFO", "legacy plan flag settled", { projectId, ticket: ticket.key, buildable });
    } catch (err) {
      log("ERROR", "legacy plan flag not settled", {
        projectId,
        ticket: ticket.key,
        error: String(err),
      });
    }
  }
}
