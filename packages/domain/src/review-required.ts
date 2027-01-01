import {
  REVIEW_REQUIRED_CHECKS,
  type ChangedFile,
  type CodeHost,
  type HeadCheck,
  type Listing,
  type PullRequest,
  type ReviewCheckReason,
  type ReviewDispatchState,
} from "@andy/contracts";
import { REVIEWERS } from "./review-dispatch-checks";
import { sameCommit, verdictOn, type ReviewedCommit } from "./review-standing";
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

/**
 * Whether the PR is Dependabot's own: its branch, its author, and every commit signed and linked to
 * its account. Anyone who can push can name a branch `dependabot/…`, so the name alone is nothing.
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
    foreignCommits(commits, DEPENDABOT_LOGIN) === null
  );
}

/** What the App's own checks on an open PR's head ask of the sweep; null: leave it alone. */
export type CatchUp =
  | { kind: "capped" }
  /** `mayStart` false: a finished check stands, so only what is missing beside it is posted. */
  | { kind: "post"; mayStart: boolean };

/**
 * AI-1520: reads the App's checks of both reviewers on a head. `required`: under the required
 * names, where a missing or unfinished one blocks the PR. A finished check is never reviewed again,
 * also when the record is gone, unless it says a cap stopped the review or its start is retried.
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
  const records = (state?.dispatches ?? []).filter((d) => sameCommit(d, pr));
  if (says("draft") && !pr.draft) return { kind: "post", mayStart: true };
  // While its record is kept, the pass over the records tries it again.
  if (says("retrying") && records.length === 0) return { kind: "post", mayStart: true };
  if (finished.length === names.length) return null;
  const running = records.some((d) => d.status === "open");
  if (running && newest.every((c) => c !== null)) return null;
  return { kind: "post", mayStart: finished.length === 0 };
}

/** Whether the commit's review runs or gave a verdict, by the control plane's record. */
export const reviewedOn = (state: ReviewDispatchState | null, commit: ReviewedCommit): boolean =>
  (state?.dispatches.some((d) => sameCommit(d, commit) && d.status === "open") ?? false) ||
  REVIEWERS.some((role) => verdictOn(state, commit, role) !== null);
