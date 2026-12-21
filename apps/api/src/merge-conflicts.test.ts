import {
  InMemoryCodeHost,
  InMemoryMergeQueueStore,
  InMemoryWorkTracker,
  type HeadCheck,
  type PullRequest,
} from "@andy/contracts";
import { MergeQueue, queueTicketFacts, systemReasonOf } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { PullRequestMerger, type ConflictResolver } from "./merge";

/**
 * AI-853: a queued session PR whose update from main GitHub can't merge goes to one agent task
 * (an update-from-main task) on its branch first. While it runs the PR stays queued; the resolved
 * head merges once its checks pass. When no task can run, the PR goes to Andy as before.
 */

const REPO = "albernhagen/andy-intelligence";
const REQUIRED = ["ci", "adversarial-review", "security-review"];
const REVIEWER = "15368";
const HEAD = "a".repeat(40);
const RESOLVED = "1".repeat(40);

const passed: HeadCheck[] = REQUIRED.map((name) => ({
  name,
  status: "completed",
  conclusion: "success",
  sourceId: REVIEWER,
}));

async function setup(resolves: boolean | null, running = false) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const tracker = new InMemoryWorkTracker();
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  await tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  await tracker.updateProject("ai", { mergeMode: "all-clean" });
  const ticket = await tracker.createTicket(
    "ai",
    { title: "Session change", type: "feature" },
    "andy",
  );
  await tracker.updateTicket(
    "ai",
    ticket.id,
    { stage: { to: "ready_for_review", reason: null } },
    "andy",
  );
  const pullRequest: PullRequest = {
    number: 7,
    state: "open",
    draft: false,
    title: `${ticket.key}: Session change`,
    bodyFirstLine: `https://ai.andybernhagen.com/p/ai/t/${ticket.key}`,
    fromFork: false,
    intoDefaultBranch: true,
    headRef: `${ticket.key}/session-change`,
    headSha: HEAD,
    baseRef: "main",
    url: `https://github.com/${REPO}/pull/7`,
    labels: [],
  };
  host.requiredChecks = REQUIRED.map((name) => ({ name, sourceId: REVIEWER }));
  host.pullRequests.set(7, {
    pullRequest,
    files: { items: [{ path: "apps/api/src/a.ts", previousPath: null }], complete: true },
    checks: { items: passed, complete: true },
    commits: { items: [], complete: true },
  });
  await tracker.linkPullRequest(
    "ai",
    ticket.id,
    { number: 7, url: pullRequest.url, state: "open" },
    "system",
  );
  const checks = new Map<string, HeadCheck[]>([[HEAD, passed]]);
  host.listHeadChecks = async (_repo, sha) => ({ items: checks.get(sha) ?? [], complete: true });
  // GitHub reports a conflict, and its own update of the branch can't merge main in.
  host.conflictsWithDefault.add(HEAD);
  host.conflicting.add(7);
  const asked: number[] = [];
  const resolver: ConflictResolver = {
    async resolveQueuedConflict(_project, t, pr) {
      expect(t.id).toBe(ticket.id);
      asked.push(pr.number);
      return resolves === true;
    },
    async conflictTaskRunning() {
      return running;
    },
  };
  let now = new Date();
  const clock = () => now;
  /** Moves the clock on by `minutes`. */
  const later = (minutes: number) => {
    now = new Date(now.getTime() + minutes * 60_000);
  };
  const queue = new MergeQueue(new InMemoryMergeQueueStore(), host, clock);
  const merger = new PullRequestMerger(tracker, host, null, clock, queue);
  if (resolves !== null) merger.resolveConflictsWith(resolver);
  /** The agent task pushed the resolved head; its checks as given. */
  const resolved = (headChecks: HeadCheck[] = passed) => {
    host.pullRequests.get(7)!.pullRequest.headSha = RESOLVED;
    checks.set(RESOLVED, headChecks);
  };
  const merge = () => merger.merge({ projectId: "ai", repo: REPO, number: 7 }, "user:andy");
  /** Merge when green mode queues the PR on its own (ADR-0223), then the queue reads it. */
  const autoQueue = async () => {
    await queue.offer(REPO, {
      projectId: "ai",
      number: 7,
      kind: "merge_pr",
      actor: "system",
      headSha: HEAD,
      ticket: queueTicketFacts(ticket),
    });
    return queue.advance(REPO, [7]);
  };
  const flagged = async () => (await tracker.getTicket("ai", ticket.id))!;
  return { tracker, host, ticket, queue, merge, autoQueue, resolved, flagged, asked, later };
}

describe("PullRequestMerger: a queued conflict goes to an agent task first (AI-853)", () => {
  it("GivenAConflictGitHubCannotUpdate_WhenAnAgentTaskStarts_ThenThePrStaysQueuedAndAndyIsNotFlagged", async () => {
    const t = await setup(true);
    const res = await t.merge();
    expect(res).toMatchObject({
      merged: false,
      queued: true,
      queueNote: "update from main requested",
    });
    expect(t.asked).toEqual([7]);
    expect((await t.flagged()).needsAttention).toBe(false);
  });

  it("GivenTheAgentTaskResolvedTheConflict_WhenTheNewHeadsChecksPass_ThenTheQueueMergesIt", async () => {
    const t = await setup(true);
    await t.merge();
    t.resolved([{ ...passed[0]!, status: "in_progress", conclusion: null }, ...passed.slice(1)]);
    await t.queue.advance(REPO, [7]);
    expect(t.host.merges).toEqual([]);

    t.resolved();
    await t.queue.advance(REPO, [7]);
    expect(t.host.merges).toEqual([{ fullName: REPO, number: 7, sha: RESOLVED }]);
  });

  it("GivenAnAutomaticEntryAndTheTaskStillRuns_WhenTheHoldCapDropsTheParkedPr_ThenAndyIsNotFlaggedYet", async () => {
    // The queue's 60-minute hold cap is shorter than the task's limit (105 minutes). The
    // automatic entry rejoins the queue on its own once the task pushes a resolved head.
    const t = await setup(true, true);
    await t.autoQueue();
    expect(t.asked).toEqual([7]);
    t.later(61);
    const outcomes = await t.queue.advance(REPO, [7]);
    expect(outcomes).toContainEqual(expect.objectContaining({ number: 7, outcome: "dropped" }));
    const ticket = await t.flagged();
    expect(ticket.needsAttention).toBe(false);
    const events = await t.tracker.listEvents("ai", t.ticket.id);
    const note = events.find((e) => e.kind === "comment" && e.body?.includes("dropped PR #7"));
    expect(note?.body).toContain("still resolving its conflict");
    expect(note?.body).not.toContain("Needs you:");
  });

  it("GivenACallersEntryAndTheTaskStillRuns_WhenTheHoldCapDropsTheParkedPr_ThenItsTicketNeedsAndy", async () => {
    // A merge_pr entry doesn't rejoin on its own: if the task then succeeds, only this flag
    // tells Andy to merge the resolved head again.
    const t = await setup(true, true);
    await t.merge();
    t.later(61);
    const outcomes = await t.queue.advance(REPO, [7]);
    expect(outcomes).toContainEqual(expect.objectContaining({ number: 7, outcome: "dropped" }));
    const ticket = await t.flagged();
    expect(ticket.needsAttention).toBe(true);
    expect(ticket.needsYouReason).toMatchObject({ kind: "system", cause: "merge_failed" });
  });

  it("GivenTheTaskEnded_WhenTheHoldCapDropsTheParkedPr_ThenItsTicketNeedsAndy", async () => {
    const t = await setup(true, false);
    await t.merge();
    t.later(61);
    await t.queue.advance(REPO, [7]);
    const ticket = await t.flagged();
    expect(ticket.needsAttention).toBe(true);
    expect(ticket.needsYouReason).toMatchObject({ kind: "system", cause: "merge_failed" });
  });

  it("GivenNoAgentTaskCanRun_WhenTheQueueFindsTheConflict_ThenThePrIsDroppedAndItsTicketNeedsAndy", async () => {
    const t = await setup(false);
    const res = await t.merge();
    expect(res.queueNote).toContain("conflicts with the default branch");
    expect(t.asked).toEqual([7]);
    const ticket = await t.flagged();
    expect(ticket.needsAttention).toBe(true);
    expect(ticket.needsYouReason).toMatchObject({ kind: "system", cause: "merge_failed" });
  });

  it("GivenNoResolverWired_WhenTheQueueFindsTheConflict_ThenItIsDroppedToAndyAsBefore", async () => {
    const t = await setup(null);
    const res = await t.merge();
    expect(res.queueNote).toContain("conflicts with the default branch");
    expect((await t.flagged()).needsAttention).toBe(true);
  });

  it("GivenTheTicketIsFlaggedByAStoppedUpdateFromMain_WhenTheQueueDropsThePr_ThenTheFilesNoteStays", async () => {
    const t = await setup(false);
    const note = "Update from main stopped on PR #7 (a conflict it couldn't resolve). Files: a.ts.";
    await t.tracker.updateTicket(
      "ai",
      t.ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: systemReasonOf("sync_stopped", note, new Date()),
        },
      },
      "system",
    );
    await t.merge();
    const ticket = await t.flagged();
    expect(ticket.needsYouReason).toMatchObject({ cause: "sync_stopped", note });
    const events = await t.tracker.listEvents("ai", t.ticket.id);
    expect(events.some((e) => e.kind === "comment" && e.body?.includes("dropped PR #7"))).toBe(
      true,
    );
  });
});
