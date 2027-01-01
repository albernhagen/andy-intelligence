import type { CodeHost, PullRequest, Run, Stage, Ticket, WorkTracker } from "@andy/contracts";
import { rotate } from "./agent-pr-runs";
import { isNonSessionOwnerTicket } from "./pr-owner-tickets";
import { repoOfPullRequestUrl } from "./pull-request-sweep";

/** Session PRs (AI-715): finding the ones updates from main (`sync-runs.ts`) and fixes work on. */

const log = (severity: "INFO", message: string, fields: object) =>
  console.log(JSON.stringify({ severity, message, component: "sync-runs", ...fields }));

/**
 * Head branches a sync run may push to (AI-715): a build's `agent/<KEY>/<run>`, a Claude
 * session's `claude/<name>`, or the agent rules' fallback `<KEY>/<name>`. The executor and its
 * publish script check the same list; anything else (main, a release branch) is
 * never pushed.
 */
export const SYNC_BRANCH =
  /^(agent\/[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9-]{1,64}|claude\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}|[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/** Whether a sync may push to `branch` (AI-715): on the list, and a name git accepts (no `..`, no `.lock` end). */
export function isSyncBranch(branch: string): boolean {
  return SYNC_BRANCH.test(branch) && !branch.includes("..") && !branch.endsWith(".lock");
}

/** Linked-PR reads (one store query each) one tick spends looking for session PRs (ADR-0191). */
export const MAX_SESSION_LINK_READS_PER_TICK = 40;

/** Stages with an open agent PR: in review, or back in progress for rework. */
export const SYNC_PR_STAGES = new Set<Stage>(["ready_for_review", "in_progress"]);

/**
 * Open, non-draft session PRs (AI-715; AI-1226 for fixes), at most `limit` GitHub reads: per
 * ticket in a PR stage, its latest linked PR when that link is open, in the project's repo, not
 * the PR an agent run already covers, into the default branch, not from a fork, on a session
 * branch (`claude/<name>` or `<KEY>/<name>`). `start` (the fix sweep's cursor): tickets in key
 * order from that index, wrapping, so the read cap can't skip the same ones every time; else
 * recently changed tickets first. `looked`: tickets looked at, to move the cursor on by.
 */
export async function linkedSessionPrs(
  tracker: Pick<WorkTracker, "listTickets" | "getLatestPullRequest">,
  host: Pick<CodeHost, "getPullRequest">,
  look: {
    projectId: string;
    repo: string;
    /** Open agent PRs and their tickets: these tickets need no link read. */
    agent: readonly { run: Run; ticket: Ticket }[];
    limit: number;
    start?: number;
  },
): Promise<{ found: { ticket: Ticket; pr: PullRequest }[]; looked: number }> {
  const { projectId, repo, agent, limit, start } = look;
  if (limit === 0) return { found: [], looked: 0 };
  const covered = new Set(agent.map((a) => a.run.links.pullRequest));
  const agentTickets = new Set(agent.map((a) => a.ticket.id));
  const tickets = (
    await Promise.all([...SYNC_PR_STAGES].map((stage) => tracker.listTickets(projectId, { stage })))
  )
    .flat()
    // A ticket an agent PR already covers needs no link read; nor does a bot's or the App's
    // owner ticket (AI-990): its PR is never on a session branch.
    .filter(
      (t) =>
        !t.archived && t.type !== "epic" && !agentTickets.has(t.id) && !isNonSessionOwnerTicket(t),
    );
  // ADR-0191: one link read per ticket, capped; recently changed tickets first (a thread's
  // push or PR event updates its ticket), so a long tail of idle ones can't starve them.
  // AI-1226: the fix sweep rotates through them by key instead (`start`).
  if (start === undefined) tickets.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  else tickets.sort((a, b) => a.key.localeCompare(b.key));
  const ordered = start === undefined ? tickets : rotate(tickets, start, tickets.length);
  if (tickets.length > MAX_SESSION_LINK_READS_PER_TICK) {
    log("INFO", "session PR link reads capped", {
      projectId,
      tickets: tickets.length,
      cap: MAX_SESSION_LINK_READS_PER_TICK,
    });
  }
  const out: { ticket: Ticket; pr: PullRequest }[] = [];
  let reads = 0;
  let looked = 0;
  for (const ticket of ordered.slice(0, MAX_SESSION_LINK_READS_PER_TICK)) {
    if (reads >= limit) {
      log("INFO", "session PR reads wait for the next tick", { projectId, reason: "pr_cap" });
      break;
    }
    looked++;
    const link = await tracker.getLatestPullRequest(projectId, ticket.id);
    if (!link || link.state !== "open" || covered.has(link.url)) continue;
    if (repoOfPullRequestUrl(link.url)?.toLowerCase() !== repo.toLowerCase()) continue;
    reads++;
    const pr = await host.getPullRequest(repo, link.number);
    if (pr && pr.url === link.url && isSessionPr(pr)) out.push({ ticket, pr });
  }
  return { found: out, looked };
}

/** An open, non-draft PR from this repo into the default branch, on a session branch (AI-715). */
export function isSessionPr(
  pr: Pick<PullRequest, "state" | "draft" | "fromFork" | "intoDefaultBranch" | "headRef">,
): boolean {
  return (
    pr.state === "open" &&
    !pr.draft &&
    !pr.fromFork &&
    pr.intoDefaultBranch &&
    !pr.headRef.startsWith("agent/") &&
    isSyncBranch(pr.headRef)
  );
}
