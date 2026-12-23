import type {
  CodeHost,
  HeadCheck,
  Listing,
  MergeMode,
  MergeWaitReason,
  Project,
  PullRequest,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import {
  ANDYS_MERGE_REASONS,
  DEPENDABOT_LOGIN,
  effectiveMergeMode,
  headChecksState,
  ownerTicketOf,
  ticketKeyFor,
  unownedMergeMiss,
  type UnownedOffer,
} from "@andy/domain";

/** Why the queue drops an unowned PR that conflicts with main instead of updating it. */
export const UNOWNED_CONFLICT =
  "unowned_conflict: no ticket names this PR and it conflicts with main; the queue never updates a bot's or the App's branch, so it rejoins once its author rebases it";

/** What an automatic offer did; `ownerMergeFiles` only with `andys_merge`. */
export interface AutoOffer extends UnownedOffer {
  result: "skipped" | "capped" | "not_clean" | "merged" | "queued" | "dropped" | "andys_merge";
}

export const none = (result: AutoOffer["result"]): AutoOffer => ({ result, ownerMergeFiles: [] });

/**
 * Whether a mode merges an automatic entry (ADR-0223): `all-clean` always; `low-risk` only for a
 * PR naming no ticket judged through its owner ticket (ADR-0485), never `manual`.
 */
export const autoMerges = (mode: MergeMode | null, owned: boolean) =>
  mode === "all-clean" || (owned && mode === "low-risk");

/** Build agents' branches: the gate merges those PRs (ADR-0124), never `merge_pr`. */
const AGENT_BRANCH = /^agent\//;

/**
 * Whether an automatic offer reads on for this PR: open, not a draft, fork or build agent's. Below
 * `all-clean` only a PR naming no ticket may join, so a ticket's PR is skipped before any read.
 */
export function offerable(project: Project, pr: PullRequest): boolean {
  if (pr.state !== "open" || pr.draft || pr.fromFork || AGENT_BRANCH.test(pr.headRef)) {
    return false;
  }
  return effectiveMergeMode(project) === "all-clean" || !ticketKeyFor(project.key, pr);
}

/** The merger's judgement an offer decides from (`PullRequestMerger.evaluate`). */
export interface Judged {
  ticket: Ticket | null;
  baseline: boolean;
  owned: boolean;
  state: string;
  result: { mode: MergeMode | null; gateReasons: string[] };
  verdict: { reasons: MergeWaitReason[]; keptFiles: string[] };
}

/**
 * What an automatic offer does with a judged PR: `offer` to queue it, else its answer. Only a PR
 * with a ticket, a baseline update PR or an owned unowned PR, under a mode that merges it on its
 * own (an epic or ticket override stricter than all-clean keeps a ticket's PR out). An owned PR
 * that is clean but kept for Andy's merge by owner-merge files answers `andys_merge` with them;
 * one in conflict is never offered (the queue would update its branch).
 */
export function offerDecision(judged: Judged): AutoOffer | "offer" {
  if (!(judged.ticket || judged.baseline) || !autoMerges(judged.result.mode, judged.owned)) {
    return none("skipped");
  }
  const { reasons, keptFiles } = judged.verdict;
  const andysOnly =
    judged.result.gateReasons.length === 0 &&
    keptFiles.length > 0 &&
    reasons.length > 0 &&
    reasons.every((r) => ANDYS_MERGE_REASONS.includes(r));
  if (judged.owned && andysOnly) return { result: "andys_merge", ownerMergeFiles: keptFiles };
  if (judged.state === "merge" || judged.state === "held") return "offer";
  return judged.state === "behind" && !judged.owned ? "offer" : none("not_clean");
}

/**
 * The owner ticket a PR naming no ticket is judged through, with its hold (`unownedHold`); both
 * null when it has none in Ready for review.
 */
export async function unownedSubject(
  deps: { host: CodeHost; tracker: Pick<WorkTracker, "listTickets" | "getLatestPullRequest"> },
  project: Project,
  repo: string,
  pr: PullRequest,
  checks: Listing<HeadCheck>,
) {
  const owner = await ownerTicketOf(deps.tracker, project, repo, pr);
  const hold = owner ? await unownedHold(deps.host, project, repo, pr, checks) : null;
  return { owner, hold };
}

/**
 * AI-992 (ADR-0485): what keeps a PR no ticket names, judged through its owner ticket, from
 * merging on its own: `outsideBotClass` (author, commits, Dependabot's npm class) and the gate
 * reason for a head whose checks haven't all passed (ADR-0116 counts every check, not only the
 * required ones). Reads one open PR page, the PR's commits and, for a Dependabot PR, its patches.
 * Kept out of `merge.ts` for its size (max-lines).
 */
export async function unownedHold(
  host: CodeHost,
  project: Project,
  repo: string,
  pr: PullRequest,
  checks: Listing<HeadCheck>,
): Promise<{ outsideBotClass: boolean; checks: "checks_failed" | "checks_pending" | null }> {
  const [open, commits] = await Promise.all([
    host.listOpenPullRequestSummaries(repo),
    host.listPullRequestCommits(repo, pr.number),
  ]);
  const listed = open?.items.find(
    (p) => p.number === pr.number && p.headRef === pr.headRef && !p.fromFork,
  );
  const patches =
    listed?.authorKind === "bot" && listed.author === DEPENDABOT_LOGIN
      ? await host.listChangedPatches(repo, pr.number)
      : null;
  const miss = unownedMergeMiss(project.key, { listed, commits, patches });
  if (miss) {
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "unowned PR left for Andy's merge",
        component: "merge-pr",
        repo,
        pr: pr.number,
        why: miss,
      }),
    );
  }
  const state = headChecksState(checks);
  return {
    outsideBotClass: miss !== null,
    checks: state === "passed" ? null : state === "failed" ? "checks_failed" : "checks_pending",
  };
}
