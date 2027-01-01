import {
  REVIEW_REQUIRED_CHECKS,
  type ChangedFile,
  type CodeHost,
  type HeadCheck,
  type Listing,
  type PullRequest,
  type ReviewCheckReason,
  type ReviewDispatchState,
  type ReviewerRole,
} from "@andy/contracts";
import { REVIEWERS } from "./review-dispatch-checks";
import { sameHead, verdictOn, type ReviewedCommit } from "./review-standing";
import { DEPENDABOT_LOGIN, foreignCommits } from "./unowned-merge";

/**
 * AI-1520 (ADR-0784): whether a repo's branch rules take both required review checks from the
 * control plane's own App. They are the only switch: then every PR is reviewed from the default
 * branch and the results are posted as `security-review` and `adversarial-review`.
 */
export class RequiredReviews {
  constructor(
    private readonly codeHost: Pick<CodeHost, "getRepo" | "listRequiredChecks">,
    /** The control plane's App id; null: not connected, so no rule can name it. */
    readonly appId: () => Promise<string | null>,
  ) {}

  /**
   * True only when every rule for either check names the App, and both have one. Rules that can't
   * be read are logged and read as false, so nothing is posted under the required names; the next
   * sweep looks again.
   */
  async fromApp(repo: string): Promise<boolean> {
    try {
      const appId = await this.appId();
      const branch = appId && (await this.codeHost.getRepo(repo))?.defaultBranch;
      if (!branch) return false;
      const rules = await this.codeHost.listRequiredChecks(repo, branch);
      return REVIEWERS.every((role) => {
        const own = rules.filter((r) => r.name === REVIEW_REQUIRED_CHECKS[role]);
        return own.length > 0 && own.every((r) => r.sourceId === appId);
      });
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "branch rules not read: nothing posted under the required review names",
          component: "review-dispatch",
          repo,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        }),
      );
      return false;
    }
  }
}

const DOCS = [/^docs\//, /^[^/]+\.md$/, /^(apps|packages)\/[^/]+\/README\.md$/];
const AGENT_RULES = new Set(["AGENTS.md", "CLAUDE.md", "docs/BUILD-PROMPT.md"]);

/** Whether only docs changed. Copy of `isDocsOnly` in scripts/review-scope.mjs; a test compares. */
export function docsOnly(files: Listing<ChangedFile>): boolean {
  const paths = files.items.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
  return (
    files.complete &&
    paths.length > 0 &&
    paths.every((p) => !AGENT_RULES.has(p) && DOCS.some((re) => re.test(p)))
  );
}

/** Who commits Dependabot's commits: GitHub itself (`web-flow`), or Dependabot. */
const DEPENDABOT_COMMITTERS = new Set(["web-flow", DEPENDABOT_LOGIN]);

/**
 * Whether the PR is Dependabot's own: its branch, its author, and every commit signed and linked to
 * its account. Anyone who can push can name a branch `dependabot/…`, so the name alone is nothing.
 * A signature proves the committer, not the author, which anyone can type: both are checked.
 */
export async function isDependabots(
  codeHost: Pick<CodeHost, "listOpenPullRequestSummaries" | "listPullRequestCommits">,
  repo: string,
  pr: Pick<PullRequest, "number" | "headRef" | "fromFork">,
): Promise<boolean> {
  if (pr.fromFork || !pr.headRef.startsWith("dependabot/")) return false;
  const [open, commits] = await Promise.all([
    codeHost.listOpenPullRequestSummaries(repo),
    codeHost.listPullRequestCommits(repo, pr.number),
  ]);
  const listed = open?.items.find((p) => p.number === pr.number && !p.fromFork);
  return (
    listed?.authorKind === "bot" &&
    listed.author === DEPENDABOT_LOGIN &&
    foreignCommits(commits, DEPENDABOT_LOGIN) === null &&
    commits.items.every((c) => DEPENDABOT_COMMITTERS.has(c.committer ?? ""))
  );
}

/** What the App's own checks on an open PR's head ask of the sweep; null: leave it alone. */
export type CatchUp =
  | { kind: "capped" }
  | {
      kind: "post";
      /**
       * Set when a finished check stands on the commit: only these reviewers, which have none, get
       * one, and no review starts.
       */
      only: ReviewerRole[] | null;
      /** A draft's pass stands on a ready PR, which could merge unreviewed. */
      readied?: true;
    };

/**
 * AI-1520: reads the App's checks of both reviewers on a head. `names`: in the order of
 * `REVIEWERS`. `required`: under the required names, where a missing or unfinished one blocks the
 * PR. A finished check is never reviewed again, also when the record is gone, unless it says a cap
 * stopped the review or its start is retried.
 */
export function catchUpOf(
  checks: readonly HeadCheck[],
  names: readonly string[],
  pr: ReviewedCommit & { draft: boolean },
  state: ReviewDispatchState | null,
  required: boolean,
): CatchUp | null {
  // Each post is a new run of its name; the newest is the one that stands.
  const newest = names.map((name) =>
    checks
      .filter((c) => c.name === name)
      .reduce<HeadCheck | null>((a, b) => (a && (a.id ?? 0) > (b.id ?? 0) ? a : b), null),
  );
  const finished = newest.filter((c) => c?.status === "completed");
  const says = (reason: ReviewCheckReason) => finished.some((c) => c?.reason === reason);
  if (says("capped")) return { kind: "capped" };
  if (!required) return null;
  const on = (state?.dispatches ?? []).filter((d) => sameHead(d, pr));
  if (says("draft") && !pr.draft) return { kind: "post", only: null, readied: true };
  // While a record is still tried, the pass over the records does it.
  const tried = on.some((d) => d.status === "open" || d.status === "not_started");
  if (says("retrying") && !tried) return { kind: "post", only: null };
  if (finished.length === names.length) return null;
  const running = on.some((d) => d.status === "open");
  if (running && newest.every((c) => c !== null)) return null;
  const only = REVIEWERS.filter((_, i) => newest[i]?.status !== "completed");
  return { kind: "post", only: finished.length === 0 ? null : only };
}

/** Whether the commit's review, for any PR, runs or gave a verdict, by the record. */
export const reviewedOn = (state: ReviewDispatchState | null, commit: ReviewedCommit): boolean =>
  (state?.dispatches.some((d) => sameHead(d, commit) && d.status === "open") ?? false) ||
  REVIEWERS.some((role) => verdictOn(state, commit, role) !== null);
