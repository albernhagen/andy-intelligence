import {
  DO_ALL_MAX,
  DoAllCluster,
  InMemoryAutopilotLog,
  type AutopilotAction,
  type ConfigChange,
  type Question,
  type Ticket,
} from "@andy/contracts";
import { pendingConfigChange } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT, type DoAllOutcome } from "./autopilot";
import { DO_ALL_LABELS, NeedsYouBatch, hasDoAll, type DoAllRules } from "./needs-you-batch";
import { systemReasonOf } from "./needs-you-reason";
import { ROUTINE_CAUSES, ROUTINE_CLUSTERS } from "./needs-you-summary";

const NOW = new Date("2026-12-16T12:00:00.000Z");
const OWNER = "user:u1";

let n = 0;
function ticket(over: Partial<Ticket> & { cause?: Parameters<typeof systemReasonOf>[0] }): Ticket {
  const { cause = "not_ready", ...rest } = over;
  const id = `t${++n}`;
  return {
    id,
    key: `AI-${n}`,
    projectId: "ai",
    title: `Thing ${n}`,
    type: "feature",
    stage: "backlog",
    upNextRank: "m",
    archived: false,
    needsAttention: true,
    needsYouReason: systemReasonOf(
      cause,
      "Misses size justification.",
      new Date(NOW.getTime() - 7_200_000 + n),
    ),
    sentBackReason: null,
    refineAssumptions: [],
    acceptanceCriteria: [],
    updatedAt: NOW.toISOString(),
    ...rest,
  } as unknown as Ticket;
}

const done = (id: string): DoAllOutcome => ({
  outcome: "done",
  action: { id: `act-${id}`, reason: "Refined it again." } as AutopilotAction,
});

function setUp(
  tickets: Record<string, Ticket[]>,
  options: {
    questions?: Question[];
    proposals?: ConfigChange[];
    rules?: Partial<DoAllRules>;
    paused?: string[];
    log?: InMemoryAutopilotLog;
  } = {},
) {
  const tracker = {
    listProjects: vi.fn(async () =>
      Object.keys(tickets).map((id) => ({ id, paused: options.paused?.includes(id) ?? false })),
    ),
    getProject: vi.fn(async (id: string) =>
      id in tickets ? { id, paused: options.paused?.includes(id) ?? false } : null,
    ),
    listTickets: vi.fn(async (projectId: string) => tickets[projectId] ?? []),
    listQuestions: vi.fn(async () => options.questions ?? []),
  };
  const rules: DoAllRules = {
    routine: { actNow: vi.fn(async (_p: string, id: string) => done(id)) },
    tasks: { moveNow: vi.fn(async (_p: string, id: string) => done(id)) },
    autopilot: { decideNow: vi.fn(async (_p: string, id: string) => done(id)) },
    ...options.rules,
  };
  const batch = new NeedsYouBatch(
    tracker as unknown as ConstructorParameters<typeof NeedsYouBatch>[0],
    options.log ?? new InMemoryAutopilotLog(),
    {
      listPending: async (p?: string) => (options.proposals ?? []).filter((c) => c.projectId === p),
    },
    rules,
    () => NOW,
  );
  return { batch, rules, tracker };
}

describe("Do all groups", () => {
  it("GivenTheContractsGroups_WhenRead_ThenEachIsARoutineClusterWithALabel", () => {
    const clusters = new Set(ROUTINE_CLUSTERS.map((c) => c.id));
    // Merge all (AI-979) and questions (AI-1053) aren't routine clusters: they have their own tests.
    for (const c of DoAllCluster.options.filter((o) => o !== "merge" && o !== "questions")) {
      expect(clusters.has(c)).toBe(true);
      expect(DO_ALL_LABELS[c]).toBeTruthy();
    }
  });

  it("GivenMergesAndAnythingNotRoutine_WhenAsked_ThenNoneHasDoAll", () => {
    // Merges are never routine; a merge that couldn't happen is routine but stays Andy's.
    expect(ROUTINE_CAUSES.merge_hold).toBeNull();
    expect(hasDoAll("merge_failed")).toBe(false);
    for (const c of ["unowned_prs", "conflicts", "leftovers", "stale"] as const) {
      expect(hasDoAll(c)).toBe(false);
    }
    expect(hasDoAll("not_ready")).toBe(true);
  });
});

describe("NeedsYouBatch.preview", () => {
  it("GivenFlaggedTickets_WhenPreviewed_ThenOnlyTheGroupsRowsAreListedWithWhatHappens", async () => {
    const notReady = ticket({});
    const withQuestion = ticket({});
    const failedStart = ticket({ cause: "start_failed", stage: "ready", upNextRank: null });
    const mergeFailed = ticket({ cause: "merge_failed" });
    const { batch } = setUp(
      { ai: [notReady, withQuestion, failedStart, mergeFailed] },
      { questions: [{ ticketId: withQuestion.id } as Question] },
    );

    const preview = await batch.preview(OWNER, "not_ready", "ai");

    expect(preview).toMatchObject({ cluster: "not_ready", label: "Refine again", more: 0 });
    // A ticket with an open question needs judgement, so it isn't in the group.
    expect(preview.rows.map((r) => r.subject.id)).toEqual([notReady.id]);
    expect(preview.rows[0]).toMatchObject({ act: true, why: null, projectId: "ai" });
    expect(preview.rows[0]?.subject.title).toBe(`${notReady.key}: ${notReady.title}`);
  });

  it("GivenARowTheRuleLeavesToAndy_WhenPreviewed_ThenItSaysWhy", async () => {
    const routing = ticket({
      cause: "start_failed",
      stage: "ready",
      upNextRank: null,
      needsYouReason: systemReasonOf(
        "start_failed",
        "No usable route.",
        new Date(NOW.getTime() - 7_200_000),
      ),
    });
    const { batch } = setUp({ ai: [routing] });
    const [row] = (await batch.preview(OWNER, "could_not_start", "ai")).rows;
    expect(row).toMatchObject({ act: false, why: "fix_route", text: AUTOPILOT_ASK_TEXT.fix_route });
  });

  it("GivenMoreRowsThanTheCap_WhenPreviewed_ThenTheOldestAreListedAndTheRestCounted", async () => {
    const many = Array.from({ length: DO_ALL_MAX + 3 }, () => ticket({}));
    const { batch } = setUp({ ai: [...many].reverse() });
    const preview = await batch.preview(OWNER, "not_ready", null);
    expect(preview.rows).toHaveLength(DO_ALL_MAX);
    expect(preview.more).toBe(3);
    expect(preview.rows[0]?.subject.id).toBe(many[0]!.id);
  });

  it("GivenEveryProject_WhenPreviewed_ThenRowsComeFromEach", async () => {
    const a = ticket({});
    const b = ticket({ projectId: "medi" });
    const { batch } = setUp({ ai: [a], medi: [b] });
    const preview = await batch.preview(OWNER, "not_ready", null);
    expect(preview.rows.map((r) => r.projectId).sort()).toEqual(["ai", "medi"]);
  });

  it("GivenAPausedProject_WhenPreviewed_ThenItsRowsStayAndysAsAutopilotsWould", async () => {
    const { batch } = setUp({ ai: [ticket({})] }, { paused: ["ai"] });
    const [row] = (await batch.preview(OWNER, "not_ready", "ai")).rows;
    expect(row).toMatchObject({ act: false, why: "paused", text: AUTOPILOT_ASK_TEXT.paused });
  });

  it("GivenAndyUndidAutopilotOnARow_WhenPreviewed_ThenItSaysThisDoesItAgain", async () => {
    const t = ticket({});
    const log = new InMemoryAutopilotLog();
    await log.update("ai", () => ({
      state: {
        actions: [
          {
            id: "old",
            projectId: "ai",
            kind: "move_to_done" as const,
            subject: { type: "ticket" as const, id: t.id, title: "AI-0: Old" },
            reason: "Moved.",
            at: "2026-12-01T00:00:00.000Z",
            pullRequest: null,
            undoneAt: "2026-12-01T01:00:00.000Z",
            undoneBy: OWNER,
          },
        ],
      },
      result: null,
    }));
    const { batch } = setUp({ ai: [t] }, { log });
    const [row] = (await batch.preview(OWNER, "not_ready", "ai")).rows;
    expect(row?.act).toBe(true);
    expect(row?.text).toMatch(/^You undid Autopilot here before; this does it again\./);
  });

  it("GivenAndyUndidAMoveOnThisSameFlag_WhenPreviewedAndRun_ThenItMovesAgain", async () => {
    const stuck = ticket({ cause: "verifying_stuck", stage: "verifying", upNextRank: null });
    const flaggedAt = stuck.needsYouReason?.kind === "system" ? stuck.needsYouReason.at : "";
    const log = new InMemoryAutopilotLog();
    await log.update("ai", () => ({
      state: {
        actions: [
          {
            id: "moved",
            projectId: "ai",
            kind: "move_to_done" as const,
            subject: { type: "ticket" as const, id: stuck.id, title: "AI-0: Old" },
            reason: "Moved.",
            // After the flag: Undo put the same flag (same time) back.
            at: new Date(Date.parse(flaggedAt) + 1000).toISOString(),
            pullRequest: null,
            undoneAt: NOW.toISOString(),
            undoneBy: OWNER,
          },
        ],
      },
      result: null,
    }));
    const { batch, rules } = setUp({ ai: [stuck] }, { log });
    const [row] = (await batch.preview(OWNER, "to_done", "ai")).rows;
    expect(row).toMatchObject({ act: true });
    expect(row?.text).toMatch(/^You undid Autopilot here before/);
    await batch.run(OWNER, "to_done", "ai", [stuck.id]);
    expect(rules.tasks!.moveNow).toHaveBeenCalledWith("ai", stuck.id, OWNER);
  });

  it("GivenNotTheOwner_WhenPreviewed_ThenForbidden", async () => {
    const { batch } = setUp({ ai: [ticket({})] });
    await expect(batch.preview("agent:run1", "not_ready", "ai")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("GivenTheGroupsRuleIsOff_WhenPreviewed_ThenRefused", async () => {
    const { batch } = setUp({ ai: [] }, { rules: { tasks: null } });
    await expect(batch.preview(OWNER, "to_done", "ai")).rejects.toMatchObject({
      code: "not_acceptable",
    });
  });

  it("GivenProposals_WhenPreviewed_ThenEachFollowsItsRecommendation", async () => {
    const reject = pendingConfigChange({
      diff: {
        source: "review_findings",
        file: "AGENTS.md",
        kind: "unbounded",
        proposedText: "## Review lesson\n\nCap reads.",
        pulls: [{ repo: "o/r", number: 1 }],
        examples: [],
        impact: {
          problem: "Flagged once.",
          pulls: 1,
          pullsWithFindings: 1,
          findings: 1,
          blockingFindings: 0,
          blockingPulls: 0,
          severities: {},
          files: [],
          firstSeen: "2026-12-08T00:00:00.000Z",
          lastSeen: "2026-12-09T00:00:00.000Z",
          tasks: null,
          recommendation: { verdict: "reject", why: "One PR only." },
        },
      },
    });
    const none = pendingConfigChange();
    const { batch } = setUp({ ai: [] }, { proposals: [reject, none] });
    const rows = (await batch.preview(OWNER, "config_proposals", "ai")).rows;
    expect(rows.find((r) => r.subject.id === reject.id)).toMatchObject({ act: true });
    expect(rows.find((r) => r.subject.id === none.id)).toMatchObject({
      act: false,
      why: "no_recommendation",
    });
  });
});

describe("NeedsYouBatch.run", () => {
  it("GivenThePreviewsIds_WhenRun_ThenEachActingRowRunsAsAndyAndEachHasAResult", async () => {
    const a = ticket({});
    const b = ticket({});
    const left = ticket({});
    const { batch, rules } = setUp({ ai: [a, b, left] });

    const run = await batch.run(OWNER, "not_ready", "ai", [a.id, b.id, "gone"]);

    expect(rules.routine!.actNow).toHaveBeenCalledTimes(2);
    expect(rules.routine!.actNow).toHaveBeenCalledWith("ai", a.id, OWNER);
    expect(run.results.map((r) => [r.subject.id, r.outcome])).toEqual([
      [a.id, "done"],
      [b.id, "done"],
      ["gone", "skipped"],
    ]);
    expect(run.results[0]?.actionId).toBe(`act-${a.id}`);
  });

  it("GivenOneRowFails_WhenRun_ThenTheRestStillRun", async () => {
    const a = ticket({});
    const b = ticket({});
    const actNow = vi
      .fn()
      .mockResolvedValueOnce({ outcome: "failed", error: "limit again" })
      .mockResolvedValueOnce(done(b.id));
    const { batch } = setUp({ ai: [a, b] }, { rules: { routine: { actNow } } });
    const run = await batch.run(OWNER, "not_ready", "ai", [a.id, b.id]);
    expect(run.results.map((r) => r.outcome)).toEqual(["failed", "done"]);
    expect(run.results[0]?.text).toBe("It couldn't: limit again");
  });

  it("GivenARowTheRuleLeaves_WhenRun_ThenItIsSkippedWithoutActing", async () => {
    const routing = ticket({
      cause: "start_failed",
      stage: "ready",
      upNextRank: null,
      needsYouReason: systemReasonOf(
        "start_failed",
        "No usable route.",
        new Date(NOW.getTime() - 7_200_000),
      ),
    });
    const { batch, rules } = setUp({ ai: [routing] });
    const run = await batch.run(OWNER, "could_not_start", "ai", [routing.id]);
    expect(rules.routine!.actNow).not.toHaveBeenCalled();
    expect(run.results[0]).toMatchObject({
      outcome: "skipped",
      text: AUTOPILOT_ASK_TEXT.fix_route,
    });
  });

  it("GivenMoreIdsThanTheCap_WhenRun_ThenAtMostTheCapRun", async () => {
    const many = Array.from({ length: DO_ALL_MAX + 2 }, () => ticket({}));
    const { batch, rules } = setUp({ ai: many });
    const run = await batch.run(
      OWNER,
      "not_ready",
      "ai",
      many.map((t) => t.id),
    );
    expect(run.results).toHaveLength(DO_ALL_MAX);
    expect(rules.routine!.actNow).toHaveBeenCalledTimes(DO_ALL_MAX);
  });

  it("GivenAMoveToDoneGroup_WhenRun_ThenTasksMovesEachRow", async () => {
    const stuck = ticket({ cause: "verifying_stuck", stage: "verifying", upNextRank: null });
    const { batch, rules } = setUp({ ai: [stuck] });
    const run = await batch.run(OWNER, "to_done", "ai", [stuck.id]);
    expect(rules.tasks!.moveNow).toHaveBeenCalledWith("ai", stuck.id, OWNER);
    expect(run.results[0]?.outcome).toBe("done");
  });

  it("GivenNotTheOwner_WhenRun_ThenForbiddenAndNothingRuns", async () => {
    const a = ticket({});
    const { batch, rules } = setUp({ ai: [a] });
    await expect(batch.run("agent:run1", "not_ready", "ai", [a.id])).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(rules.routine!.actNow).not.toHaveBeenCalled();
  });
});
