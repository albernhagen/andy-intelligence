import {
  AUTOPILOT_LOG_MAX,
  InMemoryAutopilotLog,
  type AutopilotAction,
  InMemoryConfigChangeStore,
  buildProject,
  type ConfigChange,
  type ConfigDecisionResult,
  type Project,
  type PullRequest,
} from "@andy/contracts";
import { pendingConfigChange } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import {
  AUTOPILOT_ASK_TEXT,
  AUTOPILOT_LIMITS,
  Autopilot,
  configChangeChoice,
  withAction,
  type AutopilotCodeHost,
} from "./autopilot";
import { OverBudget } from "./errors";

const NOW = new Date("2026-12-10T12:00:00.000Z");

/** A finding proposal with a recommendation (`null`: none, as before AI-631). */
function proposal(verdict: "accept" | "reject" | null, overrides: Partial<ConfigChange> = {}) {
  return pendingConfigChange({
    diff: {
      source: "review_findings",
      file: "AGENTS.md",
      kind: "unbounded",
      proposedText: "## Review lesson: unbounded\n\nCap every read.",
      pulls: [{ repo: "o/r", number: 1 }],
      examples: [],
      impact: verdict
        ? {
            problem: "PR reviews flagged it 3 times.",
            pulls: 3,
            pullsWithFindings: 16,
            findings: 3,
            blockingFindings: 0,
            blockingPulls: 0,
            severities: {},
            files: [],
            firstSeen: "2026-12-08T00:00:00.000Z",
            lastSeen: "2026-12-09T00:00:00.000Z",
            tasks: null,
            recommendation: { verdict, why: "A specific rule can prevent it." },
          }
        : null,
    },
    ...overrides,
  });
}

const ctx = { enabled: true, undone: new Set<string>(), lastDay: 0 };

describe("configChangeChoice", () => {
  it("GivenARecommendation_WhenChosen_ThenAutopilotFollowsIt", () => {
    expect(configChangeChoice(proposal("accept"), ctx)).toMatchObject({
      act: true,
      kind: "accept_config_change",
    });
    expect(configChangeChoice(proposal("reject"), ctx)).toMatchObject({
      act: true,
      kind: "reject_config_change",
      reason: expect.stringContaining("Recommended reject"),
    });
  });

  it.each([
    ["off", proposal("accept"), { ...ctx, enabled: false }],
    ["no_recommendation", proposal(null), ctx],
    ["daily_cap", proposal("accept"), { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
    ["platform_feedback", proposal("accept", { scope: "platform" }), ctx],
  ] as const)("GivenAnItemAutopilotMustLeave_WhenChosen_ThenItAsksWith%s", (why, change, c) => {
    expect(configChangeChoice(change, c)).toEqual({ act: false, why });
    expect(AUTOPILOT_ASK_TEXT[why]).toMatch(/\.$/);
  });

  it("GivenAnAcceptForAFileAndyDoesNotMerge_WhenChosen_ThenItAsks", () => {
    const change = proposal("accept");
    const diff = { ...change.diff, file: "docs/notes.md" };
    expect(configChangeChoice({ ...change, diff }, ctx)).toEqual({
      act: false,
      why: "lands_unreviewed",
    });
    const reject = proposal("reject");
    const rejectDiff = { ...reject.diff, file: "docs/notes.md" };
    expect(configChangeChoice({ ...reject, diff: rejectDiff }, ctx)).toMatchObject({ act: true });
  });

  it("GivenAnUndoneItem_WhenChosen_ThenItAsks", () => {
    const change = proposal("accept");
    expect(configChangeChoice(change, { ...ctx, undone: new Set([change.id]) })).toEqual({
      act: false,
      why: "undone",
    });
  });
});

function setup(options: { autopilot?: boolean; pr?: Partial<PullRequest> | null } = {}) {
  const project: Project = { ...buildProject({ name: "AI", key: "AI", repos: ["o/r"] }) };
  project.autopilot = options.autopilot ?? true;
  const tracker = { getProject: async (id: string) => (id === "ai" ? project : null) };
  const changes = new InMemoryConfigChangeStore();
  const store = new InMemoryAutopilotLog();
  let n = 0;
  const decideMany = vi.fn(
    async (ids: readonly string[], decision: "accepted" | "rejected", actor: string) => {
      const pullRequest =
        decision === "accepted" ? { number: 9, url: "https://x.test/pull/9" } : null;
      const decided = [];
      for (const id of ids) {
        decided.push(await changes.decide(id, decision, actor, NOW.toISOString(), pullRequest));
      }
      return { changes: decided, pullRequest, failed: [] } satisfies ConfigDecisionResult;
    },
  );
  const proposals = { listPending: (id?: string) => changes.listPending(id), decideMany };
  const closeProposal = vi.fn(async () => true);
  const host: AutopilotCodeHost = {
    getPullRequest: async () =>
      options.pr === null
        ? null
        : ({ state: "open", headSha: "abc", ...options.pr } as unknown as PullRequest),
    closeProposal,
  };
  const autopilot = new Autopilot(
    tracker,
    store,
    proposals,
    changes,
    host,
    () => NOW,
    () => `a${++n}`,
  );
  return { autopilot, changes, store, decideMany, closeProposal, project };
}

describe("Autopilot", () => {
  it("GivenPendingProposals_WhenAPassRuns_ThenEachRecommendedOneIsDecidedAndLogged", async () => {
    const { autopilot, changes } = setup();
    const accept = proposal("accept");
    const reject = proposal("reject");
    const none = proposal(null);
    for (const c of [accept, reject, none]) await changes.createPending(c, 10);

    const taken = await autopilot.decideConfigChanges("ai");

    expect(taken.map((a) => a.kind).sort()).toEqual([
      "accept_config_change",
      "reject_config_change",
    ]);
    expect(await changes.get(accept.id)).toMatchObject({
      status: "accepted",
      decidedBy: "autopilot",
      pullRequest: { number: 9 },
    });
    expect((await changes.get(reject.id))?.status).toBe("rejected");
    expect((await changes.get(none.id))?.status).toBe("pending");
    const view = await autopilot.view("ai");
    expect(view).toMatchObject({ enabled: true, lastDay: 2, perDay: AUTOPILOT_LIMITS.perDay });
    expect(view.actions.find((a) => a.kind === "accept_config_change")?.pullRequest).toEqual({
      number: 9,
      url: "https://x.test/pull/9",
    });
  });

  it("GivenReviewFilings_WhenTheDayIsCounted_ThenTheyUseNoneOfTheSharedCap", async () => {
    const { autopilot, store } = setup();
    for (let i = 0; i < 5; i++) {
      await store.update("ai", (state) => ({
        state: {
          actions: [
            ...(state?.actions ?? []),
            {
              id: `f${i}`,
              projectId: "ai",
              kind: "file_review_ticket",
              subject: { type: "ticket", id: `t${i}`, title: `AI-${i}: x` },
              reason: "A review finding.",
              at: NOW.toISOString(),
              pullRequest: null,
              undoneAt: null,
              undoneBy: null,
              restore: null,
            },
          ],
        },
        result: null,
      }));
    }
    expect((await autopilot.view("ai")).lastDay).toBe(0);
  });

  it("GivenAutopilotOff_WhenAndyAsksWithDoAll_ThenItDecidesByTheRuleLoggedAsHis", async () => {
    const { autopilot, changes } = setup({ autopilot: false });
    const reject = proposal("reject");
    await changes.createPending(reject, 10);
    const result = await autopilot.decideNow("ai", reject.id, "user:u1");
    expect(result).toMatchObject({
      outcome: "done",
      action: { kind: "reject_config_change", askedBy: "user:u1" },
    });
    expect((await changes.get(reject.id))?.status).toBe("rejected");
    // Andy's click uses none of Autopilot's daily cap.
    expect((await autopilot.view("ai")).lastDay).toBe(0);
  });

  it("GivenNoRecommendation_WhenAndyAsksWithDoAll_ThenItIsSkippedWithWhy", async () => {
    const { autopilot, changes, decideMany } = setup();
    const none = proposal(null);
    await changes.createPending(none, 10);
    expect(await autopilot.decideNow("ai", none.id, "user:u1")).toEqual({
      outcome: "skipped",
      why: "no_recommendation",
    });
    expect(decideMany).not.toHaveBeenCalled();
  });

  it("GivenADecisionThatFails_WhenAndyAsksWithDoAll_ThenTheRowSaysWhy", async () => {
    const { autopilot, changes, decideMany } = setup();
    const accept = proposal("accept");
    await changes.createPending(accept, 10);
    decideMany.mockRejectedValueOnce(new Error("branch exists"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await autopilot.decideNow("ai", accept.id, "user:u1")).toEqual({
      outcome: "failed",
      error: "Error: branch exists",
    });
    log.mockRestore();
  });

  it("GivenAutopilotOff_WhenAPassRuns_ThenNothingIsDecided", async () => {
    const { autopilot, changes, decideMany } = setup({ autopilot: false });
    await changes.createPending(proposal("accept"), 10);
    expect(await autopilot.decideConfigChanges("ai")).toEqual([]);
    expect(decideMany).not.toHaveBeenCalled();
  });

  it("GivenMoreThanAPass_WhenAPassRuns_ThenItStopsAtThePassCap", async () => {
    const { autopilot, changes } = setup();
    for (let i = 0; i < AUTOPILOT_LIMITS.perPass + 2; i++) {
      await changes.createPending(proposal("reject"), 20);
    }
    expect(await autopilot.decideConfigChanges("ai")).toHaveLength(AUTOPILOT_LIMITS.perPass);
  });

  it("GivenWhatALaterPassLeft_WhenTheNextPassRuns_ThenItDecidesTheRestWithinItsBudget", async () => {
    const { autopilot, changes } = setup();
    for (let i = 0; i < AUTOPILOT_LIMITS.perPass + 2; i++) {
      await changes.createPending(proposal("reject"), 20);
    }
    expect(await autopilot.decideConfigChanges("ai", 1)).toHaveLength(1);
    expect(await autopilot.decideConfigChanges("ai", 0)).toEqual([]);
    expect(await autopilot.decideConfigChanges("ai")).toHaveLength(AUTOPILOT_LIMITS.perPass);
    expect(await autopilot.decideConfigChanges("ai")).toHaveLength(1);
    expect(await changes.listPending("ai")).toEqual([]);
  });

  it("GivenTheDailyCapUsed_WhenAPassRuns_ThenNothingMoreIsDecided", async () => {
    const { autopilot, changes, store } = setup();
    await store.update("ai", () => ({
      state: {
        actions: Array.from({ length: AUTOPILOT_LIMITS.perDay }, (_, i) => ({
          id: `old${i}`,
          projectId: "ai",
          kind: "reject_config_change" as const,
          subject: { type: "config_change" as const, id: `c${i}`, title: "t" },
          reason: "r",
          at: "2026-12-10T08:00:00.000Z",
          pullRequest: null,
          undoneAt: null,
          undoneBy: null,
        })),
      },
      result: null,
    }));
    await changes.createPending(proposal("reject"), 10);
    expect(await autopilot.decideConfigChanges("ai")).toEqual([]);
  });

  it("GivenADecisionThatFails_WhenAPassRuns_ThenItsSlotIsGivenBackAndNothingThrows", async () => {
    const { autopilot, changes, decideMany } = setup();
    await changes.createPending(proposal("accept"), 10);
    decideMany.mockRejectedValueOnce(new Error("branch exists"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await autopilot.decideConfigChanges("ai")).toEqual([]);
    log.mockRestore();
    expect((await autopilot.view("ai")).actions).toEqual([]);
  });

  it("GivenAFullFile_WhenAPassAccepts_ThenItRejectsTheProposalAndSaysWhy", async () => {
    const { autopilot, changes, decideMany } = setup();
    const change = proposal("accept");
    await changes.createPending(change, 10);
    const failure = "AGENTS.md would grow 33 words, from 897 to 930 of its 900";
    decideMany.mockRejectedValueOnce(new OverBudget("Not opened", "AGENTS.md", failure));

    const [action] = await autopilot.decideConfigChanges("ai");

    expect(decideMany).toHaveBeenLastCalledWith([change.id], "rejected", expect.any(String));
    expect((await changes.get(change.id))?.status).toBe("rejected");
    expect(action).toMatchObject({ kind: "reject_config_change", pullRequest: null });
    expect(action!.reason).toContain("AGENTS.md has no room for the rule");
    expect(action!.reason).toContain(failure);
    expect((await autopilot.view("ai")).actions).toEqual([action]);
  });

  it("GivenAFullFile_WhenAndyAsksWithDoAll_ThenItIsRejectedAsAsked", async () => {
    const { autopilot, changes, decideMany } = setup();
    const change = proposal("accept");
    await changes.createPending(change, 10);
    decideMany.mockRejectedValueOnce(new OverBudget("Not opened", "AGENTS.md", "full"));

    const outcome = await autopilot.decideNow("ai", change.id, "user:u1");

    expect(outcome).toMatchObject({
      outcome: "done",
      action: { kind: "reject_config_change", askedBy: "user:u1" },
    });
    expect((await changes.get(change.id))?.status).toBe("rejected");
  });

  it("GivenARejectForAFullFile_WhenUndone_ThenItIsPendingAndLeftToAndy", async () => {
    const { autopilot, changes, decideMany } = setup();
    const change = proposal("accept");
    await changes.createPending(change, 10);
    decideMany.mockRejectedValueOnce(new OverBudget("Not opened", "AGENTS.md", "full"));
    const [action] = await autopilot.decideConfigChanges("ai");

    await autopilot.undo("ai", action!.id, "user:u1");

    expect((await changes.get(change.id))?.status).toBe("pending");
    expect(await autopilot.decideConfigChanges("ai")).toEqual([]);
  });

  it("GivenAFullFileAndTheRejectFails_WhenAPassRuns_ThenItsSlotIsGivenBack", async () => {
    const { autopilot, changes, decideMany } = setup();
    await changes.createPending(proposal("accept"), 10);
    decideMany
      .mockRejectedValueOnce(new OverBudget("Not opened", "AGENTS.md", "full"))
      .mockRejectedValueOnce(new Error("store down"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await autopilot.decideConfigChanges("ai")).toEqual([]);
    log.mockRestore();
    expect((await autopilot.view("ai")).actions).toEqual([]);
    expect((await changes.listPending("ai")).length).toBe(1);
  });

  it("GivenAnAcceptedProposal_WhenUndone_ThenItsPrClosesAndItIsPendingAndNeverRedecided", async () => {
    const { autopilot, changes, closeProposal } = setup();
    const change = proposal("accept");
    await changes.createPending(change, 10);
    const [action] = await autopilot.decideConfigChanges("ai");

    const undone = await autopilot.undo("ai", action!.id, "user:u1");

    expect(undone).toMatchObject({ undoneBy: "user:u1", undoneAt: NOW.toISOString() });
    expect(closeProposal).toHaveBeenCalledWith("o/r", 9, "abc", expect.any(String));
    expect((await changes.get(change.id))?.status).toBe("pending");
    expect(await autopilot.decideConfigChanges("ai")).toEqual([]);
    await expect(autopilot.undo("ai", action!.id, "user:u1")).rejects.toMatchObject({
      code: "not_acceptable",
    });
  });

  it("GivenItsPrMerged_WhenUndone_ThenRefusedAndNothingChanges", async () => {
    const { autopilot, changes } = setup({ pr: { state: "merged" } });
    const change = proposal("accept");
    await changes.createPending(change, 10);
    const [action] = await autopilot.decideConfigChanges("ai");
    await expect(autopilot.undo("ai", action!.id, "user:u1")).rejects.toMatchObject({
      code: "not_acceptable",
    });
    expect((await changes.get(change.id))?.status).toBe("accepted");
  });

  it("GivenANewerPendingOfTheSameKind_WhenUndone_ThenTheOldOneStaysDecided", async () => {
    const { autopilot, changes } = setup();
    const old = proposal("reject", { dedupeKey: "k" });
    await changes.createPending(old, 10);
    const [action] = await autopilot.decideConfigChanges("ai");
    const newer = proposal(null, { dedupeKey: "k" });
    await changes.createPending(newer, 10);

    await autopilot.undo("ai", action!.id, "user:u1");

    expect((await changes.get(old.id))?.status).toBe("rejected");
    expect((await changes.get(newer.id))?.status).toBe("pending");
  });

  it("GivenAnAcceptedProposalAndANewerPendingOne_WhenUndone_ThenRefusedAndNothingChanges", async () => {
    const { autopilot, changes, closeProposal } = setup();
    const old = proposal("accept", { dedupeKey: "k" });
    await changes.createPending(old, 10);
    const [action] = await autopilot.decideConfigChanges("ai");
    await changes.createPending(proposal(null, { dedupeKey: "k" }), 10);

    await expect(autopilot.undo("ai", action!.id, "user:u1")).rejects.toMatchObject({
      code: "not_acceptable",
    });

    expect(closeProposal).not.toHaveBeenCalled();
    expect((await changes.get(old.id))?.status).toBe("accepted");
    expect((await autopilot.view("ai")).actions[0]?.undoneAt).toBeNull();
  });

  it("GivenTheReopenFails_WhenUndone_ThenTheMarkIsTakenBackAndASecondUndoFinishesIt", async () => {
    const { autopilot, changes, closeProposal } = setup();
    const change = proposal("accept");
    await changes.createPending(change, 10);
    const [action] = await autopilot.decideConfigChanges("ai");
    const reopen = vi.spyOn(changes, "reopen").mockRejectedValueOnce(new Error("contention"));

    await expect(autopilot.undo("ai", action!.id, "user:u1")).rejects.toThrow("contention");
    expect((await autopilot.view("ai")).actions[0]?.undoneAt).toBeNull();

    await autopilot.undo("ai", action!.id, "user:u1");
    expect(reopen).toHaveBeenCalledTimes(2);
    expect(closeProposal).toHaveBeenCalledTimes(2);
    expect((await changes.get(change.id))?.status).toBe("pending");
  });

  it("GivenTwoUndosAtOnce_WhenBothRun_ThenOnlyOneUndoes", async () => {
    const { autopilot, changes } = setup();
    await changes.createPending(proposal("reject"), 10);
    const [action] = await autopilot.decideConfigChanges("ai");
    const results = await Promise.allSettled([
      autopilot.undo("ai", action!.id, "user:u1"),
      autopilot.undo("ai", action!.id, "user:u1"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("GivenTheLogWriteFailsAfterADecision_WhenAPassRuns_ThenTheActionStaysLogged", async () => {
    const { autopilot, changes, store } = setup();
    await changes.createPending(proposal("accept"), 10);
    const update = store.update.bind(store);
    let calls = 0;
    vi.spyOn(store, "update").mockImplementation((id, change) => {
      calls += 1;
      // The first write takes the slot; the second (logging the PR) fails.
      if (calls === 2) return Promise.reject(new Error("timeout"));
      return update(id, change);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const taken = await autopilot.decideConfigChanges("ai");

    log.mockRestore();
    expect(taken).toHaveLength(1);
    expect((await autopilot.view("ai")).actions).toHaveLength(1);
  });

  it("GivenNotTheOwner_WhenUndoing_ThenForbidden", async () => {
    const { autopilot } = setup();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(autopilot.undo("ai", "a1", "agent:r1")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(autopilot.undo("ai", "a1", "autopilot")).rejects.toMatchObject({
      code: "forbidden",
    });
    log.mockRestore();
  });
});

describe("withAction", () => {
  const entry = (i: number, over: Partial<AutopilotAction> = {}): AutopilotAction => ({
    id: `a${i}`,
    projectId: "ai",
    kind: "move_to_done",
    subject: { type: "ticket", id: `t${i}`, title: `AI-${i}: x` },
    reason: "r",
    at: NOW.toISOString(),
    pullRequest: null,
    undoneAt: null,
    undoneBy: null,
    ...over,
  });

  it("GivenAFullLog_WhenAnActionIsAdded_ThenTheOldestPlainOneGoesAndUndoneAndOnceOnlyOnesStay", () => {
    const undone = entry(0, { undoneAt: NOW.toISOString(), undoneBy: "user:u1" });
    const refined = entry(1, { kind: "refine_again" });
    const full = [
      undone,
      refined,
      ...Array.from({ length: AUTOPILOT_LOG_MAX - 2 }, (_, i) => entry(i + 2)),
    ];
    const next = withAction(full, entry(999));
    expect(next).toHaveLength(AUTOPILOT_LOG_MAX);
    expect(next.map((a) => a.id)).toEqual(expect.arrayContaining(["a0", "a1", "a999"]));
    expect(next.some((a) => a.id === "a2")).toBe(false);
  });

  it("GivenOnlyRememberedEntries_WhenFull_ThenTheOldestGoesAndTheNewOneStays", () => {
    const full = Array.from({ length: AUTOPILOT_LOG_MAX }, (_, i) =>
      entry(i, { kind: "refine_again" }),
    );
    const next = withAction(full, entry(999));
    expect(next).toHaveLength(AUTOPILOT_LOG_MAX);
    expect(next[0]?.id).toBe("a1");
    expect(next.at(-1)?.id).toBe("a999");
  });
});
