import {
  PACKAGES_LOCKFILE,
  PLAN_APPROVAL_ENVIRONMENT,
  type ChangedFile,
  type ChangedPatch,
  type HeadCheck,
  type Listing,
  type OpenPullRequest,
  type Project,
  type PullRequest,
  type PullRequestCommit,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { isAutopilotDocsBranch } from "./docs-pr-branch";
import { isImproveBranch } from "./improve-prs";
import { addsPackageScript, isPackagesBranch } from "./packages-prs";
import { goModulesMiss, packagesReviewed } from "./packages-review";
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
 * A packages PR (`packages/` branch, AI-1435, ADR-0706) merges on its own only as the App opened
 * it: one commit, on package.json files and the lockfile alone, with dependency review and the
 * security review both finished and green rather than skipped or missing, and that review's
 * comment naming every added package as looked up (`packagesMergeMiss`). One that adds Go modules
 * instead changes go.mod and go.sum files alone, raises no version, and has every module named there
 * too (`goModulesMiss`, AI-1475, ADR-0739). One that also adds a package.json script (AI-1455,
 * ADR-0732) never does: CI may run the command.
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
/** AI-1474: the files a PR that adds Go modules changes. */
const GO_FILES = new Set(["go.mod", "go.sum"]);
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

/**
 * AI-1451: the two jobs of `.github/workflows/terraform-plan.yml`: Andy's approval, named after its
 * environment, and the plan.
 */
const PLAN_CHECKS = new Set([PLAN_APPROVAL_ENVIRONMENT, "plan"]);

/**
 * AI-1451 (ADR-0720): a PR that changes `infra/` without its plan checks. They wait for Andy or are
 * refused until he approves, which must not keep the PR from him; he reads the plan on the run.
 * The top-level `infra/` is a kept path in every merge mode, so such a PR still never merges on its
 * own. Only that folder, not `changesInfra`'s any depth (AI-1485): a deeper one isn't sure to be kept.
 */
function withoutPlanChecks(checks: HeadCheck[], files: readonly ChangedFile[]): HeadCheck[] {
  const paths = files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
  return paths.some((p) => p.startsWith("infra/"))
    ? checks.filter((c) => !PLAN_CHECKS.has(c.name))
    : checks;
}

/**
 * The checks on a head, judged as ADR-0116 asks: every one finished and passed, apart from the
 * plan checks of a PR whose changed `files` include `infra/` (`withoutPlanChecks`).
 */
export function headChecksState(
  listed: Listing<HeadCheck>,
  files: Listing<ChangedFile>,
): "passed" | "pending" | "failed" {
  const checks = { ...listed, items: withoutPlanChecks(listed.items, files.items) };
  if (!checks.complete || checks.items.length === 0) return "pending";
  if (checks.items.some((c) => c.status === "completed" && !PASSED.has(c.conclusion ?? ""))) {
    return "failed";
  }
  return checks.items.every((c) => c.status === "completed") ? "passed" : "pending";
}

/**
 * What must have passed on a packages PR's very head: dependency review, which runs in `scans`
 * (`.github/workflows/security-scans.yml`), and the agent security review of the new packages.
 */
const PACKAGES_CHECKS = [
  { name: "scans", what: "dependency review" },
  { name: "security-review", what: "the security review" },
];

/**
 * Why a packages PR (AI-1435) is Andy's to merge; null when it may merge on its own. No person
 * reads the new packages, so dependency review and the security review must both have run and
 * passed on this very head, and the review must have looked up each package; a skipped or missing
 * one doesn't count. What the files hold was checked before the App committed them
 * (`checkPackagesFiles`, `checkGoFiles`), and a second commit would be something else.
 */
function packagesMergeMiss({ commits, files, checks, review }: UnownedFacts): string | null {
  if (commits.items.length !== 1) return "a packages PR has more than its one commit";
  if (!files?.complete || files.items.length === 0) return "its changed files couldn't all be read";
  const go = files.items.some((f) => GO_FILES.has(basename(f.path)));
  const allowed = ({ path, previousPath }: ChangedPatch) =>
    !previousPath &&
    (go
      ? GO_FILES.has(basename(path))
      : path === PACKAGES_LOCKFILE || basename(path) === "package.json");
  if (!files.items.every(allowed)) {
    return `it changes files other than ${go ? "go.mod and go.sum" : "package.json and the lockfile"}`;
  }
  const missing = PACKAGES_CHECKS.find(({ name }) => {
    const runs = (checks?.items ?? []).filter((c) => c.name === name);
    return runs.length === 0 || runs.some((c) => c.conclusion !== "success");
  });
  if (missing) return `${missing.what} hasn't passed on it`;
  if (go) return goModulesMiss(files.items, review);
  return packagesReviewed(files.items, review)
    ? null
    : "the security review didn't look up every package it adds";
}

/** What the merge needs to know about an owned unowned PR beyond the usual verdict. */
export interface UnownedFacts {
  /** The PR as the open PR list shows it (author, kind); undefined when it isn't listed. */
  listed: OpenPullRequest | undefined;
  commits: Listing<PullRequestCommit>;
  /** Its changed files with patches; read for a Dependabot PR only, else null. */
  patches: Listing<ChangedPatch> | null;
  /** For a packages PR only (AI-1435): its files, head checks and security review comment. */
  files?: Listing<ChangedPatch> | null;
  checks?: Listing<HeadCheck>;
  review?: { headSha: string; comment: string | null };
  /** AI-1266: the ticket the PR names, when the merger read it as Done or Cancelled. */
  closedKey?: string | null;
}

/** Why a PR on this branch is always Andy's merge, whatever its commits look like; else null. */
function andysBranch(headRef: string): string | null {
  // ADR-0535.
  if (isImproveBranch(headRef)) return "an Improve PR is always Andy's merge";
  // AI-1415 (ADR-0709): agent text nobody read before Autopilot sent it, in docs agents trust.
  if (isAutopilotDocsBranch(headRef)) return "a docs PR Autopilot sent is always Andy's merge";
  // AI-1455 (ADR-0732): a command an agent wrote, which CI may run once it is on main.
  if (addsPackageScript(headRef))
    return "a packages PR that adds a package.json script is always Andy's merge";
  return null;
}

/** Why the PR's commits can't be taken as `author`'s own, each signed by GitHub; else null. */
export function foreignCommits(commits: Listing<PullRequestCommit>, author: string): string | null {
  if (!commits.complete || commits.items.length === 0) return "its commits couldn't all be read";
  return commits.items.some((c) => c.author !== author || c.verified !== true)
    ? "a commit on it isn't its author's own"
    : null;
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
  const foreign = foreignCommits(commits, listed.author);
  if (foreign) return foreign;
  if (kind === "app") return isPackagesBranch(listed.headRef) ? packagesMergeMiss(facts) : null;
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
