import {
  InMemoryCodeHost,
  InMemoryMergeQueueStore,
  InMemoryRunStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type QueuedCheck,
  type RunPatch,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { MERGE_BATCH_MAX_MS, MERGE_BATCH_QUIET_MS, MergeBatches, withMerge } from "./merge-batch";
import { MergeQueue, type QueueJudge } from "./merge-queue";
import { RunService } from "./runs";
import { MAX_SYNC_RUNS_PER_PR_PER_DAY, SyncRuns, maySync, syncPendingFor } from "./sync-runs";
import { syncWaiting } from "./status-line";
import { WorkflowExecutor } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const MINUTE = 60_000;

describe("withMerge (AI-1578)", () => {
  const at = (minutes: number) =>
    new Date(Date.parse("2027-01-01T12:00:00.000Z") + minutes * MINUTE);
  const merges = (...minutes: number[]) =>
    minutes.reduce<ReturnType<typeof withMerge> | undefined>(
      (b, m) => withMerge(b, at(m)),
      undefined,
    )!;

  it("GivenAMergeLessThanFiveMinutesAfterTheLast_WhenAdded_ThenItJoinsTheBatch", () => {
    expect(merges(0, 4.9)).toEqual({
      firstMergeAt: at(0).toISOString(),
      lastMergeAt: at(4.9).toISOString(),
    });
  });

  it("GivenAMergeFiveMinutesAfterTheLast_WhenAdded_ThenItOpensANewBatch", () => {
    expect(merges(0, 5).firstMergeAt).toBe(at(5).toISOString());
  });

  it("GivenABatchOfTwentyMinutes_WhenAnotherMergeComes_ThenItOpensANewBatch", () => {
    expect(merges(0, 4, 8, 12, 16, 19.9).firstMergeAt).toBe(at(0).toISOString());
    expect(merges(0, 4, 8, 12, 16, 19.9, 20).firstMergeAt).toBe(at(20).toISOString());
  });

  it("GivenAnInstanceWhoseClockIsBehind_WhenItAddsAMerge_ThenTheLastMergeStays", () => {
    expect(merges(0, 2, 1).lastMergeAt).toBe(at(2).toISOString());
  });
});

describe("maySync in an open batch of merges (AI-1578)", () => {
  const project = { paused: false, buildEnabled: true };
  const counts = {
    globalActive: 0,
    quotaLevel: "ok" as const,
    syncsToday: 0,
    ticketBusy: false,
    mergeBatchOpen: true,
  };

  it("GivenOnlyTheBatchHoldsIt_WhenAsked_ThenItWaitsForTheBatch", () => {
    expect(maySync(project, counts)).toBe("merge_batch");
  });

  it("GivenTheDailyCapToo_WhenAsked_ThenTheCapIsNamed", () => {
    expect(maySync(project, { ...counts, syncsToday: MAX_SYNC_RUNS_PER_PR_PER_DAY })).toBe(
      "daily_cap",
    );
  });
});

describe("SyncRuns with batches of merges (AI-1578)", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let queues: InMemoryMergeQueueStore;
  let queue: InMemoryWatchdogQueue;
  let scheduled: MockInstance<(check: QueuedCheck) => Promise<"scheduled" | "duplicate">>;
  let logged: MockInstance;
  let sync: SyncRuns;
  let projectId: string;
  const clock = () => now;
  const pass = (ms: number) => (now = new Date(now.getTime() + ms));

  /** A ticket in review with open PR #`n`, as a build's PR (waiting for Andy's merge) or a session's. */
  async function openPr(n: number, head: string, kind: "agent" | "session" = "agent") {
    const ticket = await tracker.createTicket(projectId, { title: `Thing ${n}` }, "andy");
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const url = `${REPO.url}/pull/${n}`;
    const branch = kind === "agent" ? `agent/${ticket.key}/run-${n}` : `claude/thing-${n}`;
    const link = { number: n, url, state: "open" as const };
    await tracker.linkPullRequest(projectId, ticket.id, link, "system");
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft: false,
        title: ticket.title,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: head,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    let buildId: string | null = null;
    if (kind === "agent") {
      const run = await store.create({
        projectId,
        ticketId: ticket.id,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
        tier: null,
        deadline: null,
        prompt: null,
        maxTurns: null,
      });
      const patch: RunPatch = {
        status: "succeeded",
        branch,
        links: { pullRequest: url },
        mergeVerdict: "wait",
        verdictReasons: ["kept_path"],
      };
      await store.update(run.id, patch, ["queued"]);
      buildId = run.id;
    }
    const syncs = async () =>
      (await store.listForTicket(projectId, ticket.id)).filter((r) => r.step === "sync");
    const build = async () => (await store.get(buildId!))!;
    return { ticket, url, syncs, build };
  }

  const checksQueued = () =>
    scheduled.mock.calls.map(([c]) => c).filter((c) => c.kind === "merge_batch");

  beforeEach(async () => {
    logged = vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2027-01-01T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    queues = new InMemoryMergeQueueStore();
    queue = new InMemoryWatchdogQueue();
    scheduled = vi.spyOn(queue, "scheduleCheck");
    const runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    const batches = new MergeBatches(queues, queue, clock);
    sync = new SyncRuns(tracker, store, runs, host, clock, null, batches);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  it("GivenThreeMergesMinutesApart_WhenTheBatchEnds_ThenEachConflictingPrGetsOneUpdate", async () => {
    const agent = await openPr(40, sha("a"));
    const session = await openPr(41, sha("b"), "session");
    const clean = await openPr(42, sha("c"));
    host.conflictsWithDefault.add(sha("a"));
    host.conflictsWithDefault.add(sha("b"));

    for (const gap of [0, 4 * MINUTE, 4 * MINUTE]) {
      pass(gap);
      await sync.defaultBranchMoved(projectId, REPO.fullName);
      // A task ending, and the hourly pass, run the same tick: it waits too.
      await sync.next(projectId);
    }
    expect([...(await agent.syncs()), ...(await session.syncs())]).toEqual([]);
    expect(syncWaiting([await agent.build()])).toContain("more PRs may still merge");

    // The first merges' checks come before the batch's end and do nothing.
    const due = checksQueued().map((c) => Date.parse(c.at));
    expect(due.map((d) => (d - Date.parse("2027-01-01T12:00:00.000Z")) / MINUTE)).toEqual([
      5, 9, 13,
    ]);
    now = new Date(due[1]!);
    expect(await sync.mergeBatchEnded(projectId)).toBe("waiting");
    expect(await agent.syncs()).toEqual([]);

    now = new Date(due[2]!);
    expect(await sync.mergeBatchEnded(projectId)).toBe("checked");
    await sync.next(projectId);
    expect(await agent.syncs()).toHaveLength(1);
    expect(await session.syncs()).toHaveLength(1);
    expect(await clean.syncs()).toEqual([]);
  });

  it("GivenMergesThatKeepComing_WhenTwentyMinutesPassSinceTheFirst_ThenTheUpdatesStart", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    const first = now.getTime();
    while (now.getTime() - first < MERGE_BATCH_MAX_MS - MINUTE) {
      await sync.defaultBranchMoved(projectId, REPO.fullName);
      pass(3 * MINUTE);
    }
    const last = Date.parse(checksQueued().at(-1)!.at);
    expect(last - first).toBe(MERGE_BATCH_MAX_MS);

    now = new Date(last);
    expect(await sync.mergeBatchEnded(projectId)).toBe("checked");

    expect(await pr.syncs()).toHaveLength(1);
  });

  it("GivenTheCheckCantBeQueued_WhenTheHourlyPassTicks_ThenTheUpdateStartsAndTheFailureIsLogged", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    scheduled.mockRejectedValue(new Error("queue down"));

    expect(await sync.defaultBranchMoved(projectId, REPO.fullName)).toBe(true);

    const errors = logged.mock.calls.map(([line]) => String(line)).filter((l) => /ERROR/.test(l));
    expect(errors).toEqual([expect.stringContaining("queue down")]);
    expect(await pr.syncs()).toEqual([]);
    pass(MERGE_BATCH_QUIET_MS);
    // What the hourly open PR pass calls for a conflicting PR.
    await sync.next(projectId);
    expect(await pr.syncs()).toHaveLength(1);
  });

  it("GivenTheBatchCantBeRecorded_WhenMainMoves_ThenNothingStartsAndTheWebhookHearsIt", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    vi.spyOn(queues, "put").mockRejectedValue(new Error("store down"));

    expect(await sync.defaultBranchMoved(projectId, REPO.fullName)).toBe(false);
    expect(await pr.syncs()).toEqual([]);
  });

  it("GivenAnOpenBatch_WhenAndyPressesTheButton_ThenTheUpdateStartsAtOnce", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId, REPO.fullName);
    const note = "Needs you: PR #40 reached its cap.";
    const needsYouReason = {
      kind: "system" as const,
      cause: "sync_cap" as const,
      note,
      at: now.toISOString(),
    };
    await tracker.updateTicket(
      projectId,
      pr.ticket.id,
      { fields: { needsAttention: true, needsYouReason } },
      "system",
    );

    await sync.requestStart(projectId, pr.ticket.id, "andy");

    expect(await pr.syncs()).toHaveLength(1);
  });

  it("GivenAnOpenBatch_WhenTheMergeQueueAsksForAQueuedPrsConflict_ThenThePrStaysAndNothingStarts", async () => {
    const pr = await openPr(41, sha("b"), "session");
    host.conflictsWithDefault.add(sha("b"));
    await sync.defaultBranchMoved(projectId, REPO.fullName);
    const project = (await tracker.getProject(projectId))!;
    const open = (await host.getPullRequest(REPO.fullName, 41))!;

    const since = now.toISOString();
    expect(await sync.resolveQueuedConflict(project, pr.ticket, open, since)).toBe(true);
    expect(await pr.syncs()).toEqual([]);
  });

  it("GivenAMergeInAnotherRepoOfTheProject_WhenItMoves_ThenNoBatchOpens", async () => {
    await sync.defaultBranchMoved(projectId, "albernhagen/other");

    expect(checksQueued()).toEqual([]);
    expect((await queues.get(REPO.fullName)).mergeBatch).toBeUndefined();
  });

  it("GivenAPrWaitingForAndy_WhenAMergeMakesItConflict_ThenItIsMarkedUpdatingUntilTheConflictGoes", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId, REPO.fullName);
    expect((await pr.build()).updatingSince).toBe(now.toISOString());

    // Main changed back with no new head: the gate's verdict still stands.
    host.conflictsWithDefault.delete(sha("a"));
    await sync.next(projectId);
    expect((await pr.build()).updatingSince).toBeNull();
  });

  it("GivenAnUpdatesNewHeadTheGateHasntJudged_WhenATickRuns_ThenItIsStillUpdating", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId, REPO.fullName);
    const since = now.toISOString();
    pass(MERGE_BATCH_QUIET_MS);
    await sync.mergeBatchEnded(projectId);
    expect(await pr.syncs()).toHaveLength(1);

    // The task pushed and reported before `synchronize` arrived: the stored verdict is the old one.
    host.pullRequests.get(40)!.pullRequest.headSha = sha("d");
    await sync.next(projectId);

    expect(await pr.build()).toMatchObject({ mergeVerdict: "wait", updatingSince: since });
  });

  it("GivenAConflictTheHostHasntWorkedOut_WhenTheBatchIsOpen_ThenThePrIsntCalledConflicting", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsUnknown.add(sha("a"));
    host.behindDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId, REPO.fullName);
    expect(await pr.build()).toMatchObject({ prSync: null });
    expect((await pr.build()).updatingSince).toBeUndefined();

    // The end of the batch looks again: still unknown and behind counts as a conflict.
    pass(MERGE_BATCH_QUIET_MS);
    await sync.mergeBatchEnded(projectId);
    expect(await pr.syncs()).toHaveLength(1);
  });

  it("GivenAWaitingUpdate_WhenTheNewHeadHasNoConflict_ThenItNoLongerHoldsTheGate", async () => {
    const pr = await openPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId, REPO.fullName);
    const build = await pr.build();

    expect(syncPendingFor(build, [], now, true)).toBe(true);
    expect(syncPendingFor(build, [], now)).toBe(true);
    expect(syncPendingFor(build, [], now, false)).toBe(false);
  });
});

describe("MergeQueue and batches of merges (AI-1578)", () => {
  it("GivenThePrsItMerges_WhenAMergeLands_ThenItJoinsTheBatchInTheSameWrite", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let now = new Date("2027-01-01T12:00:00.000Z");
    const store = new InMemoryMergeQueueStore();
    const queue = new MergeQueue(store, { branchSha: async () => sha("1") }, () => now);
    let clean = true;
    const judge: QueueJudge = {
      judge: async (_repo, { headSha }) =>
        clean
          ? { state: "merge", headSha, baseRef: "main", baseSha: sha("1") }
          : { state: "pending", headSha, reasons: ["checks_pending"] },
      merge: async () => ({ merged: true, sha: sha("2") }),
      requestSync: async () => undefined,
      needsYou: async () => undefined,
    };
    queue.register("gate", judge);
    const offer = (number: number) =>
      queue.offer(REPO.fullName, {
        projectId: "ai",
        number,
        kind: "gate",
        actor: "system",
        headSha: sha("a"),
      });
    const batch = async () => (await store.get(REPO.fullName)).mergeBatch;
    const first = now.toISOString();
    await offer(1);
    expect(await batch()).toEqual({ firstMergeAt: first, lastMergeAt: first });

    now = new Date(now.getTime() + MINUTE);
    clean = false;
    await offer(2);
    // Waiting is no merge: the batch stays as it was.
    expect(await batch()).toEqual({ firstMergeAt: first, lastMergeAt: first });
    clean = true;
    await queue.advance(REPO.fullName, [2]);
    expect(await batch()).toEqual({ firstMergeAt: first, lastMergeAt: now.toISOString() });
  });
});
