import { buildRun, DIGEST_NEXT_UP_MAX, type Run, type Size, type Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { MAX_BUILD_RUNS_PER_TICKET } from "./builds";
import { MAX_ACTIVE_RUNS_GLOBAL, MAX_PRS_WAITING_PER_PROJECT } from "./dispatch-caps";
import {
  idleText,
  nextUp,
  readySkip,
  readySkipText,
  type DispatchFacts,
  type NextUpInput,
} from "./next-up";

const NOW = new Date("2026-11-27T12:00:00.000Z");

const ticket = (n: number, over: Partial<Ticket> = {}): Ticket =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Ticket ${n}`,
    type: "feature",
    body: "Andy can't see it.",
    acceptanceCriteria: ["The system shall show it."],
    size: "S",
    sizeReason: "one screen",
    stage: "ready",
    rank: String(n).padStart(10, "0"),
    archived: false,
    needsAttention: false,
    blockedBy: [],
    touches: [`areas/${n}/x*.ts`],
    overrides: {},
    parentId: null,
    milestoneId: null,
    updatedAt: NOW.toISOString(),
    ...over,
  }) as Ticket;

/** What the merge gate recorded on a build: Andy's merge, or failed checks (ADR-0461). */
const ANDYS: Partial<Run> = { mergeVerdict: "wait", verdictReasons: ["mode_manual"] };
const RED: Partial<Run> = {
  mergeVerdict: "wait",
  verdictReasons: ["gate_not_clean"],
  gateReasons: ["checks_failed"],
};

const run = (ticketId: string, over: Partial<Run> = {}): Run => ({
  ...buildRun(
    {
      projectId: "ai",
      ticketId,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
    },
    over.id ?? `r-${ticketId}`,
    NOW,
  ),
  status: "running",
  ...over,
});

const project = {
  id: "ai",
  key: "AI",
  autoBuild: true,
  buildEnabled: true,
  paused: false,
  runsAtOnce: 2,
  defaultWorker: "agent" as const,
  autoBuildMaxSize: null as Size | null,
};

const facts: DispatchFacts = {
  canDispatch: true,
  globalActive: 0,
  quotaLevel: "ok",
};

const input = (over: Partial<NextUpInput> = {}): NextUpInput => ({
  project,
  tickets: [],
  openQuestions: new Map(),
  activeRuns: [],
  ticketRuns: new Map(),
  milestoneHolds: new Map(),
  facts,
  now: NOW,
  ...over,
});

const statuses = (r: ReturnType<typeof nextUp>) => r.items.map((i) => `${i.ticketKey} ${i.status}`);

describe("nextUp", () => {
  it("GivenReadyTicketsOutOfOrder_WhenDryRun_ThenListedInRankOrderUpToTheDial", () => {
    const tickets = [ticket(3), ticket(1), ticket(2)];
    const r = nextUp(input({ tickets }));
    expect(statuses(r)).toEqual(["AI-1 starts_now", "AI-2 starts_now", "AI-3 next"]);
    expect(r.idle).toBe(
      "2 tickets would start; then: Auto-build is at the project's dial (2 agent tasks at once)",
    );
  });

  it("GivenAnEpicAndAnArchivedTicketInReady_WhenDryRun_ThenNeitherIsListed", () => {
    const r = nextUp(
      input({ tickets: [ticket(1, { type: "epic" }), ticket(2, { archived: true }), ticket(3)] }),
    );
    expect(statuses(r)).toEqual(["AI-3 starts_now"]);
  });

  it("GivenAnOpenBlocker_WhenDryRun_ThenSkippedNamingTheBlockerAndItsStage", () => {
    const blocker = ticket(1, { stage: "in_progress", title: "Ticket core" });
    const r = nextUp(input({ tickets: [blocker, ticket(2, { blockedBy: ["AI-1"] })] }));
    expect(r.items[0]).toMatchObject({
      ticketKey: "AI-2",
      status: "skipped",
      reason: "Blocked by AI-1: Ticket core (In progress)",
    });
  });

  it("GivenABlockerInAnotherProject_WhenDryRun_ThenSkippedAsNotRead", () => {
    const r = nextUp(input({ tickets: [ticket(2, { blockedBy: ["OPS-4"] })] }));
    expect(r.items[0]!.reason).toBe("Blocked by OPS-4 (not in this project's tickets)");
  });

  it("GivenALimitOfS_WhenAnMTicketIsReady_ThenSkippedSayingAutoBuildTakesSOnly", () => {
    const r = nextUp(
      input({
        project: { ...project, autoBuildMaxSize: "S" },
        tickets: [ticket(1, { size: "M" }), ticket(2)],
      }),
    );
    expect(r.items[0]).toMatchObject({
      ticketKey: "AI-1",
      status: "skipped",
      reason:
        "Auto-build skips it: size M is above what auto-build takes (size S only); start it by hand",
    });
    expect(r.items[1]).toMatchObject({ ticketKey: "AI-2", status: "starts_now" });
  });

  it("GivenAParkedMilestone_WhenDryRun_ThenSkippedWithTheMilestoneReason", () => {
    const r = nextUp(
      input({ tickets: [ticket(1)], milestoneHolds: new Map([["t1", "Milestone M6 is parked"]]) }),
    );
    expect(r.items[0]).toMatchObject({ status: "skipped", reason: "Milestone M6 is parked" });
  });

  it("GivenTouchesOverlapARunInFlight_WhenDryRun_ThenSkippedNamingTheBuildingTicket", () => {
    const building = ticket(1, { stage: "in_progress", touches: ["apps/web/**/x*.ts"] });
    const r = nextUp(
      input({
        tickets: [building, ticket(2, { touches: ["apps/web/src/x.ts"] })],
        activeRuns: [run("t1", { touches: ["apps/web/**/x*.ts"] })],
      }),
    );
    expect(r.items[0]).toMatchObject({
      ticketKey: "AI-2",
      status: "skipped",
      reason: "Its files overlap AI-1: Ticket 1, building now",
    });
  });

  it("GivenALiveCheck_WhenDryRun_ThenNoBuildHoldAppliesUntilItsOwnCap (AI-1468)", () => {
    const live = ticket(2, {
      size: "L",
      touches: ["apps/web/src/x.ts"],
      liveCheck: { reads: [{ kind: "ticket", project: "AI", id: "AI-1" }] },
    });
    const over: Partial<NextUpInput> = {
      project: { ...project, autoBuildMaxSize: "S" },
      tickets: [ticket(1, { stage: "in_progress" }), live],
      activeRuns: [run("t1", { touches: ["apps/web/src/x.ts"] })],
    };
    expect(statuses(nextUp(input(over)))).toEqual(["AI-2 starts_now"]);

    const executor = { repo: "a/b", ref: "main", externalId: "1" };
    const ran = [1, 2, 3].map((n) =>
      run("t2", { id: `r${n}`, step: "live-check", status: "succeeded", executor }),
    );
    const capped = nextUp(input({ ...over, ticketRuns: new Map([["t2", ran]]) }));
    expect(capped.items[0]!.reason).toMatch(/live check ran 3 times/);
  });

  it("GivenTwoReadyTicketsThatOverlap_WhenDryRun_ThenTheSecondWaitsOnTheFirst", () => {
    const r = nextUp(
      input({
        tickets: [ticket(1, { touches: ["docs/**/a*.md"] }), ticket(2, { touches: ["docs/a.md"] })],
      }),
    );
    expect(statuses(r)).toEqual(["AI-1 starts_now", "AI-2 skipped"]);
    expect(r.items[1]!.reason).toBe("Its files overlap AI-1: Ticket 1, which would start first");
  });

  it("GivenAnotherTicketsFileLease_WhenDryRun_ThenSkippedNamingTheHolderAndItsPaths", () => {
    // AI-1002: the dry run checks leases as dispatch does, so it never says "starts now" wrongly.
    const holder = ticket(1, { stage: "ready_for_review", title: "Open PR" });
    const lease = {
      ticketId: "t1",
      ticketKey: "AI-1",
      paths: ["areas/2/x.ts"],
      takenAt: NOW.toISOString(),
    };
    const r = nextUp(
      input({ tickets: [holder, ticket(2), ticket(3)], facts: { ...facts, leases: [lease] } }),
    );
    expect(statuses(r)).toEqual(["AI-2 skipped", "AI-3 starts_now"]);
    expect(r.items[0]!.reason).toBe(
      "Its files overlap the file lease AI-1: Open PR holds on `areas/2/x.ts`, whose PR is open or build is running",
    );
  });

  it("GivenAWholeRepoLeaseOrProseTouches_WhenDryRun_ThenTheLeaseHoldsNothingBack", () => {
    const lease = { ticketId: "t9", ticketKey: "AI-9", paths: [], takenAt: NOW.toISOString() };
    const r = nextUp(
      input({
        tickets: [ticket(1), ticket(2, { touches: ["merge path"] })],
        facts: { ...facts, leases: [lease] },
      }),
    );
    expect(r.items[0]).toMatchObject({ ticketKey: "AI-1", status: "starts_now" });
    // AI-2's prose touches still wait for AI-1's build (ADR-0080), not for the lease.
    expect(r.items[1]!.reason).toBe("Its files overlap AI-1: Ticket 1, which would start first");
  });

  it("GivenAnOpenQuestion_WhenDryRun_ThenSkippedForTheDefinitionOfReady", () => {
    const r = nextUp(input({ tickets: [ticket(1)], openQuestions: new Map([["t1", 1]]) }));
    expect(r.items[0]!.reason).toBe("Ready checklist not met: 1 open question answered");
  });

  it("GivenNeedsYouAndAndysOwnWork_WhenDryRun_ThenEachSkippedWithWhy", () => {
    const r = nextUp(
      input({
        tickets: [
          ticket(1, { needsAttention: true }),
          ticket(2, { overrides: { assignee: "me" } }),
        ],
      }),
    );
    expect(r.items.map((i) => i.reason)).toEqual([
      "Waits on Andy (Needs-you)",
      "Assigned to Andy: he does it himself",
    ]);
  });

  it("GivenTheBuildRunCapReached_WhenDryRun_ThenSkippedForAndy", () => {
    const builds = Array.from({ length: MAX_BUILD_RUNS_PER_TICKET }, (_, i) =>
      run("t1", {
        id: `b${i}`,
        status: "failed",
        executor: { repo: "o/r", ref: "main", externalId: `x${i}` },
      }),
    );
    const r = nextUp(input({ tickets: [ticket(1)], ticketRuns: new Map([["t1", builds]]) }));
    expect(r.items[0]!.reason).toMatch(/^Build ran \d+ times without a merged change/);
  });

  it("GivenBuildsStoppedForPackages_WhenDryRun_ThenTheyDoNotCount", () => {
    const pullRequest = {
      number: 1,
      url: "https://github.com/o/r/pull/1",
      ticket: "AI-9",
      packages: [],
      goModules: [],
    };
    const builds = Array.from({ length: MAX_BUILD_RUNS_PER_TICKET }, (_, i) =>
      run("t1", {
        id: `b${i}`,
        status: "failed",
        executor: { repo: "o/r", ref: "main", externalId: `x${i}` },
        packagesRequest: { at: "2026-12-30T12:00:00.000Z", pullRequest, note: null },
      }),
    );
    const r = nextUp(input({ tickets: [ticket(1)], ticketRuns: new Map([["t1", builds]]) }));
    expect(r.items[0]!.reason).toBeNull();
  });

  it.each([
    [
      { autoBuild: false },
      facts,
      "Nothing starts on its own: auto-build is off, so Andy starts each build",
    ],
    [{ buildEnabled: false }, facts, "Nothing starts on its own: builds are off for this project"],
    [
      {},
      { ...facts, canDispatch: false },
      "Nothing starts on its own: GitHub isn't connected here",
    ],
    [{ paused: true }, facts, "Auto-build is paused"],
    [
      {},
      { ...facts, globalActive: MAX_ACTIVE_RUNS_GLOBAL },
      "Auto-build is at the global cap (8 agent tasks at once across projects, 4 until a run reports quota)",
    ],
    [{}, { ...facts, quotaLevel: "pause" as const }, "Auto-build is idle: quota is at the reserve"],
  ])("GivenDispatchHeld_WhenDryRun_ThenNothingStartsAndTheLineSaysWhy %#", (over, f, line) => {
    const r = nextUp(input({ project: { ...project, ...over }, facts: f, tickets: [ticket(1)] }));
    expect(statuses(r)).toEqual(["AI-1 next"]);
    expect(r.idle).toBe(line);
  });

  it("GivenTheProjectsDialFull_WhenDryRun_ThenNothingStartsAtTheDial", () => {
    const busy = [run("t8", { id: "a" }), run("t9", { id: "b", touches: ["x/**"] })];
    const r = nextUp(input({ tickets: [ticket(1)], activeRuns: busy }));
    expect(r.idle).toBe("Auto-build is at the project's dial (2 agent tasks at once)");
  });

  it("GivenPrsWaitingAtTheCap_WhenDryRun_ThenTheLineNamesThePrCap", () => {
    const review = Array.from({ length: MAX_PRS_WAITING_PER_PROJECT }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const ticketRuns = new Map(
      review.map((t) => [
        t.id,
        [
          run(t.id, {
            status: "succeeded",
            links: { pullRequest: `https://github.com/o/r/pull/${t.id.slice(1)}` },
            ...ANDYS,
          }),
        ],
      ]),
    );
    const r = nextUp(
      input({
        project: { ...project, runsAtOnce: 9 },
        tickets: [...review, ticket(1)],
        ticketRuns,
      }),
    );
    expect(r.idle).toBe("Auto-build is idle: 50 open PRs and tasks (50 wait for your merge)");
    expect(idleText("prs_waiting_cap", project)).toBe(
      "Auto-build is idle: PRs waiting for your merge or the merge check, and agent tasks, fill the cap of 50",
    );
  });

  it("GivenACapOfAgentPrsOnlySomeWaitingOnAndy_WhenDryRun_ThenABuildWouldStart", () => {
    const review = Array.from({ length: MAX_PRS_WAITING_PER_PROJECT }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const ticketRuns = new Map(
      review.map((t, i) => [
        t.id,
        [
          run(t.id, {
            status: "succeeded",
            links: { pullRequest: `https://github.com/o/r/pull/${t.id.slice(1)}` },
            ...(i < 6 ? ANDYS : RED),
          }),
        ],
      ]),
    );
    const r = nextUp(
      input({
        project: { ...project, runsAtOnce: 9 },
        tickets: [...review, ticket(1)],
        ticketRuns,
      }),
    );
    expect(statuses(r)).toEqual(["AI-1 starts_now"]);
    expect(r.idleCap).toBeNull();
  });

  it("GivenPrWaits_WhenCapReached_ThenOnlyPrsWaitingOnAndyAreCounted", () => {
    const review = Array.from({ length: MAX_PRS_WAITING_PER_PROJECT + 3 }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const ticketRuns = new Map(
      review.map((t, i) => [
        t.id,
        [
          run(t.id, {
            status: "succeeded",
            links: { pullRequest: `https://github.com/o/r/pull/${t.id.slice(1)}` },
            ...(i < MAX_PRS_WAITING_PER_PROJECT ? ANDYS : RED),
          }),
        ],
      ]),
    );
    const r = nextUp(
      input({
        project: { ...project, runsAtOnce: 9 },
        tickets: [...review, ticket(1)],
        ticketRuns,
      }),
    );
    expect(r.idle).toBe("Auto-build is idle: 50 open PRs and tasks (50 wait for your merge)");
    expect(r.idleCap).toEqual({ prs: 50, yourMerge: 50, notJudged: 0, tasks: 0 });
  });

  it("GivenTasksRunningAndAWouldStartTicket_WhenCapReached_ThenOnlyRunningTasksAreCounted", () => {
    const review = Array.from({ length: MAX_PRS_WAITING_PER_PROJECT - 2 }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const ticketRuns = new Map(
      review.map((t) => [
        t.id,
        [
          run(t.id, {
            status: "succeeded",
            links: { pullRequest: "https://github.com/o/r/pull/1" },
            ...ANDYS,
          }),
        ],
      ]),
    );
    const r = nextUp(
      input({
        project: { ...project, runsAtOnce: 9 },
        tickets: [...review, ticket(1)],
        activeRuns: [run("t900", { status: "running" }), run("t901", { status: "running" })],
        ticketRuns,
      }),
    );
    expect(r.idleCap?.tasks).toBe(2);
    expect(r.idleCap?.yourMerge).toBe(review.length);
    expect(r.idleCap?.notJudged).toBe(0);
  });

  it("GivenPrsTheGateHasNotJudged_WhenCapReached_ThenTheyCountAndTheLineSaysSo", () => {
    const review = Array.from({ length: MAX_PRS_WAITING_PER_PROJECT }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const ticketRuns = new Map(
      review.map((t, i) => [
        t.id,
        [
          run(t.id, {
            status: "succeeded",
            links: { pullRequest: `https://github.com/o/r/pull/${t.id.slice(1)}` },
            ...(i < 4 ? ANDYS : { mergeVerdict: null, verdictReasons: [], gateReasons: [] }),
          }),
        ],
      ]),
    );
    const r = nextUp(
      input({
        project: { ...project, runsAtOnce: 9 },
        tickets: [...review, ticket(1)],
        ticketRuns,
      }),
    );
    expect(r.idleCap).toEqual({ prs: 50, yourMerge: 4, notJudged: 46, tasks: 0 });
    expect(r.idle).toBe(
      "Auto-build is idle: 50 open PRs and tasks (4 wait for your merge, 46 not yet judged by the merge check)",
    );
  });

  it("GivenNoReadyTicket_WhenDryRun_ThenTheLineSaysNothingIsInReady", () => {
    expect(nextUp(input()).idle).toBe("Nothing more starts: no ticket is in Ready");
  });

  it("GivenEveryReadyTicketSkipped_WhenDryRun_ThenTheLinePointsAtTheSkips", () => {
    const r = nextUp(input({ tickets: [ticket(1, { needsAttention: true })] }));
    expect(r.idle).toBe("Nothing starts: no Ready ticket can start now (see why each is skipped)");
  });

  it("GivenMoreReadyTicketsThanTheCap_WhenDryRun_ThenCutShortAndSaysSo", () => {
    const tickets = Array.from({ length: DIGEST_NEXT_UP_MAX + 3 }, (_, i) => ticket(i + 1));
    const r = nextUp(input({ tickets }));
    expect(r.items).toHaveLength(DIGEST_NEXT_UP_MAX);
    expect(r.truncated).toBe(true);
    expect(nextUp(input({ tickets: tickets.slice(0, 2) })).truncated).toBe(false);
  });

  it("GivenFrozenInputs_WhenDryRun_ThenNothingIsChanged", () => {
    const tickets = Object.freeze([Object.freeze(ticket(1)), Object.freeze(ticket(2))]);
    const activeRuns = Object.freeze([Object.freeze(run("t9", { touches: ["z/**"] }))]);
    const before = JSON.stringify({ tickets, activeRuns });
    nextUp(input({ tickets, activeRuns }));
    expect(JSON.stringify({ tickets, activeRuns })).toBe(before);
  });
});

describe("readySkip", () => {
  it("GivenASessionHoldsIt_WhenAsked_ThenSessionHeldAndTheTextSaysSo", () => {
    const t = ticket(1, { overrides: { assignee: "session" } });
    expect(readySkip(t, [t], project)).toBe("session_held");
    expect(readySkipText("session_held", t, project)).toBe("A session is building it");
  });

  it("GivenAChildOfAnEpicAssignedToAndy_WhenAsked_ThenAndysWork", () => {
    const epic = ticket(1, { type: "epic", overrides: { assignee: "me" } });
    const child = ticket(2, { parentId: "t1" });
    expect(readySkip(child, [epic, child], project)).toBe("andys_work");
  });

  it("GivenTouchesOnADeniedPath_WhenAsked_ThenDeniedPathsUnlessAndyPickedTheAgent", () => {
    const t = ticket(1, { touches: [".github/CODEOWNERS", "README.md"] });
    expect(readySkip(t, [t], project)).toBe("denied_paths");
    const picked = ticket(2, { touches: t.touches, overrides: { assignee: "agent" } });
    expect(readySkip(picked, [picked], project)).toBeNull();
  });

  it("GivenTouchesOnOwnerMergeAndProtectedFilesABuildMayEdit_WhenAsked_ThenItIsNotSkipped", () => {
    const t = ticket(1, {
      touches: [
        "platform/baseline/baseline.mjs",
        "platform/actions/e2e/action.yml",
        "template/.github/pull_request_template.md",
        "packages/domain/src/gate.ts",
      ],
    });
    expect(readySkip(t, [t], project)).toBeNull();
  });

  it("GivenADeniedPathTicket_WhenTheDryRunLists_ThenItIsSkippedNamingThePath", () => {
    const t = ticket(1, { touches: ["platform/executor/profile.json", "README.md"] });
    const item = nextUp(input({ tickets: [t] })).items[0]!;
    expect(item.status).toBe("skipped");
    expect(item.reason).toContain("platform/executor/profile.json");
    expect(item.reason).not.toContain("README.md");
  });

  it("GivenAPlainReadyTicket_WhenAsked_ThenNoSkip", () => {
    const t = ticket(1);
    expect(readySkip(t, [t], project)).toBeNull();
  });
});
