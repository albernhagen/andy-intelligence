import { InMemoryCodeHost, InMemoryMergeQueueStore, InMemoryWorkTracker } from "@andy/contracts";
import type { HeadCheck } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MainFixes } from "./main-fixes";
import {
  MAX_RERUNS_PER_ROUND,
  MainCheckReruns,
  REFUSED_RERUN_MS,
  flakyTitle,
  lookAtMain,
} from "./main-reruns";
import { MergeQueue } from "./merge-queue";
import { TicketService } from "./tickets";

const REPO = "albernhagen/andy-intelligence";
const TIP = "d".repeat(40);
const check = (name: string, conclusion: HeadCheck["conclusion"], id: number): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: null,
  id,
});

describe("MainCheckReruns", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let reruns: MainCheckReruns;
  let projectId: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    tracker = new InMemoryWorkTracker();
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] })).id;
    reruns = new MainCheckReruns(host, tracker);
  });

  it("GivenFailedChecksOnTheTip_WhenRerun_ThenEachFailedRunIsRerunAndTheirNamesReturn", async () => {
    host.commitChecks.set(TIP, {
      items: [check("ci", "failure", 1), check("e2e", "timed_out", 2), check("lint", "success", 3)],
      complete: true,
    });
    expect(await reruns.rerunFailed(REPO, TIP, ["ci", "e2e", "lint"])).toEqual({
      checks: ["ci", "e2e"],
      ids: [1, 2],
    });
    expect(host.reruns).toEqual([1, 2]);
  });

  it("GivenARefusedOrIdlessRun_WhenRerun_ThenItIsLeftOut", async () => {
    host.commitChecks.set(TIP, {
      items: [check("ci", "failure", 1), { ...check("e2e", "failure", 2), id: null }],
      complete: true,
    });
    host.refuseRerun.add(1);
    expect(await reruns.rerunFailed(REPO, TIP, ["ci", "e2e"])).toEqual({ checks: [], ids: [] });
    expect(host.reruns).toEqual([]);
  });

  it("GivenAHostThatThrows_WhenRerun_ThenNothingReturnsAndNothingThrows", async () => {
    vi.spyOn(host, "listHeadChecks").mockRejectedValueOnce(new Error("quota"));
    expect(await reruns.rerunFailed(REPO, TIP, ["ci"])).toEqual({ checks: [], ids: [] });
    host.commitChecks.set(TIP, { items: [check("ci", "failure", 1)], complete: true });
    vi.spyOn(host, "rerunCheck").mockRejectedValueOnce(new Error("boom"));
    expect(await reruns.rerunFailed(REPO, TIP, ["ci"])).toEqual({ checks: [], ids: [] });
  });

  it("GivenRequiredChecksOnTheTip_WhenMainStateRead_ThenItReflectsThem", async () => {
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    host.commitChecks.set(TIP, {
      items: [{ ...check("ci", null, 1), status: "in_progress" }],
      complete: true,
    });
    expect(await reruns.mainState(REPO, TIP, [])).toEqual({
      state: "running",
      failing: [],
    });
    host.commitChecks.set(TIP, { items: [check("ci", "success", 2)], complete: true });
    expect(await reruns.mainState(REPO, TIP, [1])).toEqual({
      state: "passed",
      failing: [],
    });
  });

  it("GivenAnUnknownRepo_WhenMainStateRead_ThenNull", async () => {
    expect(await reruns.mainState("someone/else", TIP, [])).toBeNull();
  });

  it("GivenAListingStillShowingTheReplacedRun_WhenMainStateRead_ThenItIsRunningNotFailed", async () => {
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    host.commitChecks.set(TIP, { items: [check("ci", "failure", 1)], complete: true });
    expect(await reruns.mainState(REPO, TIP, [1])).toEqual({
      state: "running",
      failing: [],
    });
    expect(await reruns.mainState(REPO, TIP, [])).toEqual({
      state: "failed",
      failing: ["ci"],
    });
  });

  it("GivenACheckThatPassedOnlyOnItsRerun_WhenFlaky_ThenOneBugTicketPerCheckAndARepeatComments", async () => {
    await reruns.flaky(REPO, projectId, TIP, ["ci"]);
    const [ticket] = await tracker.listTickets(projectId);
    expect(ticket).toMatchObject({ title: flakyTitle("ci"), type: "bug" });
    expect(ticket!.body).toContain("not a fix");
    expect(ticket!.body).toContain(`https://github.com/${REPO}/commit/${TIP}`);

    await reruns.flaky(REPO, projectId, "e".repeat(40), ["ci"]);
    expect(await tracker.listTickets(projectId)).toHaveLength(1);
    const events = await tracker.listEvents(projectId, ticket!.id);
    expect(events.some((e) => e.kind === "comment" && e.body?.startsWith("Seen again"))).toBe(true);
  });
});

describe("lookAtMain: main's round with no PR queued (AI-1566)", () => {
  const NEXT = "e".repeat(40);
  let now: Date;
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryMergeQueueStore;
  let queue: MergeQueue;
  let projectId: string;
  let start: ReturnType<typeof vi.fn>;

  const onTip = (...items: HeadCheck[]) => host.commitChecks.set(TIP, { items, complete: true });
  const look = (sha = TIP, tip = TIP) => lookAtMain(queue, projectId, { repo: REPO, sha, tip });
  const round = async () => (await store.get(REPO)).mainRerun;
  const titles = async () => (await tracker.listTickets(projectId)).map((t) => t.title);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2027-01-01T03:47:00.000Z");
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.requiredChecks = [
      { name: "ci", sourceId: null },
      { name: "e2e", sourceId: null },
    ];
    tracker = new InMemoryWorkTracker(() => now);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true });
    store = new InMemoryMergeQueueStore();
    start = vi.fn(async () => ({}));
    const runs = { start, activeForTicket: async () => [] } as never;
    const tickets = new TicketService(
      tracker,
      null,
      async () => {},
      () => now,
    );
    queue = new MergeQueue(
      store,
      host,
      () => now,
      undefined,
      new MainCheckReruns(host, tracker),
      new MainFixes(
        host,
        tracker,
        () => tickets,
        runs,
        () => now,
      ),
    );
  });

  it("GivenARedTip_WhenItsReRunFailsToo_ThenOneFixIsFiledAndItsBuildStarts", async () => {
    onTip(check("ci", "failure", 1), check("e2e", "success", 2));
    expect(await look()).toBe("failed");
    expect(host.reruns).toEqual([1]);
    expect(await round()).toMatchObject({ sha: TIP, checks: ["ci"], outcome: "running" });
    expect(await titles()).toEqual([]);

    onTip(check("ci", "failure", 3), check("e2e", "success", 2));
    await Promise.all([look(), look()]);
    await look();
    expect(await titles()).toEqual(["Fix main: ci is red"]);
    expect(start).toHaveBeenCalledOnce();
    expect(host.reruns).toEqual([1]);
    expect(await round()).toMatchObject({ outcome: "failed", fix: { key: "AI-1" } });
  });

  it("GivenTwoDeliveriesOfTheSameRedCommit_WhenBothAreLookedAt_ThenOneRoundAndOneTicket", async () => {
    onTip(check("ci", "failure", 1), check("e2e", "success", 2));
    await Promise.all([look(), look()]);
    expect(await round()).toMatchObject({ checks: ["ci"], ids: [1], outcome: "running" });
    onTip(check("ci", "failure", 3), check("e2e", "success", 2));
    await Promise.all([look(), look()]);
    expect(await titles()).toEqual(["Fix main: ci is red"]);
  });

  it("GivenTheReRunPasses_WhenLookedAt_ThenTheFlakyTicketIsFiledOnceAndNoFix", async () => {
    onTip(check("ci", "failure", 1), check("e2e", "success", 2));
    await look();
    onTip(check("ci", "success", 3), check("e2e", "success", 2));
    expect(await look()).toBe("passed");
    await look();
    expect(await titles()).toEqual([flakyTitle("ci")]);
    expect(await round()).toMatchObject({ outcome: "passed", fix: null });
  });

  it("GivenACheckThatFailsFirstDuringTheRound_WhenLookedAt_ThenItIsReRunOnceBeforeAFix", async () => {
    // GitHub refuses a second job's re-run while the first one's workflow runs.
    onTip(check("ci", "failure", 1), check("e2e", "failure", 2));
    host.refuseRerun.add(2);
    await look();
    onTip(check("ci", "success", 3), check("e2e", "failure", 2));
    await look();
    expect(await titles()).toEqual([]);

    host.refuseRerun.clear();
    await look();
    expect(host.reruns).toEqual([1, 2]);
    expect(await round()).toMatchObject({ checks: ["ci", "e2e"], ids: [1, 2], outcome: "running" });
    onTip(check("ci", "success", 3), check("e2e", "failure", 4));
    await look();
    expect(await titles()).toEqual(["Fix main: e2e is red"]);
  });

  it("GivenARefusalThatLasts_WhenHalfAnHourPassed_ThenTheCheckCountsAsRed", async () => {
    onTip(check("ci", "failure", 1), check("e2e", "failure", 2));
    host.refuseRerun.add(2);
    await look();
    onTip(check("ci", "success", 3), check("e2e", "failure", 2));
    now = new Date(now.getTime() + REFUSED_RERUN_MS);
    await look();
    expect(await titles()).toEqual(["Fix main: e2e is red"]);
  });

  it("GivenARoundThatReRanItsMost_WhenAnotherCheckFails_ThenItCountsAsRedWithNoMoreReRuns", async () => {
    onTip(check("ci", "failure", 1), check("e2e", "success", 2));
    await look();
    const q = await store.get(REPO);
    const checks = Array.from({ length: MAX_RERUNS_PER_ROUND }, (_, i) => `c${i}`);
    await store.put({ ...q, mainRerun: { ...q.mainRerun!, checks } }, q.version);
    onTip(check("ci", "success", 3), check("e2e", "failure", 4));
    await look();
    expect(host.reruns).toEqual([1]);
    expect(await titles()).toEqual(["Fix main: e2e is red"]);
  });

  it("GivenMainMovedOnDuringTheReRun_WhenItEnds_ThenOnlyAPassIsSettled", async () => {
    onTip(check("ci", "failure", 1), check("e2e", "success", 2));
    await look();
    onTip(check("ci", "failure", 3), check("e2e", "success", 2));
    await look(TIP, NEXT);
    expect(await titles()).toEqual([]);
    onTip(check("ci", "success", 4), check("e2e", "success", 2));
    await look(TIP, NEXT);
    expect(await titles()).toEqual([flakyTitle("ci")]);
  });

  it("GivenThreeFixesToday_WhenAnotherCommitIsRed_ThenTheFourthWaitsForAndyAndAnOpenOneIsReused", async () => {
    const red = async (sha: string, id: number) => {
      host.commitChecks.set(sha, { items: [check("ci", "failure", id)], complete: true });
      await look(sha, sha);
      host.commitChecks.set(sha, { items: [check("ci", "failure", id + 1)], complete: true });
      await look(sha, sha);
    };
    await red("1".repeat(40), 10);
    await red("2".repeat(40), 20);
    expect(await titles()).toHaveLength(1); // one open fix per repo
    for (let i = 3; i <= 5; i++) {
      for (const t of await tracker.listTickets(projectId)) {
        const stage = { to: "done" as const, forced: true, reason: null };
        await tracker.updateTicket(projectId, t.id, { stage }, "andy");
      }
      await red(String(i).repeat(40), i * 10);
    }
    expect(await titles()).toHaveLength(4);
    expect(start).toHaveBeenCalledTimes(3);
    const flagged = (await tracker.listTickets(projectId)).filter((t) => t.needsAttention);
    expect(flagged).toHaveLength(1);
  });

  it("GivenARoundThatHeldAQueuedPr_WhenItPasses_ThenTheQueueMoves", async () => {
    const advance = vi.spyOn(queue, "advance").mockResolvedValue([]);
    onTip(check("ci", "failure", 1), check("e2e", "success", 2));
    await look();
    const q = await store.get(REPO);
    const entry = {
      projectId,
      number: 7,
      kind: "gate" as const,
      enqueuedAt: now.toISOString(),
      enqueuedBy: "system",
      headSha: NEXT,
      syncs: 0,
      syncRequestedSha: null,
      judgedSince: null,
      approval: null,
      approvedDiff: null,
      lastNote: null,
    };
    await store.put({ ...q, entries: [entry] }, q.version);
    onTip(check("ci", "success", 3), check("e2e", "success", 2));
    await look();
    await look();
    expect(advance).toHaveBeenCalledOnce();
  });

  it("GivenTheStoreFails_WhenLookedAt_ThenItIsLoggedNotThrown", async () => {
    vi.spyOn(store, "get").mockRejectedValue(new Error("store down"));
    expect(await look()).toBeNull();
    expect(
      await lookAtMain({ ...queue, rounds: null, advance: vi.fn() }, projectId, {
        repo: REPO,
        sha: TIP,
        tip: TIP,
      }),
    ).toBeNull();
  });
});
