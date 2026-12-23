import {
  AUTO_PLAN_LIMITS,
  WorkTrackerError,
  type Milestone,
  type Project,
  type ProjectPatch,
  type Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  AutoPlan,
  AutoPlanRefused,
  autoPlanHold,
  autoPlannedProjectIds,
  currentMilestones,
  type AutoPlanPorts,
} from "./auto-plan";

/** AI-546: approval chains planning: current milestones' epics and breakdowns draft themselves. */

const NOW = new Date("2026-12-05T12:00:00.000Z");
const AT = "2026-12-01T00:00:00.000Z";

const milestone = (id: string, order: number, status: Milestone["status"] = "approved") =>
  ({
    id,
    projectId: "ai",
    name: `M${id}: Things`,
    outcome: "Things work.",
    order,
    status,
    createdAt: AT,
    updatedAt: AT,
  }) as Milestone;

const ticket = (over: Partial<Ticket> & { id: string }): Ticket =>
  ({
    projectId: "ai",
    key: `AI-${over.id}`,
    title: `Ticket ${over.id}`,
    type: "feature",
    parentId: null,
    milestoneId: null,
    stage: "backlog",
    archived: false,
    acceptanceCriteria: [],
    ...over,
  }) as Ticket;

const epic = (id: string, milestoneId: string, stage: Ticket["stage"] = "backlog") =>
  ticket({ id, type: "epic", milestoneId, stage });

function setup(opts: {
  milestones: Milestone[];
  tickets: Ticket[];
  project?: Partial<Project>;
  breakdowns?: string[];
  refuse?: (id: string) => Error | null;
}) {
  let project = {
    id: "ai",
    key: "AI",
    autoPlan: true,
    paused: false,
    milestonesInOrder: false,
    autoPlanState: null,
    ...opts.project,
  } as Project;
  const started: string[] = [];
  const ports: AutoPlanPorts = {
    tracker: {
      getProject: vi.fn(async () => project),
      listTickets: vi.fn(async () => opts.tickets),
      updateProject: vi.fn(
        async (_id: string, patch: ProjectPatch, ifCurrent?: (p: Project) => boolean) => {
          if (ifCurrent && !ifCurrent(project)) throw new WorkTrackerError("conflict", "changed");
          project = { ...project, ...patch } as Project;
          return project;
        },
      ),
    },
    milestones: { list: vi.fn(async () => opts.milestones) },
    hasBreakdown: vi.fn(async (_p: string, id: string) => (opts.breakdowns ?? []).includes(id)),
    startBreakdown: vi.fn(async (_p: string, id: string) => {
      const refused = opts.refuse?.(id);
      if (refused) throw refused;
      started.push(`breakdown:${id}`);
    }),
    now: () => NOW,
  };
  return { auto: new AutoPlan(ports), ports, started, project: () => project };
}

describe("auto-plan (AI-546)", () => {
  it("GivenMilestonesInOrder_WhenCurrentIsAsked_ThenOnlyTheFirstApprovedNotDoneOne", () => {
    const ms = [milestone("1", 1), milestone("2", 2), milestone("3", 3, "not_reviewed")];
    const tickets = [epic("10", "1", "done"), epic("20", "2")];
    expect(currentMilestones(ms, tickets, true).map((m) => m.id)).toEqual(["2"]);
    expect(currentMilestones(ms, tickets, false).map((m) => m.id)).toEqual(["2"]);
    expect(currentMilestones(ms, [epic("20", "2")], false).map((m) => m.id)).toEqual(["1", "2"]);
    expect(currentMilestones(ms, [epic("20", "2")], true).map((m) => m.id)).toEqual(["1"]);
  });

  it("GivenAMilestoneMarkedDoneWithNoEpics_WhenCurrentIsAsked_ThenItIsSkipped (AI-783)", () => {
    const ms = [{ ...milestone("1", 1), markedDone: true }, milestone("2", 2)];
    expect(currentMilestones(ms, [], true).map((m) => m.id)).toEqual(["2"]);
  });

  it("GivenEpicsWithoutTickets_WhenSwept_ThenEachBreakdownStartsOnce", async () => {
    const { auto, started, project } = setup({
      milestones: [milestone("1", 1)],
      tickets: [
        epic("10", "1"),
        epic("11", "1"),
        epic("12", "1"),
        ticket({ id: "13", parentId: "12" }),
        epic("14", "1"),
      ],
      breakdowns: ["14"],
    });
    const result = await auto.sweep("ai");
    expect(started).toEqual(["breakdown:10", "breakdown:11"]);
    expect(result).toMatchObject({ skipped: null, held: 0, failed: [] });
    expect(project().autoPlanState?.starts.map((s) => s.target)).toEqual([
      "breakdown:10",
      "breakdown:11",
    ]);
    // Again: each draft at most once a day.
    expect((await auto.sweep("ai")).started).toEqual([]);
    expect(started).toHaveLength(2);
  });

  it("GivenAnEpicWhoseDoneWhenOpenEpicsCover_WhenSwept_ThenItIsNotDraftedAndTheSweepSaysWhich", async () => {
    // AI-817: AI-759 was drafted though AI-737 and AI-764 already covered its Done when.
    const { auto, started } = setup({
      milestones: [milestone("1", 1)],
      tickets: [
        ticket({
          id: "737",
          type: "epic",
          milestoneId: "1",
          acceptanceCriteria: ["Andy steers a project from one page."],
        }),
        ticket({
          id: "738",
          parentId: "737",
          acceptanceCriteria: ["Each project settings show in one place"],
        }),
        ticket({
          id: "764",
          type: "epic",
          milestoneId: "1",
          acceptanceCriteria: ["Settings live on one page"],
        }),
        ticket({ id: "765", parentId: "764" }),
        ticket({
          id: "759",
          type: "epic",
          milestoneId: "1",
          acceptanceCriteria: ["Andy steers a project from one page", "Settings show in one place"],
        }),
        // Partly covered: one Done-when line is new, so it is drafted (its draft reads the others).
        ticket({
          id: "800",
          type: "epic",
          milestoneId: "1",
          acceptanceCriteria: ["Settings live on one page", "Andy exports a project"],
        }),
      ],
    });
    const result = await auto.sweep("ai");
    expect(started).toEqual(["breakdown:800"]);
    expect(result.covered).toEqual([
      { target: "breakdown:759", label: "tickets for AI-759: Ticket 759", by: ["AI-737"] },
    ]);
  });

  it("GivenAShortLineInsideALongerDifferentOne_WhenSwept_ThenTheEpicIsStillDrafted", async () => {
    // A short line whose words all sit in an unrelated, longer line is not covered.
    const { auto, started } = setup({
      milestones: [milestone("1", 1)],
      tickets: [
        ticket({
          id: "20",
          type: "epic",
          milestoneId: "1",
          acceptanceCriteria: ["Runs show failures in red on the settings page"],
        }),
        ticket({ id: "21", parentId: "20" }),
        ticket({ id: "10", type: "epic", milestoneId: "1", acceptanceCriteria: ["Settings page"] }),
        ticket({
          id: "11",
          type: "epic",
          milestoneId: "1",
          acceptanceCriteria: ["Runs show"],
        }),
      ],
    });
    expect((await auto.sweep("ai")).covered).toEqual([]);
    expect(started).toEqual(["breakdown:10", "breakdown:11"]);
  });

  it("GivenOnlyAnEpicWithNoTicketsOrADoneOneMatches_WhenSwept_ThenItIsStillDrafted", async () => {
    // An epic covers another only once it has tickets, and only while it is open.
    const line = ["Runs show on a page"];
    const { auto, started } = setup({
      milestones: [milestone("1", 1)],
      tickets: [
        ticket({ id: "10", type: "epic", milestoneId: "1", acceptanceCriteria: line }),
        ticket({
          id: "20",
          type: "epic",
          milestoneId: "1",
          stage: "done",
          acceptanceCriteria: line,
        }),
        ticket({ id: "21", parentId: "20" }),
        ticket({
          id: "30",
          type: "epic",
          milestoneId: "1",
          stage: "cancelled",
          acceptanceCriteria: line,
        }),
        ticket({ id: "31", parentId: "30" }),
      ],
    });
    expect((await auto.sweep("ai")).covered).toEqual([]);
    expect(started).toEqual(["breakdown:10"]);
  });

  it("GivenAMilestoneWithNoEpics_WhenSwept_ThenNothingStarts", async () => {
    // AI-959: the milestone interview that drafted a milestone's epics is gone.
    const { auto, started } = setup({ milestones: [milestone("1", 1)], tickets: [] });
    expect((await auto.sweep("ai")).started).toEqual([]);
    expect(started).toEqual([]);
  });

  it("GivenAutoPlanOffOrPaused_WhenSwept_ThenNothingIsRead", async () => {
    const off = setup({
      milestones: [milestone("1", 1)],
      tickets: [],
      project: { autoPlan: false },
    });
    expect((await off.auto.sweep("ai")).skipped).toBe("off");
    expect(off.ports.milestones.list).not.toHaveBeenCalled();
    const paused = setup({ milestones: [], tickets: [], project: { paused: true } });
    expect((await paused.auto.sweep("ai")).skipped).toBe("paused");
  });

  it("GivenTheDailyCap_WhenMoreAreDue_ThenTheRestAreHeldAndTheInboxIsTold", async () => {
    const at = new Date(NOW.getTime() - 60 * 60_000).toISOString();
    const full = Array.from({ length: AUTO_PLAN_LIMITS.perDay - 1 }, (_, i) => ({
      target: `breakdown:old${i}`,
      at,
    }));
    const { auto, started, project } = setup({
      milestones: [milestone("1", 1)],
      tickets: [epic("10", "1"), epic("11", "1"), epic("12", "1")],
      project: { autoPlanState: { starts: full, held: null } },
    });
    const result = await auto.sweep("ai");
    expect(started).toEqual(["breakdown:10"]);
    expect(result.held).toBe(2);
    expect(project().autoPlanState?.held).toEqual({ at: NOW.toISOString(), waiting: 2 });
    expect(autoPlanHold(project(), NOW)).toEqual({
      waiting: 2,
      resumesAt: new Date(Date.parse(at) + AUTO_PLAN_LIMITS.windowMs).toISOString(),
    });
  });

  it("GivenStartsOlderThanADay_WhenSwept_ThenTheyNoLongerCount", async () => {
    const old = new Date(NOW.getTime() - AUTO_PLAN_LIMITS.windowMs - 1).toISOString();
    const starts = Array.from({ length: AUTO_PLAN_LIMITS.perDay }, (_, i) => ({
      target: `breakdown:old${i}`,
      at: old,
    }));
    const { auto, started, project } = setup({
      milestones: [milestone("1", 1)],
      tickets: [epic("10", "1")],
      project: { autoPlanState: { starts, held: { at: old, waiting: 1 } } },
    });
    await auto.sweep("ai");
    expect(started).toEqual(["breakdown:10"]);
    expect(project().autoPlanState).toEqual({
      starts: [{ target: "breakdown:10", at: NOW.toISOString() }],
      held: null,
    });
  });

  it("GivenARefusedStart_WhenSwept_ThenItsClaimIsGivenBackForALaterSweep", async () => {
    let dial = true;
    const { auto, started, project } = setup({
      milestones: [milestone("1", 1)],
      tickets: [epic("10", "1"), epic("11", "1")],
      refuse: (id) =>
        dial && id === "11"
          ? new AutoPlanRefused("project AI is at its agent-tasks-at-once dial")
          : null,
    });
    const first = await auto.sweep("ai");
    expect(first.failed).toEqual([
      {
        target: "breakdown:11",
        label: "tickets for AI-11: Ticket 11",
        reason: "project AI is at its agent-tasks-at-once dial",
      },
    ]);
    expect(project().autoPlanState?.starts.map((s) => s.target)).toEqual(["breakdown:10"]);
    dial = false;
    await auto.sweep("ai");
    expect(started).toEqual(["breakdown:10", "breakdown:11"]);
  });

  it("GivenAFailureAfterTheStart_WhenSwept_ThenTheClaimStaysSoItIsNotRetriedToday", async () => {
    // Security review: a draft that may have spent keeps its claim and counts toward the cap.
    const { auto, ports, project } = setup({
      milestones: [milestone("1", 1)],
      tickets: [epic("10", "1")],
      refuse: () => new Error("the provider failed mid-turn"),
    });
    expect((await auto.sweep("ai")).failed).toHaveLength(1);
    expect(project().autoPlanState?.starts.map((s) => s.target)).toEqual(["breakdown:10"]);
    expect((await auto.sweep("ai")).failed).toEqual([]);
    expect(ports.startBreakdown).toHaveBeenCalledTimes(1);
  });

  it("GivenMoreThanOneSweepsWorth_WhenSwept_ThenAtMostPerSweepStart", async () => {
    const tickets = Array.from({ length: AUTO_PLAN_LIMITS.perSweep + 2 }, (_, i) =>
      epic(`${20 + i}`, "1"),
    );
    const { auto, started } = setup({ milestones: [milestone("1", 1)], tickets });
    const result = await auto.sweep("ai");
    expect(started).toHaveLength(AUTO_PLAN_LIMITS.perSweep);
    expect(result.held).toBe(0);
  });

  it("GivenAnotherWriterFirst_WhenClaiming_ThenTheSweepStopsWithoutStarting", async () => {
    const { auto, ports, started } = setup({
      milestones: [milestone("1", 1)],
      tickets: [epic("10", "1")],
    });
    vi.mocked(ports.tracker.updateProject).mockRejectedValueOnce(
      new WorkTrackerError("conflict", "changed"),
    );
    const result = await auto.sweep("ai");
    expect(result.started).toEqual([]);
    expect(started).toEqual([]);
  });

  it("GivenASweepRunning_WhenAnotherStarts_ThenItAnswersBusy", async () => {
    const { auto, ports } = setup({ milestones: [milestone("1", 1)], tickets: [epic("10", "1")] });
    let release: () => void = () => {};
    vi.mocked(ports.milestones.list).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve([milestone("1", 1)]);
        }),
    );
    const first = auto.sweep("ai");
    await vi.waitFor(() => expect(ports.milestones.list).toHaveBeenCalled());
    expect((await auto.sweep("ai")).skipped).toBe("busy");
    release();
    expect((await first).started).toHaveLength(1);
  });

  it("GivenNoHold_WhenTheNoticeIsAsked_ThenNull", () => {
    expect(autoPlanHold({ autoPlan: true, autoPlanState: null }, NOW)).toBeNull();
    expect(
      autoPlanHold(
        { autoPlan: false, autoPlanState: { starts: [], held: { at: AT, waiting: 1 } } },
        NOW,
      ),
    ).toBeNull();
  });

  it("GivenOnOffAndHeldProjects_WhenAutoPlannedIsAsked_ThenOnlyTheOnNotHeldOne", () => {
    const ids = autoPlannedProjectIds(
      [
        { id: "on", autoPlan: true, autoPlanState: null },
        { id: "off", autoPlan: false, autoPlanState: null },
        {
          id: "held",
          autoPlan: true,
          autoPlanState: { starts: [], held: { at: NOW.toISOString(), waiting: 1 } },
        },
      ],
      NOW,
    );
    expect([...ids]).toEqual(["on"]);
  });
});
