import type {
  ChangedPatch,
  HeadCheck,
  Listing,
  OpenPullRequest,
  Project,
  PullRequest,
  PullRequestCommit,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { isAutopilotDocsBranch } from "./docs-pr-branch";
import { isImproveBranch } from "./improve-prs";
import { isOwnerTicketFor } from "./pr-owner-tickets";
import { unownedKind } from "./unowned-kind";
import { isNewer, manifestBumps, versionNumbers } from "./unowned-prs-supersede";

/**
 * Clean unowned PRs merge by the project's merge mode (AI-992, ADR-0485). A PR no ticket names
 * gets an owner ticket from the unowned PR sweep (AI-990); once that ticket waits in Ready for
 * review, the merge queue takes the PR as it takes a ticket's PR, with these extra rules from
 * ADR-0116 (what a bot merge needs), all from the code host's facts, never PR text:
 *
 * - every check run on its head passed, not only the required ones;
 * - on a bot's or the App's PR, every commit is its author's own, signed by GitHub (a person's
 *   push makes it Andy's); a session PR is exempt, like a ticket's session PR (ADR-0223), since
 *   its update-from-main commits (ADR-0246) aren't its author's;
 * - a bot's PR merges on its own only when Dependabot opened it and it is in the `npm` class:
 *   every change a patch, or a minor of a 1.0+ package, in package.json files and lockfiles only.
 *
 * An Improve PR (`improve/` branch, ADR-0535) never merges on its own, nor does a docs PR Autopilot
 * sent (AI-1415, ADR-0709).
 *
 * Anything else, or a fact that can't be read, leaves it for Andy (`bot_merge_class`), which
 * his Merge button waives like his other reasons (ADR-0157).
 */

/** The only bot whose PRs merge on their own (ADR-0116). */
export const DEPENDABOT_LOGIN = "dependabot[bot]";

/** The files an `npm` class PR may change (ADR-0116): manifests and lockfiles. */
const NPM_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
]);
const PASSED = new Set(["success", "neutral", "skipped"]);

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Why a Dependabot PR is outside ADR-0116's `npm` class (Andy merges it); null when it is in it.
 * Plain words only: no path or package name from the PR reaches the reason.
 */
export function npmClassMiss(patches: Listing<ChangedPatch>): string | null {
  if (!patches.complete) return "its changed files couldn't all be read";
  if (patches.items.some((f) => f.previousPath !== null || !NPM_FILES.has(basename(f.path)))) {
    return "it changes files other than npm manifests and lockfiles";
  }
  const bumps = manifestBumps(patches.items);
  if (!bumps) return "its package.json changes aren't plain version updates";
  for (const { from, to } of bumps.values()) {
    const was = versionNumbers(from);
    const now = versionNumbers(to);
    if (!was || !now) return "a version isn't plain numbers";
    if ((was[0] ?? 0) < 1) return "it updates a 0.x package";
    if (now[0] !== was[0]) return "it is a major update";
    if (isNewer(to, from) !== true) return "a version doesn't go up";
  }
  return null;
}

/** The checks on a head, judged as ADR-0116 asks: every one finished and passed. */
export function headChecksState(checks: Listing<HeadCheck>): "passed" | "pending" | "failed" {
  if (!checks.complete || checks.items.length === 0) return "pending";
  if (checks.items.some((c) => c.status === "completed" && !PASSED.has(c.conclusion ?? ""))) {
    return "failed";
  }
  return checks.items.every((c) => c.status === "completed") ? "passed" : "pending";
}

/** What the merge needs to know about an owned unowned PR beyond the usual verdict. */
export interface UnownedFacts {
  /** The PR as the open PR list shows it (author, kind); undefined when it isn't listed. */
  listed: OpenPullRequest | undefined;
  commits: Listing<PullRequestCommit>;
  /** Its changed files with patches; read for a Dependabot PR only, else null. */
  patches: Listing<ChangedPatch> | null;
  /** AI-1266: the ticket the PR names, when the merger read it as Done or Cancelled. */
  closedKey?: string | null;
}

/** Why a PR on this branch is always Andy's merge, whatever its commits look like; else null. */
function andysBranch(headRef: string): string | null {
  // ADR-0535.
  if (isImproveBranch(headRef)) return "an Improve PR is always Andy's merge";
  // AI-1415 (ADR-0709): agent text nobody read before Autopilot sent it, in docs agents trust.
  if (isAutopilotDocsBranch(headRef)) return "a docs PR Autopilot sent is always Andy's merge";
  return null;
}

/**
 * Why an owned unowned PR is Andy's to merge, beyond the verdict (`bot_merge_class`); null when
 * it may merge on its own under the mode. Fail closed: an unlisted PR, an unread fact.
 */
export function unownedMergeMiss(projectKey: string, facts: UnownedFacts): string | null {
  const { listed, commits, patches, closedKey } = facts;
  const closed = closedKey ? new Set([closedKey]) : undefined;
  const kind = listed ? unownedKind(projectKey, listed, closed) : null;
  if (!listed || !kind) return "who opened it couldn't be read";
  const andys = andysBranch(listed.headRef);
  if (andys) return andys;
  if (kind === "session") return null;
  if (kind === "bot" && listed.author !== DEPENDABOT_LOGIN) {
    return "only Dependabot's PRs merge on their own";
  }
  if (!commits.complete || commits.items.length === 0) return "its commits couldn't all be read";
  if (commits.items.some((c) => c.author !== listed.author || c.verified !== true)) {
    return "a commit on it isn't its author's own";
  }
  if (kind === "app") return null;
  const miss = patches ? npmClassMiss(patches) : "its changed files couldn't be read";
  return miss ? `outside Dependabot's npm patch and minor class: ${miss}` : null;
}

/**
 * The open owner ticket of a PR, when it waits in Ready for review and its latest linked PR is
 * this one (the link is the system's, recorded when the sweep filed it). Null for any other PR.
 * One ticket list read. The caller asks only for a PR whose named ticket can't take it: none, or
 * (AI-1266) one already Done or Cancelled, whose follow-up is this owner ticket.
 */
export async function ownerTicketOf(
  tracker: Pick<WorkTracker, "listTickets" | "getLatestPullRequest">,
  project: Pick<Project, "id" | "key">,
  repo: string,
  pr: Pick<PullRequest, "number" | "url">,
): Promise<Ticket | null> {
  const waiting = await tracker.listTickets(project.id, { stage: "ready_for_review" });
  const owner = waiting.find((t) => !t.archived && isOwnerTicketFor(t, repo, pr.number));
  if (!owner) return null;
  const link = await tracker.getLatestPullRequest(project.id, owner.id);
  return link?.number === pr.number && link.url === pr.url ? owner : null;
}
