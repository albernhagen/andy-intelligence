import {
  DeploymentVerification,
  checkedCriteria,
  ticketOutcome,
  type Deployment,
  type HealthProbe,
  type Ticket,
  type TicketVerdict,
  type VerifyVerdict,
  type WorkTracker,
} from "@andy/contracts";
import type { VerifyTickets } from "./verify-dispatch";
import { VERDICT_PREFIX } from "./verify-history";

/**
 * What happens to tickets no post-deploy check looks at, and the deploy's health check (ADR-0239,
 * ADR-0270), apart from the dispatch in `verify-dispatch.ts`.
 */

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** A ticket's evidence comment is capped well under the tracker's comment size. */
const COMMENT_MAX = 6_000;

/** What a ticket in Done without a checked criterion says it is (ADR-0239). */
export const NOT_VERIFIED_WORDS = "deployed, not verified";

/** The deployment's verification with the verdict's checked-criteria count (ADR-0239). */
export function withChecked(
  v: DeploymentVerification,
  verdict: Pick<VerifyVerdict, "tickets">,
  now: Date,
): DeploymentVerification {
  const checked = verdict.tickets.reduce((n, t) => n + checkedCriteria(t.criteria), 0);
  return DeploymentVerification.parse({ ...v, checked, updatedAt: now.toISOString() });
}

/**
 * Tickets no post-deploy check looks at (ADR-0270) go to Done as deployed, not verified, each
 * with a comment saying why. One ticket's failure is logged and stays in Verifying (the 2-hour check flags it).
 */
export async function moveNotVerified(
  deps: { tickets: VerifyTickets; tracker: Pick<WorkTracker, "addComment"> },
  projectId: string,
  tickets: readonly Ticket[],
  deployment: Pick<Deployment, "environment" | "gitSha">,
  why: string,
): Promise<void> {
  const short = deployment.gitSha.slice(0, 7);
  for (const t of tickets) {
    try {
      await deps.tickets.move(projectId, t.id, "done", "system", {
        reason: `Deployed to ${deployment.environment} (${short}), not verified: no post-deploy check ran`,
        verification: "not_verified",
      });
      await deps.tracker.addComment(
        projectId,
        t.id,
        `${why} So it is ${NOT_VERIFIED_WORDS}: check it on the deployed app if it matters.`,
        "system",
      );
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "skipped ticket not moved",
          component: "verification",
          ticket: t.key,
          error: String(err),
        }),
      );
    }
  }
}

/** Where the health check asks (ADR-0270): the path every Cloud Run project's uptime check uses. */
export const HEALTH_PATH = "/health";

/** The health check's URL on the deployed app's host, or null when the URL can't hold one. */
export function healthUrl(deployedUrl: string): string | null {
  return URL.canParse(deployedUrl) ? new URL(HEALTH_PATH, deployedUrl).toString() : null;
}

/** Why a ticket goes to Done without a task (ADR-0270), as its comment says it. */
export function noCheckWhy(ticket: Pick<Ticket, "postDeployCriteria">): string {
  return ticket.postDeployCriteria === null
    ? "No post-deploy check ran: its criteria weren't judged for one (refine marks them, or tick them under Checked after deploy on the ticket), and the deploy succeeded."
    : "No post-deploy check ran: none of its criteria can be seen on the live app without signing in, and the deploy succeeded.";
}

/** Why a deployment's verification was skipped, for its record (ADR-0270). */
export function skipReason(deployment: Pick<Deployment, "url">): string {
  return deployment.url
    ? "No ticket has a criterion that can be seen on the live app without signing in."
    : "The project has no live URL set.";
}

/** The ticket text a verdict comment carries: failed and skipped criteria, with evidence. */
export function verdictComment(verdict: TicketVerdict, deploymentUrl: string | null): string {
  const outcome = ticketOutcome(verdict);
  const lines = [
    `${VERDICT_PREFIX}${outcome}** against ${deploymentUrl ?? "the deployment"} (model-written, untrusted).`,
    "",
  ];
  if (outcome === "unverified") {
    lines.push(
      `Nothing was checked: ${NOT_VERIFIED_WORDS}. Check it on the deployed app if it matters.`,
      "",
    );
  }
  for (const c of verdict.criteria) {
    if (c.result === "pass") continue;
    lines.push(`- **${c.result}**: ${clip(c.criterion, 300)}`);
    if (c.reason) lines.push(`  - why: ${clip(c.reason, 300)}`);
    for (const e of c.evidence.slice(0, 3)) {
      lines.push(`  - ${e.kind}: \`${clip(e.detail.replace(/[`\r\n]+/g, " "), 400)}\``);
    }
  }
  return clip(lines.join("\n"), COMMENT_MAX);
}

/**
 * ADR-0270: the deploy's health check, once, with no agent. The problem in one line, or null when
 * it passed or couldn't be made (no probe wired, no URL, a URL the probe won't ask, a probe bug:
 * logged, never a reason to send tickets back).
 */
export async function healthProblem(
  health: HealthProbe | undefined,
  deployment: Pick<Deployment, "id" | "url">,
): Promise<string | null> {
  const url = deployment.url ? healthUrl(deployment.url) : null;
  if (!health || !url) return null;
  try {
    const result = await health.check(url);
    log(result.ok ? "INFO" : "WARNING", "health check", {
      deploymentId: deployment.id,
      url,
      ...(result.ok ? { status: result.status } : { detail: result.detail }),
    });
    // `ok: null`: the probe refused to ask that URL, so nothing was checked and nothing failed.
    return result.ok === false ? clip(result.detail, 200) : null;
  } catch (err) {
    log("ERROR", "health check not made", { deploymentId: deployment.id, error: String(err) });
    return null;
  }
}

/**
 * Tickets with nothing to check, or (AI-1516) nowhere to check it, go to Done as deployed, not
 * verified, each saying why.
 */
export async function moveUnchecked(
  deps: { tickets: VerifyTickets; tracker: Pick<WorkTracker, "addComment"> },
  projectId: string,
  tickets: readonly Ticket[],
  deployment: Pick<Deployment, "environment" | "gitSha" | "url">,
): Promise<void> {
  if (!deployment.url) {
    const why =
      "No post-deploy check ran: the project has no live URL set, and the deploy succeeded.";
    return moveNotVerified(deps, projectId, tickets, deployment, why);
  }
  for (const judged of [false, true]) {
    const group = tickets.filter((t) => (t.postDeployCriteria !== null) === judged);
    const [first] = group;
    if (first) await moveNotVerified(deps, projectId, group, deployment, noCheckWhy(first));
  }
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "verification", ...fields }));
}
