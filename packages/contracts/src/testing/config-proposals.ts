import { describe, expect, it } from "vitest";
import { ConfigChange } from "../entities";
import { ReviewFinding, type ReviewVerdict } from "../entities/config-proposals";
import {
  CONFIG_CHANGE_REASON_APPEND_MAX,
  type ConfigChangeStore,
  type ReviewFindingLog,
  type ReviewFindingSource,
} from "../ports/config-proposals";

export interface ConfigChangeStoreContractOptions {
  /** Per-test timeout for the concurrent case: emulator transactions retry under contention. */
  raceTimeoutMs?: number;
}

/** A pending proposal for tests; override any field. */
export function pendingConfigChange(overrides: Partial<ConfigChange> = {}): ConfigChange {
  return ConfigChange.parse({
    id: crypto.randomUUID(),
    entity: "agent_config",
    entityId: "AGENTS.md",
    diff: { file: "AGENTS.md" },
    actor: "agent",
    reason: "repeated review findings",
    status: "pending",
    createdAt: "2026-11-12T10:00:00.000Z",
    appliedAt: null,
    projectId: "ai",
    dedupeKey: `key-${crypto.randomUUID()}`,
    ...overrides,
  });
}

/**
 * `make` must return a store with nothing in it.
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
 */
export function configChangeStoreContract(
  name: string,
  make: () => Promise<ConfigChangeStore>,
  options: ConfigChangeStoreContractOptions = {},
): void {
  const itRaces = (title: string, fn: () => Promise<void>) => it(title, fn, options.raceTimeoutMs);
  const at = "2026-11-12T11:00:00.000Z";

  describe(`ConfigChangeStore contract: ${name}`, () => {
    it("GivenAPendingChange_WhenCreatedAndRead_ThenItComesBackEqual", async () => {
      const store = await make();
      const change = pendingConfigChange();

      expect(await store.createPending(change, 10)).toEqual({ outcome: "created", change });
      expect(await store.get(change.id)).toEqual(change);
      expect(await store.get(crypto.randomUUID())).toBeNull();
    });

    it("GivenAPendingChangeWithAKey_WhenAnotherWithTheSameKeyIsCreated_ThenTheFirstComesBack", async () => {
      const store = await make();
      const first = pendingConfigChange({ dedupeKey: "same" });
      await store.createPending(first, 10);

      const again = await store.createPending(pendingConfigChange({ dedupeKey: "same" }), 10);

      expect(again).toEqual({ outcome: "duplicate", change: first });
      expect(await store.listPending()).toHaveLength(1);
    });

    it("GivenARejectedChange_WhenOneWithTheSameKeyIsCreated_ThenItIsStored", async () => {
      const store = await make();
      const first = pendingConfigChange({ dedupeKey: "same" });
      await store.createPending(first, 10);
      await store.decide(first.id, "rejected", "andy", at);

      const again = await store.createPending(pendingConfigChange({ dedupeKey: "same" }), 10);

      expect(again.outcome).toBe("created");
    });

    it("GivenTheProjectAtItsPendingCap_WhenAnotherIsCreated_ThenCappedAndNothingWritten", async () => {
      const store = await make();
      await store.createPending(pendingConfigChange(), 2);
      await store.createPending(pendingConfigChange(), 2);
      await store.createPending(pendingConfigChange({ projectId: "other" }), 2);

      expect(await store.createPending(pendingConfigChange(), 2)).toEqual({
        outcome: "capped",
        change: null,
      });
      expect(await store.listPending("ai")).toHaveLength(2);
    });

    it("GivenANonPendingChange_WhenCreated_ThenConflict", async () => {
      const store = await make();
      await expect(
        store.createPending(pendingConfigChange({ status: "applied" }), 10),
      ).rejects.toMatchObject({ name: "WorkTrackerError", code: "conflict" });
    });

    itRaces("GivenConcurrentCreatesWithOneKey_WhenRacing_ThenOnlyOneIsStored", async () => {
      const store = await make();
      const results = await Promise.all(
        [1, 2, 3].map(() => store.createPending(pendingConfigChange({ dedupeKey: "race" }), 10)),
      );
      expect(results.filter((r) => r.outcome === "created")).toHaveLength(1);
      expect(await store.listPending()).toHaveLength(1);
    });

    itRaces(
      "GivenConcurrentCreatesOfDifferentKeys_WhenRacingForTheLastSlot_ThenOnlyOneWins",
      async () => {
        const store = await make();
        await store.createPending(pendingConfigChange(), 2);
        const results = await Promise.all(
          [1, 2, 3].map(() => store.createPending(pendingConfigChange(), 2)),
        );
        expect(results.filter((r) => r.outcome === "created")).toHaveLength(1);
        expect(await store.listPending("ai")).toHaveLength(2);
      },
    );

    it("GivenChanges_WhenPendingAreListed_ThenAllPendingOfTheProjectNewestFirst", async () => {
      const store = await make();
      const older = pendingConfigChange({ createdAt: "2026-11-12T09:00:00.000Z" });
      const newer = pendingConfigChange({ createdAt: "2026-11-12T10:00:00.000Z" });
      const other = pendingConfigChange({ projectId: "other" });
      const rejected = pendingConfigChange();
      for (const c of [older, newer, other, rejected]) await store.createPending(c, 10);
      await store.decide(rejected.id, "rejected", "andy", at);

      expect((await store.listPending("ai")).map((c) => c.id)).toEqual([newer.id, older.id]);
      expect(await store.listPending()).toHaveLength(3);
    });

    it("GivenAPendingChange_WhenAReasonIsAppended_ThenOnlyItsReasonGrows", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);
      const next = await store.appendReason(change.id, "More context.");
      expect(next).toEqual({ ...change, reason: `${change.reason}\n\nMore context.` });
      expect(await store.get(change.id)).toEqual(next);
    });

    it("GivenAHugeAppend_WhenAppended_ThenTheReasonIsCapped", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);
      const next = await store.appendReason(change.id, "x".repeat(10_000));
      expect(next.reason).toHaveLength(CONFIG_CHANGE_REASON_APPEND_MAX);
    });

    it("GivenADecidedOrUnknownChange_WhenAReasonIsAppended_ThenConflictOrNotFound", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);
      await store.decide(change.id, "rejected", "andy", at);
      await expect(store.appendReason(change.id, "late")).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(store.appendReason(crypto.randomUUID(), "x")).rejects.toMatchObject({
        code: "not_found",
      });
      expect((await store.get(change.id))?.reason).toBe(change.reason);
    });

    for (const decision of ["accepted", "rejected"] as const) {
      it(`GivenAPendingChange_WhenDecided${decision}_ThenItRecordsWhoAndWhenAndIsNotApplied`, async () => {
        const store = await make();
        const change = pendingConfigChange();
        await store.createPending(change, 10);

        const decided = await store.decide(change.id, decision, "andy", at);

        expect(decided).toMatchObject({
          status: decision,
          decidedBy: "andy",
          decidedAt: at,
          appliedAt: null,
        });
        expect(await store.get(change.id)).toEqual(decided);
        expect(await store.listPending()).toEqual([]);
      });
    }

    it("GivenAPendingChange_WhenAcceptedWithItsPr_ThenThePrIsRecorded", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);
      const pullRequest = { number: 7, url: "https://github.com/o/r/pull/7" };

      const decided = await store.decide(change.id, "accepted", "andy", at, pullRequest);

      expect(decided.pullRequest).toEqual(pullRequest);
      expect((await store.get(change.id))?.pullRequest).toEqual(pullRequest);
    });

    it("GivenAKeyDecidedTwice_WhenTheLatestDecisionIsRead_ThenTheNewestDecisionComesBack", async () => {
      const store = await make();
      const first = pendingConfigChange({ dedupeKey: "k" });
      await store.createPending(first, 10);
      await store.decide(first.id, "rejected", "andy", "2026-11-12T11:00:00.000Z");
      const second = pendingConfigChange({ dedupeKey: "k" });
      await store.createPending(second, 10);
      await store.decide(second.id, "accepted", "andy", "2026-11-12T12:00:00.000Z");
      await store.createPending(pendingConfigChange({ dedupeKey: "k" }), 10);

      expect(await store.latestDecision("k")).toMatchObject({ id: second.id, status: "accepted" });
      expect(await store.latestDecision("other")).toBeNull();
    });

    it("GivenNoCursorYet_WhenSetAndReadForTwoProjects_ThenEachReadsItsOwnAndTheLatestWins", async () => {
      const store = await make();
      expect(await store.getLookupCursor("ai")).toBeNull();
      await store.setLookupCursor({ projectId: "ai", lastKind: "a-kind", updatedAt: at });
      await store.setLookupCursor({ projectId: "ops", lastKind: "z-kind", updatedAt: at });
      await store.setLookupCursor({
        projectId: "ai",
        lastKind: "b-kind",
        updatedAt: "2026-11-12T12:00:00.000Z",
      });

      expect(await store.getLookupCursor("ai")).toEqual({
        projectId: "ai",
        lastKind: "b-kind",
        updatedAt: "2026-11-12T12:00:00.000Z",
      });
      expect(await store.getLookupCursor("ops")).toMatchObject({ lastKind: "z-kind" });
    });

    it("GivenAChangeDecidedByAutopilot_WhenReopened_ThenPendingAgainWithNoDecisionOrPr", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);
      const pullRequest = { number: 7, url: "https://github.com/o/r/pull/7" };
      await store.decide(change.id, "accepted", "autopilot", at, pullRequest);

      const back = await store.reopen(change.id, "autopilot");

      expect(back).toMatchObject({
        status: "pending",
        decidedBy: null,
        decidedAt: null,
        pullRequest: null,
      });
      expect(await store.get(change.id)).toEqual(back);
    });

    it("GivenAPendingOrSomeoneElsesDecision_WhenReopened_ThenConflictOrNotFound", async () => {
      const store = await make();
      const pending = pendingConfigChange();
      await store.createPending(pending, 10);
      const andys = pendingConfigChange();
      await store.createPending(andys, 10);
      await store.decide(andys.id, "rejected", "andy", at);

      await expect(store.reopen(pending.id, "autopilot")).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(store.reopen(andys.id, "autopilot")).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(store.reopen(crypto.randomUUID(), "autopilot")).rejects.toMatchObject({
        code: "not_found",
      });
    });

    it("GivenADecidedOrUnknownChange_WhenDecided_ThenConflictOrNotFound", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);
      await store.decide(change.id, "rejected", "andy", at);

      await expect(store.decide(change.id, "accepted", "andy", at)).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(store.decide(crypto.randomUUID(), "rejected", "andy", at)).rejects.toMatchObject(
        { code: "not_found" },
      );
    });

    it("GivenAPendingChange_WhenItsScopeIsSet_ThenOnlyScopeAndReasonChange", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);

      const set = await store.setScope(change.id, "platform", "why");

      expect(set).toEqual({ ...change, scope: "platform", scopeReason: "why" });
      expect(await store.get(change.id)).toEqual(set);
    });

    it("GivenAPendingChange_WhenItsPrOpeningIsSet_ThenOnlyWhileTheClaimIsTheOneExpected", async () => {
      const store = await make();
      const change = pendingConfigChange();
      await store.createPending(change, 10);
      const claim = { ids: [change.id], by: "andy", at, error: null };

      const claimed = await store.setPrOpening(change.id, claim, null);

      expect(claimed).toEqual({ ...change, prOpening: claim });
      expect(await store.get(change.id)).toEqual(claimed);
      // A second accept read no claim, but one is there now: refused.
      await expect(store.setPrOpening(change.id, claim, null)).rejects.toMatchObject({
        code: "conflict",
      });
      const failed = await store.setPrOpening(change.id, { ...claim, error: "no" }, at);
      expect(failed.prOpening?.error).toBe("no");
      await store.decide(change.id, "rejected", "andy", at);
      await expect(store.setPrOpening(change.id, null, at)).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(store.setPrOpening(crypto.randomUUID(), null, null)).rejects.toMatchObject({
        code: "not_found",
      });
    });

    it("GivenAPendingChange_WhenRoutedThenUnrouted_ThenItIsListedOnlyWhileRouted", async () => {
      const store = await make();
      const change = pendingConfigChange({ projectId: "medi" });
      await store.createPending(change, 10);
      const ticket = { id: "t-1", key: "AI-9" };

      const claimed = await store.route(change.id, "system", at);

      expect(claimed).toMatchObject({
        status: "routed",
        scope: "platform",
        decidedBy: "system",
        decidedAt: at,
        platformTicket: null,
      });
      const routed = await store.attachTicket(change.id, ticket);
      expect(routed.platformTicket).toEqual(ticket);
      await expect(store.attachTicket(change.id, ticket)).rejects.toMatchObject({
        code: "conflict",
      });
      expect((await store.listRouted("medi", 10)).map((c) => c.id)).toEqual([change.id]);
      expect(await store.listRouted("ai", 10)).toEqual([]);
      expect(await store.listPending("medi")).toEqual([]);
      await expect(store.route(change.id, "system", at)).rejects.toMatchObject({
        code: "conflict",
      });

      const back = await store.unroute(change.id, "kept");

      expect(back).toMatchObject({
        status: "pending",
        scope: "project",
        scopeReason: "kept",
        decidedAt: null,
        platformTicket: ticket,
      });
      expect(await store.listRouted(undefined, 10)).toEqual([]);
      await expect(store.unroute(change.id, "kept")).rejects.toMatchObject({ code: "conflict" });
      await store.route(change.id, "system", at);
      expect(await store.unroute(change.id, "failed", "platform")).toMatchObject({
        status: "pending",
        scope: "platform",
      });
    });

    // AI-1118: repeated problems wait for the project's next Improve run.
    const waitingProblem = (overrides: Partial<ConfigChange> = {}) =>
      pendingConfigChange({
        status: "for_improve",
        decidedBy: "system",
        decidedAt: at,
        ...overrides,
      });

    it("GivenAProblemForImprove_WhenRecordedAgain_ThenTheOneWaitingIsUpdated", async () => {
      const store = await make();
      const first = waitingProblem({ dedupeKey: "same" });
      expect(await store.recordForImprove(first, 10)).toEqual({
        outcome: "created",
        change: first,
      });

      const later = "2026-11-20T09:00:00.000Z";
      const again = await store.recordForImprove(
        waitingProblem({ dedupeKey: "same", reason: "newer", decidedAt: later }),
        10,
      );

      expect(again).toEqual({
        outcome: "duplicate",
        change: { ...first, reason: "newer", decidedAt: later },
      });
      expect(await store.listForImprove("ai")).toEqual([again.change]);
      expect(await store.listPending("ai")).toEqual([]);
      expect((await store.latestDecision("same"))?.decidedAt).toBe(later);
    });

    it("GivenAnOlderPendingProposal_WhenTheSameProblemIsRecorded_ThenThePendingOneComesBack", async () => {
      const store = await make();
      const older = pendingConfigChange({ projectId: "ai", dedupeKey: "same" });
      await store.createPending(older, 10);

      const again = await store.recordForImprove(waitingProblem({ dedupeKey: "same" }), 10);

      expect(again).toEqual({ outcome: "duplicate", change: older });
      expect(await store.listForImprove("ai")).toEqual([]);
      expect(await store.listPending("ai")).toEqual([older]);
    });

    it("GivenTheProjectAtItsWaitingCap_WhenAnotherIsRecorded_ThenCapped", async () => {
      const store = await make();
      await store.recordForImprove(waitingProblem(), 1);
      await store.recordForImprove(waitingProblem({ projectId: "other" }), 1);

      expect(await store.recordForImprove(waitingProblem(), 1)).toEqual({
        outcome: "capped",
        change: null,
      });
      await expect(store.recordForImprove(pendingConfigChange(), 1)).rejects.toMatchObject({
        name: "WorkTrackerError",
        code: "conflict",
      });
    });

    it("GivenWaitingProblems_WhenTaken_ThenEachIsGivenOnceToOneRun", async () => {
      const store = await make();
      const a = waitingProblem({ createdAt: "2026-11-12T10:00:00.000Z" });
      const b = waitingProblem({ createdAt: "2026-11-13T10:00:00.000Z" });
      const other = waitingProblem({ projectId: "other" });
      for (const c of [a, b, other]) await store.recordForImprove(c, 10);

      const taken = await store.takeForImprove("ai", "agent:run-1", "2026-11-21T00:00:00.000Z");

      expect(taken.map((c) => c.id)).toEqual([b.id, a.id]);
      expect(taken[0]).toMatchObject({
        status: "given_to_improve",
        decidedBy: "agent:run-1",
        decidedAt: "2026-11-21T00:00:00.000Z",
      });
      expect(await store.takeForImprove("ai", "agent:run-2", at)).toEqual([]);
      expect(await store.listForImprove("ai")).toEqual([]);
      expect(await store.listForImprove("other")).toHaveLength(1);
      // Taken, a problem can wait again as a new record.
      const back = waitingProblem({ dedupeKey: a.dedupeKey });
      expect((await store.recordForImprove(back, 10)).outcome).toBe("created");
    });

    itRaces("GivenConcurrentTakes_WhenRacing_ThenOneRunGetsTheProblem", async () => {
      const store = await make();
      await store.recordForImprove(waitingProblem(), 10);

      const results = await Promise.all(
        ["agent:a", "agent:b"].map((by) => store.takeForImprove("ai", by, at)),
      );

      expect(results.map((r) => r.length).sort()).toEqual([0, 1]);
    });

    // AI-1575: edits to agent rules files left out of pull requests wait for the weekly catch-up.
    const agentFileNote = (overrides: Partial<ConfigChange> = {}) =>
      pendingConfigChange({ status: "agent_file_note", ...overrides });

    it("GivenAgentFileNotes_WhenListed_ThenOnlyTheProjectsOldestFirstAndNoOtherListHasThem", async () => {
      const store = await make();
      const later = agentFileNote({ createdAt: "2026-11-13T10:00:00.000Z" });
      const first = agentFileNote({ createdAt: "2026-11-12T10:00:00.000Z" });
      for (const c of [later, first, agentFileNote({ projectId: "other" })]) await store.append(c);
      await store.recordForImprove(waitingProblem(), 10);

      expect((await store.listAgentFileNotes("ai")).map((c) => c.id)).toEqual([first.id, later.id]);
      expect(await store.listForImprove("ai")).toHaveLength(1);
      expect(await store.listPending("ai")).toEqual([]);
      expect(await store.takeForImprove("ai", "agent:run-1", at)).toHaveLength(1);
      expect(await store.listAgentFileNotes("ai")).toHaveLength(2);
    });

    it("GivenAgentFileNotes_WhenSomeAreSettled_ThenOnlyTheProjectsNamedOnesStopWaiting", async () => {
      const store = await make();
      const done = agentFileNote();
      const left = agentFileNote();
      const other = agentFileNote({ projectId: "other" });
      for (const c of [done, left, other]) await store.append(c);

      const ids = [done.id, other.id, "unknown"];
      const settled = await store.settleAgentFileNotes("ai", ids, "agent:run-1", at);

      expect(settled).toEqual([
        { ...done, status: "given_to_improve", decidedBy: "agent:run-1", decidedAt: at },
      ]);
      expect((await store.listAgentFileNotes("ai")).map((c) => c.id)).toEqual([left.id]);
      expect(await store.listAgentFileNotes("other")).toHaveLength(1);
      expect(await store.settleAgentFileNotes("ai", ids, "agent:run-2", at)).toEqual([]);
    });

    it("GivenThreeSlotsTakenToday_WhenAFourthIsTaken_ThenRefusedButTomorrowAndOtherProjectsGetOne", async () => {
      const store = await make();
      const taken = [];
      for (let i = 0; i < 4; i++) {
        taken.push(await store.takePlatformFeedbackSlot("ai", "2026-12-24", 3));
      }

      expect(taken).toEqual([true, true, true, false]);
      expect(await store.takePlatformFeedbackSlot("other", "2026-12-24", 3)).toBe(true);
      expect(await store.takePlatformFeedbackSlot("ai", "2026-12-25", 3)).toBe(true);
      expect(await store.takePlatformFeedbackSlot("ai", "2026-12-25", 1)).toBe(false);
    });

    it("GivenASlotGivenBack_WhenTakenAgain_ThenItIsFreeButAnotherDaysCountIsUntouched", async () => {
      const store = await make();
      for (let i = 0; i < 3; i++) await store.takePlatformFeedbackSlot("ai", "2026-12-24", 3);

      await store.releasePlatformFeedbackSlot("ai", "2026-12-24");
      expect(await store.takePlatformFeedbackSlot("ai", "2026-12-24", 3)).toBe(true);
      expect(await store.takePlatformFeedbackSlot("ai", "2026-12-24", 3)).toBe(false);

      await store.releasePlatformFeedbackSlot("ai", "2026-12-23");
      await store.releasePlatformFeedbackSlot("none", "2026-12-24");
      expect(await store.takePlatformFeedbackSlot("ai", "2026-12-24", 3)).toBe(false);
    });

    itRaces("GivenConcurrentSlotTakes_WhenRacing_ThenAtMostTheCapIsTaken", async () => {
      const store = await make();

      const results = await Promise.all(
        [1, 2, 3, 4, 5].map(() => store.takePlatformFeedbackSlot("ai", "2026-12-24", 3)),
      );

      expect(results.filter(Boolean)).toHaveLength(3);
    });
  });
}

/** A finding for tests; override any field. */
export function reviewFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return ReviewFinding.parse({
    projectId: "ai",
    repo: "albernhagen/andy-intelligence",
    pullNumber: 1,
    reviewer: "adversarial",
    severity: "should-fix",
    kind: "missing-test",
    title: "No test for the error path",
    file: "packages/domain/src/x.ts",
    headSha: "abc1234",
    recordedAt: "2026-11-12T10:00:00.000Z",
    ...overrides,
  });
}

/**
 * `make` must return a source holding exactly `findings`.
 * @public Used by the contracts tests through `exports.gen.ts`, which knip doesn't follow.
 */
export function reviewFindingSourceContract(
  name: string,
  make: (findings: ReviewFinding[]) => Promise<ReviewFindingSource>,
): void {
  describe(`ReviewFindingSource contract: ${name}`, () => {
    const at = (minute: number) => `2026-11-12T10:${String(minute).padStart(2, "0")}:00.000Z`;

    it("GivenFindingsInTwoProjects_WhenReadForOne_ThenOnlyItsComeBackNewestFirst", async () => {
      const a = reviewFinding({ pullNumber: 1, recordedAt: at(1) });
      const b = reviewFinding({ pullNumber: 2, recordedAt: at(2) });
      const other = reviewFinding({ projectId: "other", recordedAt: at(3) });
      const source = await make([a, b, other]);

      expect(await source.recent("ai", { maxPulls: 10, maxFindings: 10 })).toEqual([b, a]);
    });

    it("GivenFindingsOnThreePulls_WhenReadWithMaxPullsTwo_ThenTheOldestPullIsLeftOut", async () => {
      const old = reviewFinding({ pullNumber: 1, recordedAt: at(1) });
      const mid = reviewFinding({ pullNumber: 2, recordedAt: at(2) });
      const midAgain = reviewFinding({ pullNumber: 2, recordedAt: at(3), kind: "other-kind" });
      const recent = reviewFinding({ pullNumber: 3, recordedAt: at(4) });
      const source = await make([old, mid, midAgain, recent]);

      const read = await source.recent("ai", { maxPulls: 2, maxFindings: 10 });

      expect(read.map((f) => f.pullNumber)).toEqual([3, 2, 2]);
    });

    it("GivenManyFindings_WhenReadWithMaxFindings_ThenCapped", async () => {
      const findings = [1, 2, 3, 4].map((n) => reviewFinding({ pullNumber: n, recordedAt: at(n) }));
      const source = await make(findings);

      expect(await source.recent("ai", { maxPulls: 10, maxFindings: 2 })).toHaveLength(2);
    });

    it("GivenNoFindings_WhenRead_ThenEmpty", async () => {
      const source = await make([]);
      expect(await source.recent("ai", { maxPulls: 10, maxFindings: 10 })).toEqual([]);
    });
  });
}

/** A verdict for tests: its findings get the verdict's identity fields. */
export function reviewVerdict(
  overrides: Partial<Omit<ReviewVerdict, "findings">> = {},
  findings: Partial<ReviewFinding>[] = [{}],
): ReviewVerdict {
  const base = {
    projectId: "ai",
    repo: "albernhagen/andy-intelligence",
    pullNumber: 1,
    reviewer: "adversarial" as const,
    headSha: "abc1234",
    recordedAt: "2026-11-12T10:00:00.000Z",
    ...overrides,
  };
  return {
    ...base,
    findings: findings.map((f) =>
      reviewFinding({
        ...f,
        projectId: base.projectId,
        repo: base.repo,
        pullNumber: base.pullNumber,
        reviewer: base.reviewer,
        headSha: base.headSha,
        recordedAt: base.recordedAt,
      }),
    ),
  };
}

/**
 * `make` must return an empty log.
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
 */
export function reviewFindingLogContract(
  name: string,
  make: () => Promise<ReviewFindingLog>,
): void {
  describe(`ReviewFindingLog contract: ${name}`, () => {
    const at = (minute: number) => `2026-11-12T11:${String(minute).padStart(2, "0")}:00.000Z`;
    const all = { maxPulls: 100, maxFindings: 500 };

    it("GivenAVerdict_WhenRecorded_ThenRecentReturnsItsFindings", async () => {
      const log = await make();
      const verdict = reviewVerdict({ recordedAt: at(1) }, [
        { kind: "missing-test" },
        { kind: "authz" },
      ]);
      await log.recordVerdict(verdict, 100);
      const read = await log.recent("ai", all);
      expect(read.map((f) => f.kind).sort()).toEqual(["authz", "missing-test"]);
    });

    it("GivenALaterVerdictOnTheSamePullByTheSameReviewer_WhenRecorded_ThenItReplacesTheFirst", async () => {
      const log = await make();
      await log.recordVerdict(
        reviewVerdict({ recordedAt: at(1) }, [{ kind: "missing-test" }]),
        100,
      );
      await log.recordVerdict(reviewVerdict({ recordedAt: at(2), headSha: "def5678" }, []), 100);
      expect(await log.recent("ai", all)).toEqual([]);
    });

    it("GivenTwoReviewersOnOnePull_WhenBothRecord_ThenBothAreKept", async () => {
      const log = await make();
      await log.recordVerdict(
        reviewVerdict({ recordedAt: at(1), reviewer: "security" }, [
          { severity: "low", kind: "authz" },
        ]),
        100,
      );
      await log.recordVerdict(
        reviewVerdict({ recordedAt: at(2) }, [{ kind: "missing-test" }]),
        100,
      );
      expect((await log.recent("ai", all)).map((f) => f.reviewer)).toEqual([
        "adversarial",
        "security",
      ]);
    });

    it("GivenMoreVerdictsThanTheCap_WhenRecorded_ThenTheOldestOfThatProjectGo", async () => {
      const log = await make();
      await log.recordVerdict(reviewVerdict({ projectId: "other", recordedAt: at(0) }), 2);
      for (const n of [1, 2, 3]) {
        await log.recordVerdict(reviewVerdict({ pullNumber: n, recordedAt: at(n) }), 2);
      }
      expect((await log.recent("ai", all)).map((f) => f.pullNumber)).toEqual([3, 2]);
      expect(await log.recent("other", all)).toHaveLength(1);
    });

    it("GivenAFullLog_WhenOneMoreIsRecorded_ThenItIsPrunedAFifthBelowTheCap", async () => {
      // AI-957: pruning reads the whole project, so it makes room for the next writes.
      const log = await make();
      for (let n = 1; n <= 11; n++) {
        await log.recordVerdict(reviewVerdict({ pullNumber: n, recordedAt: at(n) }), 10);
      }
      expect((await log.recent("ai", all)).map((f) => f.pullNumber)).toEqual([
        11, 10, 9, 8, 7, 6, 5, 4,
      ]);
    });

    it("GivenVerdictsOnSeveralPulls_WhenOnePullIsAsked_ThenOnlyItsReviewersFindingsComeBack", async () => {
      const log = await make();
      await log.recordVerdict(
        reviewVerdict({ recordedAt: at(1), reviewer: "security" }, [
          { severity: "low", kind: "authz" },
        ]),
        100,
      );
      await log.recordVerdict(
        reviewVerdict({ recordedAt: at(2) }, [{ kind: "missing-test" }]),
        100,
      );
      await log.recordVerdict(
        reviewVerdict({ recordedAt: at(3), pullNumber: 99 }, [{ kind: "authz" }]),
        100,
      );
      await log.recordVerdict(
        reviewVerdict({ recordedAt: at(4), projectId: "other" }, [{ kind: "authz" }]),
        100,
      );
      const read = await log.forPull("ai", "ALBERNHAGEN/andy-intelligence", 1);
      expect(read.map((f) => `${f.reviewer}:${f.kind}`).sort()).toEqual([
        "adversarial:missing-test",
        "security:authz",
      ]);
      expect(await log.forPull("ai", "albernhagen/andy-intelligence", 7)).toEqual([]);
    });
  });
}
