import {
  DeploymentVerification,
  checkedCriteria,
  type Deployment,
  type Ticket,
  type VerifyVerdict,
  type WorkTracker,
} from "@andy/contracts";
import type { VerifyTickets } from "./verify-dispatch";

/** What a ticket in Done without a checked criterion says it is (ADR-0239). */
export const NOT_VERIFIED_WORDS = "deployed, not verified";

/**
 * ADR-0239: a project's post-deploy checks are skipped while its last `SKIP_AFTER_EMPTY` verdicts on
 * the environment each checked no criterion; once the newest of them is `SKIP_PROBE_MS` old one
 * task runs again, so a change (a public page, a signed-in identity) is noticed within a day.
 * A window also ends after `SKIP_MAX_DEPLOYS` skipped deployments, so model-written verdicts
 * can't switch verification off for a busy day (R-AI-668).
 */
export const SKIP_AFTER_EMPTY = 3;
export const SKIP_PROBE_MS = 24 * 60 * 60 * 1000;
/** Deployments one skip window may cover before a task runs anyway (R-AI-668). */
export const SKIP_MAX_DEPLOYS = 5;

/**
 * Why `current`'s post-deploy check would check nothing, or null to run it. `recent`: the project's
 * deployments to that environment, newest first; only those with a verdict (`checked`) count.
 */
export function verifySkipReason(
  recent: readonly Pick<Deployment, "id" | "verification">[],
  current: Pick<Deployment, "id" | "environment">,
  now: Date,
): string | null {
  const others = recent.filter((d) => d.id !== current.id);
  const lastVerdict = others.findIndex((d) => typeof d.verification?.checked === "number");
  const skippedSince = others
    .slice(0, lastVerdict < 0 ? others.length : lastVerdict)
    .filter((d) => d.verification?.status === "skipped").length;
  if (skippedSince >= SKIP_MAX_DEPLOYS) return null;
  const verdicts = others
    .flatMap((d) =>
      typeof d.verification?.checked === "number"
        ? [{ checked: d.verification.checked, at: Date.parse(d.verification.updatedAt) }]
        : [],
    )
    .slice(0, SKIP_AFTER_EMPTY);
  const [newest] = verdicts;
  if (!newest || verdicts.length < SKIP_AFTER_EMPTY) return null;
  if (verdicts.some((v) => v.checked > 0)) return null;
  if (now.getTime() - newest.at >= SKIP_PROBE_MS) return null;
  return `Post-deploy check skipped: the last ${SKIP_AFTER_EMPTY} post-deploy checks on ${current.environment} checked no criterion (each needed sign-in, a write, or couldn't be seen from outside). One runs again 24 hours after the last.`;
}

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
 * A skipped verification's tickets go to Done as deployed, not verified, each with a comment
 * saying why. One ticket's failure is logged and stays in Verifying (the 2-hour check flags it).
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
