import {
  VERIFICATION_MAX_TICKETS,
  type Deployment,
  type Project,
  type Ticket,
} from "@andy/contracts";
import type { VerificationDeps } from "./verify-dispatch";

/** Stages a `deploy_failed` ticket can be in while a reclaim (AI-628) walks it to Verifying. */
const RECLAIM_STAGES = ["in_progress", "ready_for_review", "verifying"] as const;

/**
 * A good deploy after a failed one (AI-628): In-progress tickets an earlier failed deploy sent
 * back (`deploy_failed`) whose merged PR this deploy contains go back to Verifying, unflagged,
 * so this deploy's post-deploy check checks them. A ticket whose latest PR isn't merged (a fix is
 * open) stays as it is. At most `VERIFICATION_MAX_TICKETS`; one ticket's failure is logged and
 * never stops the rest or the verification.
 */
type ReclaimDeps = Pick<VerificationDeps, "tracker" | "tickets" | "codeHost">;

export async function reclaimDeployFailed(
  deps: ReclaimDeps,
  deployment: Deployment,
  project: Project,
): Promise<void> {
  const repo = project.repos[0];
  if (!repo) return;
  // A reclaim cut short (a conflict, a tracker error) leaves the ticket flagged in a later
  // stage, so every stage it passes through is read again and the walk resumes from there.
  const flagged: Ticket[] = [];
  for (const stage of RECLAIM_STAGES) {
    for (const t of await deps.tracker.listTickets(project.id, { stage })) {
      if (
        t.needsAttention &&
        t.needsYouReason?.kind === "system" &&
        t.needsYouReason.cause === "deploy_failed"
      )
        flagged.push(t);
    }
  }
  for (const ticket of flagged.slice(0, VERIFICATION_MAX_TICKETS)) {
    try {
      await reclaimOne(deps, deployment, project.id, repo, ticket);
    } catch (err) {
      log("WARNING", "deploy-failed ticket not reclaimed", {
        ticket: ticket.key,
        error: String(err).slice(0, 300),
      });
    }
  }
}

/** One flagged ticket: back to Verifying when this deploy contains its merged PR. */
async function reclaimOne(
  deps: ReclaimDeps,
  deployment: Deployment,
  projectId: string,
  repo: string,
  ticket: Ticket,
): Promise<void> {
  const link = await deps.tracker.getLatestPullRequest(projectId, ticket.id);
  if (link?.state !== "merged" || !link.mergeSha) return;
  const contains = await deps.codeHost.headContains(repo, deployment.gitSha, link.mergeSha);
  if (contains !== true) {
    // Unknown (GitHub couldn't compare): it stays flagged and the next good deploy tries again.
    if (contains !== false)
      log("WARNING", "deploy-failed ticket not reclaimed: compare unknown", {
        ticket: ticket.key,
        mergeSha: link.mergeSha,
      });
    return;
  }
  const short = deployment.gitSha.slice(0, 7);
  const reason = `The ${deployment.environment} deploy of ${short} succeeded and contains PR #${link.number}: back to Post-deploy check.`;
  let stage = ticket.stage;
  if (stage === "in_progress") {
    await deps.tickets.move(projectId, ticket.id, "ready_for_review", "system", { reason });
    stage = "ready_for_review";
  }
  if (stage === "ready_for_review") {
    await deps.tickets.move(projectId, ticket.id, "verifying", "system", { reason });
  }
  await deps.tickets.unflag(projectId, ticket.id, "system");
  await deps.tracker.addComment(projectId, ticket.id, reason, "system");
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "verification", ...fields }));
}
