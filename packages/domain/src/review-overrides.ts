import {
  REVIEW_ACCEPTED_LABELS,
  REVIEW_DEFERRED_LABEL,
  REVIEW_DISPATCHES_MAX,
  REVIEW_OVERRIDE_LABELS,
  type CodeHost,
  type Project,
  type PullRequest,
  type PullRequestChange,
  type PullRequestEvent,
  type ReviewDispatchLedger,
  type ReviewDispatchState,
  type ReviewOverride,
  type ReviewerRole,
} from "@andy/contracts";
import { movableFindings } from "./review-deferrals";
import { REVIEWERS } from "./review-dispatch-checks";
import { needsReviewFromMain, samePull } from "./review-pull-marks";
import { reviewedOn } from "./review-required";
import {
  acceptedOn,
  overrideOn,
  sameCommit,
  verdictOn,
  type ReviewChecks,
  type ReviewedCommit,
} from "./review-standing";
import { prEvalRefusal } from "./task-eval-runs";

/**
 * AI-1519 (ADR-0759): what passes a check of a review from the default branch without a new
 * verdict. The repo's owner adds `security-accepted` or `review-accepted`, or this platform moved
 * the leftover adversarial findings to tickets. Both hold for one commit, are kept in the ledger
 * and never change the stored verdict, so `ReviewDispatches.passedOn`, which merges a workflow
 * edit without Andy, doesn't count them. A `review-deferred` label by itself means nothing here:
 * only this platform's own record of the move does.
 */

type Update<T> = { state: ReviewDispatchState; result: T };
const EMPTY: ReviewDispatchState = { dispatches: [] };

const labelledRole = (label: string | null): ReviewerRole | undefined =>
  REVIEWERS.find((role) => REVIEW_ACCEPTED_LABELS[role] === label);

/** A draft counts: its review waits, but its labels and commits are the same. */
const refusal = (pr: PullRequest, required: boolean) =>
  prEvalRefusal({
    ...pr,
    draft: false,
    // AI-1520: a required check on a fork's PR passes by these labels only.
    fromFork: pr.fromFork && !required,
  });

export class ReviewOverrides {
  constructor(
    private readonly deps: {
      ledger: ReviewDispatchLedger;
      codeHost: Pick<
        CodeHost,
        | "getPullRequest"
        | "listChangedFiles"
        | "getRepo"
        | "readFile"
        | "postCheck"
        | "removeReviewLabels"
      >;
    },
    private readonly checks: ReviewChecks,
    private readonly now: () => Date,
    private readonly required: {
      /** AI-1520: whether the repo's branch rules take both review checks from this App. */
      fromApp: (repo: string) => Promise<boolean>;
      /** Posts what holds for the PR's commit without the label, and starts its missing review. */
      again: (projectId: string, repo: string, number: number) => Promise<unknown>;
    },
  ) {}

  /** A label or a push on a PR. Resolves to one line for the log; null when it isn't about this. */
  async pullRequestChanged(
    project: Pick<Project, "id">,
    event: PullRequestEvent,
  ): Promise<string | null> {
    const { change, action } = event;
    if (!change) return null;
    if (action === "synchronize") return this.pushed(project.id, event, change);
    const role = labelledRole(change.label);
    if (!role) return null;
    if (action === "labeled") return this.labelAdded(project.id, event, change, role);
    return action === "unlabeled" ? this.labelRemoved(project.id, event, change, role) : null;
  }

  private async labelAdded(
    projectId: string,
    event: PullRequestEvent,
    change: PullRequestChange,
    role: ReviewerRole,
  ): Promise<string> {
    // A PR's own workflow token can add labels, so who sent the event is what counts.
    if (change.by !== "owner") return "skipped: only the repo's owner accepts findings";
    const { repo } = event;
    const { number, headSha } = event.pullRequest;
    const pr = await this.deps.codeHost.getPullRequest(repo, number);
    if (!pr) return "skipped: the PR couldn't be read";
    const required = await this.required.fromApp(repo);
    const why = refusal(pr, required);
    if (why) return `skipped: ${why}`;
    if (pr.headSha !== headSha) return "skipped: the PR has a newer commit";
    if (!pr.labels?.includes(REVIEW_ACCEPTED_LABELS[role])) return "skipped: the label is gone";
    if (!required && !(await needsReviewFromMain(this.deps.codeHost, repo, number))) {
      return "skipped: the PR isn't reviewed from main";
    }
    const commit = { repo, pullNumber: number, headSha };
    const accepted = await this.saveLabel(projectId, commit, {
      role,
      accepted: true,
      at: change.at,
    });
    if (!accepted) return "skipped: already accepted, or removed since";
    await this.checks.show(projectId, commit, role);
    return `accepted: ${role}`;
  }

  /** Whoever removes the label, a workflow included, takes the acceptance back. */
  private async labelRemoved(
    projectId: string,
    event: PullRequestEvent,
    change: PullRequestChange,
    role: ReviewerRole,
  ): Promise<string> {
    const { number, headSha } = event.pullRequest;
    const commit = { repo: event.repo, pullNumber: number, headSha };
    const state = await this.deps.ledger.get(projectId);
    // Nothing kept of this PR: nothing to restore, and nothing to write.
    const known = [...(state?.dispatches ?? []), ...(state?.overrides ?? [])];
    if (!known.some((d) => samePull(d, commit))) return "skipped: no review from main";
    const removed = await this.saveLabel(projectId, commit, {
      role,
      accepted: false,
      at: change.at,
    });
    if (!removed) return "skipped: nothing was accepted on this commit";
    // AI-1520: a commit with no review (a draft, a fork's, over a cap) has no result to restore.
    const reviewed = reviewedOn(await this.deps.ledger.get(projectId), commit);
    if (!reviewed && (await this.required.fromApp(event.repo))) {
      // The pass goes first: `again` posts nothing where another PR on this commit decides.
      const note = "The owner's acceptance was removed and no review of this commit gave a result.";
      await this.checks.show(projectId, commit, role, { note, reason: "retrying" });
      await this.required.again(projectId, event.repo, number);
    } else {
      await this.checks.show(projectId, commit, role);
    }
    return `restored: ${role}`;
  }

  /** Keeps a label's newest change. True when it changed whether the reviewer is accepted. */
  private saveLabel(
    projectId: string,
    commit: ReviewedCommit,
    label: ReviewOverride["labels"][number],
  ): Promise<boolean> {
    return this.deps.ledger.update<boolean>(projectId, (stored) => {
      const state = stored ?? EMPTY;
      const kept = overrideOn(state, commit);
      const before = kept?.labels.find((l) => l.role === label.role);
      const [then, now] = [Date.parse(before?.at ?? ""), Date.parse(label.at)];
      // Older than what is kept, or as old: a removal wins, so an acceptance never outlives it.
      if (before && (now < then || (now === then && label.accepted))) {
        return { state, result: false };
      }
      const others = kept?.labels.filter((l) => l.role !== label.role) ?? [];
      return {
        state: withOverride(state, {
          ...(kept ?? emptyOverride(commit)),
          labels: [...others, label],
        }),
        result: (before?.accepted ?? false) !== label.accepted,
      };
    });
  }

  /**
   * A push: nothing accepted or moved before it counts any more, also when it brings an earlier
   * commit back, and the labels that said so go.
   */
  private async pushed(
    projectId: string,
    event: PullRequestEvent,
    change: PullRequestChange,
  ): Promise<string | null> {
    const { repo } = event;
    const { number, headSha } = event.pullRequest;
    const commit = { repo, pullNumber: number, headSha };
    const state = await this.deps.ledger.get(projectId);
    if (state?.overrides?.some((o) => samePull(o, commit))) {
      const back = await this.deps.ledger.update<Restored[]>(projectId, (s) =>
        dropBefore(s ?? EMPTY, commit, change.at),
      );
      for (const { on, role } of back) await this.checks.show(projectId, on, role);
    }
    // The labels the push found: one added since is for the new commit.
    const stale = REVIEW_OVERRIDE_LABELS.filter((l) => change.labels.includes(l));
    if (stale.length === 0) return null;
    const pr = await this.deps.codeHost.getPullRequest(repo, number);
    const required = await this.required.fromApp(repo);
    if (!pr || refusal(pr, required)) return null;
    if (!required && !(await needsReviewFromMain(this.deps.codeHost, repo, number))) return null;
    const current = await this.deps.ledger.get(projectId);
    const now = { ...commit, headSha: pr.headSha };
    const gone = stale.filter((l) => !standsOn(current, now, l) && pr.labels?.includes(l));
    if (gone.length === 0) return null;
    await this.deps.codeHost.removeReviewLabels(repo, number, gone);
    return `labels removed: ${gone.join(", ")}`;
  }

  /**
   * The texts of both reviews of this commit when the adversarial one failed and the security one
   * passed, for moving leftover findings to tickets; null when there is nothing to move.
   */
  async leftoversOn(
    projectId: string,
    repo: string,
    pr: Pick<PullRequest, "number" | "headSha">,
  ): Promise<{ adversarial: string; security: string } | null> {
    const commit = { repo, pullNumber: pr.number, headSha: pr.headSha };
    if (!mayMove(await this.deps.ledger.get(projectId), commit)) return null;
    const kept = await this.deps.ledger.getReviews(projectId, repo, pr.number);
    const text = (role: ReviewerRole) =>
      kept.find((r) => r.role === role && r.headSha === pr.headSha)?.body;
    const [adversarial, security] = [text("adversarial"), text("security")];
    return adversarial && security ? { adversarial, security } : null;
  }

  /**
   * The platform filed `tickets` for this commit's leftover adversarial findings: records the move
   * and passes that check. False, and nothing changes, when the stored verdict doesn't allow it.
   */
  async findingsMoved(
    projectId: string,
    repo: string,
    pr: Pick<PullRequest, "number" | "headSha">,
    tickets: readonly string[],
  ): Promise<boolean> {
    const texts = await this.leftoversOn(projectId, repo, pr);
    if (!texts || "reason" in movableFindings(texts.adversarial, pr.headSha)) return false;
    const keys = [...new Set(tickets)];
    if (keys.length === 0) return false;
    const commit = { repo, pullNumber: pr.number, headSha: pr.headSha };
    const at = this.now().toISOString();
    const moved = await this.deps.ledger.update<boolean>(projectId, (stored) => {
      const state = stored ?? EMPTY;
      if (!mayMove(state, commit)) return { state, result: false };
      const kept = overrideOn(state, commit) ?? emptyOverride(commit);
      return {
        state: withOverride(state, { ...kept, moved: { tickets: keys, at } }),
        result: true,
      };
    });
    if (moved) await this.checks.show(projectId, commit, "adversarial");
    return moved;
  }
}

const emptyOverride = (commit: ReviewedCommit): ReviewOverride => ({
  repo: commit.repo,
  pullNumber: commit.pullNumber,
  headSha: commit.headSha,
  labels: [],
  moved: null,
});

/** The state with this commit's override replaced, the oldest dropped past the cap. */
function withOverride(state: ReviewDispatchState, next: ReviewOverride): ReviewDispatchState {
  const others = (state.overrides ?? []).filter((o) => !sameCommit(o, next));
  return { ...state, overrides: [...others, next].slice(-REVIEW_DISPATCHES_MAX) };
}

/** Whether findings may move now: a settled review, adversarial failed, nothing else passing it. */
function mayMove(state: ReviewDispatchState | null, commit: ReviewedCommit): boolean {
  const newest = state?.dispatches.findLast((d) => samePull(d, commit));
  return (
    newest?.status === "done" &&
    newest.headSha === commit.headSha &&
    verdictOn(state, commit, "adversarial") === "failed" &&
    verdictOn(state, commit, "security") === "passed" &&
    !acceptedOn(state, commit, "adversarial") &&
    !overrideOn(state, commit)?.moved
  );
}

/** Whether what the label says is on record for this commit. */
function standsOn(
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
  label: (typeof REVIEW_OVERRIDE_LABELS)[number],
): boolean {
  if (label === REVIEW_DEFERRED_LABEL) return !!overrideOn(state, commit)?.moved;
  const role = labelledRole(label);
  // This PR's own: a push removes its label even where another PR's acceptance covers the commit.
  return overrideOn(state, commit)?.labels.some((l) => l.role === role && l.accepted) ?? false;
}

/** A check that passed by an override that is gone now. */
interface Restored {
  on: ReviewedCommit;
  role: ReviewerRole;
}

/**
 * Drops what was decided on this PR up to `at`, the time of a push. The result: every check that
 * passed by it, on the older commits too, since a later push can bring one of them back.
 */
function dropBefore(
  state: ReviewDispatchState,
  pull: Pick<ReviewedCommit, "repo" | "pullNumber">,
  at: string,
): Update<Restored[]> {
  const push = Date.parse(at);
  const later = (time: string) => Date.parse(time) > push;
  const result: Restored[] = [];
  const overrides = (state.overrides ?? []).flatMap((o) => {
    if (!samePull(o, pull)) return [o];
    const [gone, labels] = [
      o.labels.filter((l) => !later(l.at)),
      o.labels.filter((l) => later(l.at)),
    ];
    const moved = o.moved && later(o.moved.at) ? o.moved : null;
    const roles = new Set(gone.filter((l) => l.accepted).map((l) => l.role));
    if (o.moved && !moved) roles.add("adversarial");
    result.push(...[...roles].map((role) => ({ on: o, role })));
    return labels.length > 0 || moved ? [{ ...o, labels, moved }] : [];
  });
  return { state: { ...state, overrides }, result };
}
