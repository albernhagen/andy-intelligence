import type {
  ChangedFile,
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
  REVIEW_COMMENT_CHARS,
  REVIEW_MARKERS,
  effectiveMergeMode,
  headChecksState,
  isPackagesBranch,
  ownerTicketOf,
  ticketKeyFor,
  unownedMergeMiss,
  type UnownedOffer,
  type WorkflowChecks,
} from "@andy/domain";

/** Why the queue drops an unowned PR that conflicts with main instead of updating it. */
export const UNOWNED_CONFLICT =
  "unowned_conflict: no ticket names this PR and it conflicts with main; the queue never updates a bot's or the App's branch, so it rejoins once its author rebases it";

/**
 * ADR-0116's cap: automatic merges of PRs no ticket names, per project per day, per instance
 * (ADR-0191). Andy's Merge button isn't counted.
 */
export const UNOWNED_MERGE_DAILY_CAP = 10;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why the queue won't merge an unowned PR on its own: today's automatic merges are used up. */
export const UNOWNED_MERGE_CAPPED = `the merge queue already merged ${UNOWNED_MERGE_DAILY_CAP} PRs no ticket names in this project today (ADR-0116's daily cap); Andy's Merge button still merges it`;

/** Counts automatic merges of unowned PRs per project in a fixed 24-hour window. */
export class UnownedMergeCap {
  private readonly byProject = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly now: () => Date,
    private readonly cap = UNOWNED_MERGE_DAILY_CAP,
  ) {}

  private window(projectId: string) {
    const t = this.now().getTime();
    let own = this.byProject.get(projectId);
    if (!own || t - own.start >= DAY_MS) {
      own = { start: t, count: 0 };
      this.byProject.set(projectId, own);
    }
    return own;
  }

  /** True when today's automatic merges for the project are used up. */
  full(projectId: string): boolean {
    return this.window(projectId).count >= this.cap;
  }

  /** Counts one merge; throws `UNOWNED_MERGE_CAPPED` (nothing counted) when the cap is full. */
  claim(projectId: string): void {
    const own = this.window(projectId);
    if (own.count >= this.cap) throw new Error(UNOWNED_MERGE_CAPPED);
    own.count++;
  }

  /** Gives back a claimed merge the host refused, so a refusal spends nothing. */
  release(projectId: string): void {
    const own = this.window(projectId);
    if (own.count > 0) own.count--;
  }
}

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
 * one in conflict is never offered (the queue would update its branch). An owned PR past the
 * daily cap (`capFull`) is `capped`.
 */
export function offerDecision(judged: Judged, capFull = false): AutoOffer | "offer" {
  const decided = decide(judged);
  return decided === "offer" && judged.owned && capFull ? none("capped") : decided;
}

function decide(judged: Judged): AutoOffer | "offer" {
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
 * null when it has none in Ready for review. AI-1266: `at.closed` is the ticket the PR names when
 * that ticket is already Done or Cancelled; the owner ticket is then the PR's follow-up.
 */
export async function unownedSubject(
  deps: {
    host: CodeHost;
    tracker: Pick<WorkTracker, "listTickets" | "getLatestPullRequest">;
    /** AI-1518: the kept review of a PR reviewed from the default branch; null: none is. */
    checks?: Pick<WorkflowChecks, "securityReview"> | null;
  },
  project: Project,
  repo: string,
  pr: PullRequest,
  at: {
    checks: Listing<HeadCheck>;
    changed: Listing<ChangedFile>;
    closed: Pick<Ticket, "key"> | null;
  },
) {
  const owner = await ownerTicketOf(deps.tracker, project, repo, pr);
  const closedKey = at.closed?.key ?? null;
  const reviews = deps.checks ?? null;
  const hold = owner
    ? await unownedHold(deps.host, project, repo, pr, { ...at, closedKey, reviews })
    : null;
  return { owner, hold };
}

/** The security review a packages PR is judged by: the kept one (AI-1518), else the comment. */
async function securityReviewText(
  host: Pick<CodeHost, "reviewComment">,
  project: Pick<Project, "id">,
  repo: string,
  pr: PullRequest,
  at: {
    changed: Listing<ChangedFile>;
    reviews?: Pick<WorkflowChecks, "securityReview"> | null;
  },
): Promise<string | null> {
  const head = { projectId: project.id, repo, pr, files: at.changed };
  const kept = (await at.reviews?.securityReview(head)) ?? null;
  if (kept) return kept.passed ? kept.text : null;
  const marker = REVIEW_MARKERS["security-review"] ?? "";
  return host.reviewComment(repo, pr.number, marker, REVIEW_COMMENT_CHARS);
}

/**
 * AI-992 (ADR-0485): what keeps a PR no ticket names, judged through its owner ticket, from
 * merging on its own: `outsideBotClass` (author, commits, Dependabot's npm class) and the gate
 * reason for a head whose checks haven't all passed (ADR-0116 counts every check, not only the
 * required ones, but not an `infra/` PR's plan checks: AI-1451). Reads one open PR page, the PR's
 * commits and, for a Dependabot PR, its patches.
 * Kept out of `merge.ts` for its size (max-lines).
 */
export async function unownedHold(
  host: CodeHost,
  project: Project,
  repo: string,
  pr: PullRequest,
  at: {
    checks: Listing<HeadCheck>;
    changed: Listing<ChangedFile>;
    closedKey: string | null;
    reviews?: Pick<WorkflowChecks, "securityReview"> | null;
  },
): Promise<{
  outsideBotClass: boolean;
  npmClass: boolean;
  checks: "checks_failed" | "checks_pending" | null;
}> {
  const [open, commits] = await Promise.all([
    host.listOpenPullRequestSummaries(repo),
    host.listPullRequestCommits(repo, pr.number),
  ]);
  const listed = open?.items.find(
    (p) => p.number === pr.number && p.headRef === pr.headRef && !p.fromFork,
  );
  const dependabot = listed?.authorKind === "bot" && listed.author === DEPENDABOT_LOGIN;
  const patches = dependabot ? await host.listChangedPatches(repo, pr.number) : null;
  // AI-1435: a packages PR's rule also reads its files and what the security review looked at.
  const packages = listed?.authorKind === "app" && isPackagesBranch(pr.headRef);
  const files = packages ? await host.listChangedPatches(repo, pr.number) : null;
  const comment = packages ? await securityReviewText(host, project, repo, pr, at) : null;
  const miss = unownedMergeMiss(project.key, {
    listed,
    commits,
    patches,
    files,
    checks: at.checks,
    review: { headSha: pr.headSha, comment },
    closedKey: at.closedKey,
  });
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
  const state = headChecksState(at.checks, at.changed);
  return {
    outsideBotClass: miss !== null,
    // ADR-0561 (AI-1159), ADR-0706 (AI-1435): in the npm class or a packages PR that passed its
    // own rule, so low-risk mode doesn't hold its manifests and lockfile.
    npmClass: (dependabot || packages) && miss === null,
    checks: state === "passed" ? null : state === "failed" ? "checks_failed" : "checks_pending",
  };
}
