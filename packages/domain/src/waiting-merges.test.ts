import {
  InMemoryRunStore,
  type CodeHost,
  InMemoryWorkTracker,
  WAITING_MERGES_MAX,
  type MergeEvidence,
  type MergeWaitReason,
  type RunPatch,
  type Ticket,
  emptyMergeQueue,
  PR_FIX_EMPTY,
  PR_SYNC_EMPTY,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { MergeEvidenceReader } from "./pr-evidence";
import { WaitingMergesReader, pullRequestRef, updatingPatch, waitingRun } from "./waiting-merges";

/** AI-218: "Waiting for your merge", read from the gate's verdict on each build. */

const REPO_URL = "https://github.com/albernhagen/andy-intelligence";
const BODY = [
  "Fixes the board.",
  "",
  "What changed: The board shows lanes.",
  "How it works: It reads tickets once.",
  "Needs you: Turn it on.",
].join("\n");

describe("waiting merges", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let details: Mock<CodeHost["getPullRequestDetails"]>;
  let reader: WaitingMergesReader;

  beforeEach(async () => {
    clock = Date.parse("2026-11-22T10:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    runs = new InMemoryRunStore(now);
    details = vi.fn<CodeHost["getPullRequestDetails"]>(async () => ({
      body: BODY,
      mergedBy: null,
      mergedAt: null,
    }));
    reader = new WaitingMergesReader(
      tracker,
      runs,
      { getPullRequestDetails: details },
      undefined,
      now,
    );
    await tracker.createProject({ name: "AI", key: "AI", repos: [] });
  });

  /** A ticket in review whose build's PR got this verdict from the gate. */
  async function inReview(
    title: string,
    reasons: MergeWaitReason[],
    patch: RunPatch = {},
    projectId = "ai",
  ): Promise<Ticket> {
    const t = await tracker.createTicket(projectId, { title, type: "chore" }, "andy");
    await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const run = await runs.create({
      projectId,
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    await runs.update(
      run.id,
      {
        status: "succeeded",
        links: { pullRequest: `${REPO_URL}/pull/${t.key.split("-")[1]}` },
        mergeMode: "low-risk",
        mergeVerdict: "wait",
        verdictReasons: reasons,
        ...patch,
      },
      ["queued"],
    );
    return (await tracker.getTicket(projectId, t.id))!;
  }

  it("GivenACleanPrLeftByTheMode_WhenRead_ThenItIsListedWithWhyAndItsReleaseNote", async () => {
    const t = await inReview("Lanes", ["high_risk_path"]);

    const { merges, truncated } = await reader.read();

    expect(truncated).toBe(false);
    expect(merges).toEqual([
      {
        projectId: "ai",
        ticketKey: t.key,
        ticketTitle: "Lanes",
        prNumber: 1,
        prUrl: `${REPO_URL}/pull/1`,
        mergeMode: "low-risk",
        state: "ready",
        reasons: ["high_risk_path"],
        note: {
          whatChanged: "The board shows lanes.",
          howItWorks: "It reads tickets once.",
          needsYou: "Turn it on.",
        },
        queue: null,
        evidence: null,
        protectedFiles: [],
        protectedAsk: { groups: [], more: 0 },
      },
    ]);
    expect(details).toHaveBeenCalledWith("albernhagen/andy-intelligence", 1);
  });

  // AI-733: the card lists the files the gate recorded on the build's agent task.
  it("GivenARunWithProtectedFiles_WhenRead_ThenTheMergeCarriesThem", async () => {
    const files = ["infra/a.tf", ".github/x.yml", "infra/deploy.sh"];
    await inReview("Infra", ["kept_path"], { protectedFiles: files });

    const { merges } = await reader.read();

    expect(merges.map((m) => m.protectedFiles)).toEqual([files]);
    // ADR-0659: grouped by kind, each with what to check.
    expect(merges[0]!.protectedAsk!.groups.map((g) => [g.kind, g.files])).toEqual([
      ["workflow", [".github/x.yml"]],
      // AI-1452: scripts apart from Terraform.
      ["infra_script", ["infra/deploy.sh"]],
      ["infra", ["infra/a.tf"]],
    ]);
  });

  it("GivenAPrInItsRepoMergeQueue_WhenRead_ThenItShowsItsPlaceAndWhatTheQueueWaitsFor", async () => {
    await inReview("Queued", ["kept_path"]);
    await inReview("Not queued", ["kept_path"]);
    const entry = (number: number, lastNote: string | null) => ({
      projectId: "ai",
      number,
      kind: "merge_pr" as const,
      enqueuedAt: "2026-11-22T10:00:00.000Z",
      enqueuedBy: "user:andy",
      headSha: "a".repeat(40),
      syncs: 0,
      syncRequestedSha: null,
      judgedSince: null,
      approval: "owner" as const,
      approvedDiff: "d",
      lastNote,
    });
    const state = vi.fn(async (repo: string) => ({
      ...emptyMergeQueue(repo),
      entries: [entry(9, null), entry(1, "sync requested")],
    }));
    const queued = new WaitingMergesReader(tracker, runs, null, undefined, () => new Date(clock), {
      state,
    });

    const { merges } = await queued.read();

    expect(merges.map((m) => [m.prNumber, m.queue])).toEqual([
      [1, { position: 2, note: "sync requested" }],
      [2, null],
    ]);
    // One read per repo, however many of its PRs are listed.
    expect(state).toHaveBeenCalledTimes(1);
  });

  it("GivenTheQueueReadFails_WhenRead_ThenThePrIsStillListedWithNoQueue", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await inReview("Queued", ["kept_path"]);
    const failing = new WaitingMergesReader(tracker, runs, null, undefined, () => new Date(clock), {
      state: async () => Promise.reject(new Error("store down")),
    });

    expect((await failing.read()).merges.map((m) => m.queue)).toEqual([null]);
  });

  it("GivenPrsThatAreNotJustAndys_WhenRead_ThenOnlyTheOnesWaitingOnHisMergeAreListed", async () => {
    await inReview("Andy's", ["kept_path", "mode_manual"]);
    await inReview("Failing", ["kept_path", "gate_not_clean"]);
    await inReview("Behind", ["behind_default_branch"]);
    await inReview("Merging", [], { mergeVerdict: "merge" });
    await inReview("Merged", ["kept_path"], { outcome: "merged_clean" });

    const { merges } = await reader.read();

    expect(merges.map((m) => m.ticketTitle)).toEqual(["Andy's"]);
  });

  // AI-872: a PR the gate holds only for a protected path is listed under To merge, files named.
  it("GivenAGreenPrTheGateHoldsForAProtectedPath_WhenRead_ThenItIsListedWithItsFiles", async () => {
    await inReview("Hooks", ["gate_not_clean", "kept_path"], {
      gateReasons: ["protected_path"],
      protectedFiles: [".github/workflows/ci.yml"],
    });

    const { merges } = await reader.read();

    expect(merges.map((m) => [m.ticketTitle, m.reasons, m.protectedFiles])).toEqual([
      ["Hooks", ["gate_not_clean", "kept_path"], [".github/workflows/ci.yml"]],
    ]);
  });

  it("GivenAProtectedPathPrStillBeingFixed_WhenRead_ThenItIsNotListed", async () => {
    await inReview("Red", ["gate_not_clean", "kept_path"], {
      gateReasons: ["protected_path", "checks_failed"],
    });
    await inReview("Conflicts", ["gate_not_clean", "conflicts_with_default_branch"], {
      gateReasons: ["protected_path"],
    });

    expect((await reader.read()).merges).toEqual([]);
  });

  // AI-1578: a PR that waited for Andy and now conflicts stays listed, as being updated.
  describe("being updated from main", () => {
    const since = "2026-11-22T09:00:00.000Z";
    const head = "a".repeat(40);
    const stoppedSync = { ...PR_SYNC_EMPTY, stoppedHeadSha: head, stoppedReason: "Both change x." };
    const states = async (from = reader) =>
      (await from.read()).merges.map((m) => [m.ticketTitle, m.state, m.updateStopped]);
    /** A reader whose evidence says this about the PR's head. */
    const seeing = (evidence: Partial<MergeEvidence>) =>
      new WaitingMergesReader(tracker, runs, null, undefined, () => new Date(clock), null, {
        read: async () => evidence as MergeEvidence,
      });

    beforeEach(async () => {
      await tracker.updateProject("ai", { buildEnabled: true });
    });

    it.each([
      [{ paused: true }, "auto-build is paused"],
      [{ buildEnabled: false }, "builds are off, so no update-from-main tasks"],
    ])("GivenAProjectWith%o_WhenRead_ThenTheRowSaysWhyNoUpdateStarts", async (patch, words) => {
      const t = await inReview("Held", ["kept_path"], { updatingSince: since });
      await tracker.updateProject("ai", patch);
      const why = `The update from main waits: ${words}`;
      expect(await states()).toEqual([["Held", "updating", why]]);
      expect(await states(seeing({ headSha: head, conflicts: true }))).toEqual([
        ["Held", "updating", why],
      ]);
      // No conflict on the head: it only waits for its checks.
      expect(await states(seeing({ headSha: head, conflicts: false }))).toEqual([
        ["Held", "updating", undefined],
      ]);
      // A task already at work finishes all the same.
      await runs.create({
        projectId: "ai",
        ticketId: t.id,
        step: "sync",
        route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
        tier: null,
        deadline: null,
        prompt: null,
        maxTurns: null,
      });
      expect(await states()).toEqual([["Held", "updating", undefined]]);
    });

    it("GivenAConflictTheGateJudged_WhenRead_ThenItIsUpdatingWithOnlyAndysReasons", async () => {
      await inReview(
        "Conflicts",
        ["gate_not_clean", "kept_path", "conflicts_with_default_branch"],
        {
          gateReasons: ["sync_pending"],
          updatingSince: since,
        },
      );
      const { merges } = await reader.read();
      expect(merges).toMatchObject([{ state: "updating", reasons: ["kept_path"] }]);
      expect(merges[0]!.updateStopped).toBeUndefined();
    });

    it("GivenChecksRunningOrFailedOnTheNewHead_WhenRead_ThenItIsStillUpdating", async () => {
      const gate = ["gate_not_clean", "kept_path"] as MergeWaitReason[];
      await inReview("Running", gate, { gateReasons: ["checks_pending"], updatingSince: since });
      await inReview("Failed", gate, { gateReasons: ["checks_failed"], updatingSince: since });
      // Held only by the gate: a protected path no kept path covers.
      await inReview("Gate", ["gate_not_clean"], {
        gateReasons: ["protected_path", "checks_pending"],
        updatingSince: since,
      });
      expect(await states()).toEqual([
        ["Running", "updating", undefined],
        ["Failed", "updating", undefined],
        ["Gate", "updating", undefined],
      ]);
    });

    it("GivenAPrThatNoLongerNeedsAndy_WhenRead_ThenItIsNotListed", async () => {
      await inReview("Mode changed", ["gate_not_clean"], {
        gateReasons: ["checks_pending"],
        updatingSince: since,
      });
      expect(await states()).toEqual([]);
    });

    it("GivenAConflictOnlyTheHostKnowsYet_WhenRead_ThenItIsUpdatingNotReady", async () => {
      await inReview("Just conflicted", ["kept_path"]);
      expect(await states(seeing({ headSha: head, conflicts: true }))).toEqual([
        ["Just conflicted", "updating", undefined],
      ]);
      expect(await states(seeing({ headSha: head, conflicts: false }))).toEqual([
        ["Just conflicted", "ready", undefined],
      ]);
    });

    it("GivenAnUpdateThatStopped_WhenRead_ThenItsReasonShowsUntilTheHeadMoves", async () => {
      await inReview("Stopped", ["kept_path", "conflicts_with_default_branch"], {
        updatingSince: since,
        prSync: stoppedSync,
      });
      const why = "The update from main stopped: Both change x.";
      expect(await states(seeing({ headSha: head }))).toEqual([["Stopped", "updating", why]]);
      expect(await states(seeing({ headSha: "b".repeat(40) }))).toEqual([
        ["Stopped", "updating", undefined],
      ]);
    });

    it("GivenAStoppedUpdateWithATaskAtWorkOnTheTicket_WhenRead_ThenItIsBeingUpdated", async () => {
      const t = await inReview("Retrying", ["kept_path"], {
        updatingSince: since,
        prSync: stoppedSync,
      });
      await runs.create({
        projectId: "ai",
        ticketId: t.id,
        step: "sync",
        route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
        tier: null,
        deadline: null,
        prompt: null,
        maxTurns: null,
      });
      expect(await states()).toEqual([["Retrying", "updating", undefined]]);
    });

    it("GivenTheDailyCapOrAnotherFlag_WhenRead_ThenThatReasonShows", async () => {
      await inReview("Capped", ["kept_path"], {
        updatingSince: since,
        prSync: { ...PR_SYNC_EMPTY, waiting: "daily_cap", pendingSince: since },
      });
      const flagged = await inReview("Flagged", ["kept_path"], { updatingSince: since });
      const note = "Needs you: PR #2 used both fix tasks.";
      const flag = (cause: "fix_cap" | "merge_hold") =>
        tracker.updateTicket(
          "ai",
          flagged.id,
          {
            fields: {
              needsAttention: true,
              needsYouReason: { kind: "system", cause, note, at: since },
            },
          },
          "system",
        );
      await flag("fix_cap");
      expect(await states()).toEqual([
        ["Capped", "updating", "The update from main waits: 10 updates from main in 24 hours"],
        ["Flagged", "updating", note],
      ]);
      // A leftover "waits for your merge" flag is not a reason.
      await flag("merge_hold");
      expect((await states())[1]).toEqual(["Flagged", "updating", undefined]);
    });

    it("GivenTheGatesVerdicts_WhenPatched_ThenUpdatingStartsOnAConflictAndEndsWhenReady", () => {
      const now = new Date(clock);
      const ready = {
        outcome: null,
        mergeVerdict: "wait" as const,
        verdictReasons: ["kept_path"] as MergeWaitReason[],
        gateReasons: [],
      };
      const wait = (...reasons: MergeWaitReason[]) => ({ verdict: "wait" as const, reasons });
      const conflict = wait("kept_path", "conflicts_with_default_branch");
      const pending = wait("kept_path", "gate_not_clean");
      const updating = { ...ready, verdictReasons: conflict.reasons, updatingSince: since };

      expect(updatingPatch(ready, [], conflict, now)).toEqual({ updatingSince: now.toISOString() });
      expect(updatingPatch(ready, ["checks_pending"], pending, now)).toEqual({});
      // Never ready for Andy before: a conflict doesn't put it on his list.
      const fresh = { ...ready, verdictReasons: pending.reasons };
      expect(updatingPatch(fresh, [], conflict, now)).toEqual({});
      // The new head, its checks still running, then clean.
      expect(updatingPatch(updating, ["checks_pending"], pending, now)).toEqual({});
      expect(updatingPatch(updating, [], wait("kept_path"), now)).toEqual({ updatingSince: null });
    });
  });

  it("GivenAListedPr_WhenAndyMergesIt_ThenItLeavesTheList", async () => {
    const t = await inReview("Lanes", ["accepted_label"]);
    expect((await reader.read()).merges).toHaveLength(1);

    // The merge webhook moves the ticket to Done and sets the agent task's outcome.
    await tracker.updateTicket(
      "ai",
      t.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );

    expect((await reader.read()).merges).toEqual([]);
  });

  it("GivenTwoWaitingPrs_WhenRead_ThenTheyComeInTheBoardsOrder", async () => {
    const first = await inReview("First", ["mode_not_set"]);
    const second = await inReview("Second", ["mode_not_set"]);
    await tracker.updateTicket(
      "ai",
      second.id,
      { fields: { rank: `${first.rank.slice(0, -1)}0` } },
      "andy",
    );

    const { merges } = await reader.read();

    expect(merges.map((m) => m.ticketTitle)).toEqual(["Second", "First"]);
  });

  it("GivenTheSameListReadTwice_WhenWithinFiveMinutes_ThenTheDescriptionIsReadOnce", async () => {
    await inReview("Lanes", ["kept_path"]);
    await reader.read();
    await reader.read();
    expect(details).toHaveBeenCalledTimes(1);

    clock += 5 * 60_000;
    await reader.read();
    expect(details).toHaveBeenCalledTimes(2);
  });

  it("GivenAnEvidenceReader_WhenReadTwiceWithinAMinute_ThenTheHostIsReadOnceAndRiskStaysFresh", async () => {
    const evidence: MergeEvidence = {
      headSha: "abc1234",
      checks: [],
      reviews: [],
      diff: null,
      risk: null,
      coverage: null,
      missing: ["diff"],
    };
    const read = vi.fn(async () => evidence);
    const withEvidence = new WaitingMergesReader(
      tracker,
      runs,
      null,
      undefined,
      () => new Date(clock),
      null,
      { read },
    );
    const t = await inReview("Lanes", ["kept_path"]);
    expect((await withEvidence.read()).merges[0]!.evidence).toEqual(evidence);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ key: t.key }),
      {
        repo: "albernhagen/andy-intelligence",
        number: Number(t.key.split("-")[1]),
        url: `${REPO_URL}/pull/${t.key.split("-")[1]}`,
      },
      null,
      null,
    );

    await tracker.updateTicket(
      "ai",
      t.id,
      { fields: { risk: "high", riskReason: "Kept path." } },
      "andy",
    );
    const again = (await withEvidence.read()).merges[0]!.evidence;
    expect(read).toHaveBeenCalledTimes(1);
    expect(again?.risk).toEqual({ level: "high", reason: "Kept path." });

    clock += 60_000;
    await withEvidence.read();
    expect(read).toHaveBeenCalledTimes(2);
  });

  // AI-1439: the card judges the adversarial review by the move recorded on the build run.
  it("GivenARunWithMovedFindings_WhenRead_ThenTheEvidenceReaderGetsTheMoveFromThatRun", async () => {
    const deferral = {
      headSha: "a".repeat(40),
      at: "2026-11-22T09:00:00.000Z",
      token: "t",
      tickets: ["AI-9"],
    };
    const scanRefusal = { headSha: "a".repeat(40), tool: "CodeQL", reading: "" };
    const read = vi.fn<MergeEvidenceReader["read"]>(async () => ({
      headSha: "a".repeat(40),
      checks: [],
      reviews: [],
      diff: null,
      risk: null,
      coverage: null,
      missing: [],
    }));
    const withEvidence = new WaitingMergesReader(
      tracker,
      runs,
      null,
      undefined,
      () => new Date(clock),
      null,
      { read },
    );
    await inReview("Lanes", ["kept_path"], {
      prFix: { ...PR_FIX_EMPTY, deferral, scanRefusal },
    });
    const listed = vi.spyOn(runs, "listForTicket");
    const got = vi.spyOn(runs, "get");

    await withEvidence.read();

    expect(read.mock.calls[0]![2]).toEqual(deferral);
    expect(read.mock.calls[0]![3]).toEqual(scanRefusal);
    expect(listed).toHaveBeenCalledTimes(1);
    expect(got).not.toHaveBeenCalled();
  });

  it("GivenTwoReadsAtOnce_WhenEvidenceIsRead_ThenTheyShareOneHostRead", async () => {
    const read = vi.fn(async () => ({
      headSha: "abc1234",
      checks: [],
      reviews: [],
      diff: null,
      risk: null,
      coverage: null,
      missing: [],
    }));
    const shared = new WaitingMergesReader(
      tracker,
      runs,
      null,
      undefined,
      () => new Date(clock),
      null,
      { read },
    );
    await inReview("Lanes", ["kept_path"]);
    await Promise.all([shared.read(), shared.read()]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("GivenNoEvidenceReader_WhenRead_ThenEvidenceIsNull", async () => {
    await inReview("Lanes", ["kept_path"]);
    expect((await reader.read()).merges[0]!.evidence).toBeNull();
  });

  it("GivenTheDescriptionReadFails_WhenRead_ThenThePrIsListedWithoutANote", async () => {
    details.mockRejectedValueOnce(new Error("rate limited"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await inReview("Lanes", ["kept_path"]);

    const { merges } = await reader.read();

    expect(merges[0]?.note).toBeNull();
  });

  it("GivenTwoProjects_WhenOneIsAskedFor_ThenOnlyItsPrsAreListed", async () => {
    await tracker.createProject({ name: "Ops", key: "OPS", repos: [] });
    await inReview("AI one", ["kept_path"]);
    await inReview("Ops one", ["kept_path"], {}, "ops");

    expect((await reader.read("ops")).merges.map((m) => m.ticketTitle)).toEqual(["Ops one"]);
    expect((await reader.read()).merges).toHaveLength(2);
  });

  it("GivenMoreTicketsInReviewThanTheCap_WhenRead_ThenItSaysSomeMayBeMissing", async () => {
    for (let i = 0; i <= WAITING_MERGES_MAX; i++) await inReview(`T${i}`, ["kept_path"]);

    const result = await reader.read();

    expect(result.merges).toHaveLength(WAITING_MERGES_MAX);
    expect(result.truncated).toBe(true);
  });

  it("GivenRunsNewestFirst_WhenPicked_ThenOnlyTheLatestBuildPrCounts", () => {
    const run = (over: object) =>
      ({
        step: "build",
        links: { pullRequest: `${REPO_URL}/pull/1` },
        outcome: null,
        mergeVerdict: "wait",
        verdictReasons: ["kept_path"],
        ...over,
      }) as never;
    expect(waitingRun([run({})])).not.toBeNull();
    expect(waitingRun([run({ step: "refine" }), run({})])).not.toBeNull();
    expect(waitingRun([run({ outcome: "reworked" }), run({})])).toBeNull();
    expect(waitingRun([run({ verdictReasons: [] })])).toBeNull();
    expect(waitingRun([])).toBeNull();
  });

  it("GivenPrUrls_WhenParsed_ThenTheRepoAndNumberComeOut", () => {
    expect(pullRequestRef(`${REPO_URL}/pull/42`)).toEqual({
      repo: "albernhagen/andy-intelligence",
      number: 42,
    });
    expect(pullRequestRef("https://example.com/x")).toBeNull();
  });
});
