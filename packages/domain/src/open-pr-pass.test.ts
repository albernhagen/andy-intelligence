import {
  InMemoryWorkTracker,
  type HeadCheck,
  type NewTicket,
  type Project,
  type PullRequest,
  type QueuedCheck,
  type Repo,
  type RequiredCheck,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  OPEN_PR_PASS_BUDGET_MS,
  OPEN_PR_PASS_MAX_PRS,
  OpenPrPass,
  openPrKind,
  queueOpenPrProjectPass,
  hourlyWindow,
  rotated,
  triggeredOpenPrPassAt,
  type OpenPrPassDeps,
} from "./open-pr-pass";
import { TicketService } from "./tickets";

const REPO = "albernhagen/andy-intelligence";

const story: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
};

const pr = (number: number, headRef: string, extra: Partial<PullRequest> = {}): PullRequest => ({
  number,
  state: "open",
  draft: false,
  title: "something",
  bodyFirstLine: "",
  fromFork: false,
  intoDefaultBranch: true,
  headRef,
  headSha: `sha${number}`,
  baseRef: "main",
  url: `https://github.com/${REPO}/pull/${number}`,
  ...extra,
});

const run = (id: string) => ({ id }) as Run;

describe("openPrKind", () => {
  it("GivenBranches_WhenClassified_ThenAgentAndSessionPrsOnly", () => {
    expect(openPrKind(pr(1, "agent/AI-1/abc"))).toBe("agent");
    expect(openPrKind(pr(1, "claude/project-thread-x"))).toBe("session");
    expect(openPrKind(pr(1, "AI-1/fix-it"))).toBe("session");
    expect(openPrKind(pr(1, "dependabot/npm/x"))).toBeNull();
    expect(openPrKind(pr(1, "claude/x", { draft: true }))).toBeNull();
    expect(openPrKind(pr(1, "claude/x", { fromFork: true }))).toBeNull();
    expect(openPrKind(pr(1, "claude/x", { intoDefaultBranch: false }))).toBeNull();
    expect(openPrKind(pr(1, "claude/x", { state: "merged" }))).toBeNull();
  });
});

describe("hourlyWindow (AI-1491)", () => {
  it("GivenAListWithinTheSize_WhenAsked_ThenItsOrderStays", () => {
    expect(hourlyWindow([1, 2, 3], 7, 3)).toEqual([1, 2, 3]);
  });

  it("GivenALongerList_WhenHoursPass_ThenEachStartsTheNextWindowAndEveryItemComesFirstInTime", () => {
    const items = Array.from({ length: 40 }, (_, i) => i);
    expect(hourlyWindow(items, 0, 20)[0]).toBe(0);
    expect(hourlyWindow(items, 1, 20)[0]).toBe(20);
    // One lap later it starts one earlier, so a pass cut short doesn't repeat the same items.
    expect(hourlyWindow(items, 2, 20)[0]).toBe(39);
    const first = new Set(Array.from({ length: 80 }, (_, h) => hourlyWindow(items, h, 20)[0]));
    expect(first.size).toBe(40);
  });
});

describe("rotated", () => {
  it("GivenAnOffset_WhenRotated_ThenEachItemComesFirstInTurn", () => {
    expect(rotated([1, 2, 3], 0)).toEqual([1, 2, 3]);
    expect(rotated([1, 2, 3], 4)).toEqual([2, 3, 1]);
    expect(rotated([], 2)).toEqual([]);
  });
});

describe("triggeredOpenPrPassAt (AI-995)", () => {
  it("GivenATime_WhenATriggeredPassIsTimed_ThenTheWholeMinuteAtLeastAMinuteOut", () => {
    expect(triggeredOpenPrPassAt(new Date("2026-12-22T10:00:00Z"))).toBe(
      "2026-12-22T10:01:00.000Z",
    );
    expect(triggeredOpenPrPassAt(new Date("2026-12-22T10:00:01Z"))).toBe(
      "2026-12-22T10:02:00.000Z",
    );
  });
});

describe("queueOpenPrProjectPass (AI-995)", () => {
  const now = new Date("2026-12-22T10:00:20Z");

  it("GivenSeveralAppliedReposOfOneProject_WhenQueued_ThenOnePassPerProject", async () => {
    const scheduled: QueuedCheck[] = [];
    const queue = {
      scheduleCheck: vi.fn(async (c: QueuedCheck) => (scheduled.push(c), "scheduled" as const)),
    };
    expect(await queueOpenPrProjectPass(queue, ["web", "web", "medi"], now)).toEqual([
      "web",
      "medi",
    ]);
    expect(scheduled).toEqual([
      { kind: "open_pr_project", projectId: "web", at: "2026-12-22T10:02:00.000Z" },
      { kind: "open_pr_project", projectId: "medi", at: "2026-12-22T10:02:00.000Z" },
    ]);
  });

  it("GivenTheQueueFailsOrIsAbsent_WhenQueued_ThenItIsLoggedNotThrown", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const queue = { scheduleCheck: vi.fn(async () => Promise.reject(new Error("queue down"))) };
    expect(await queueOpenPrProjectPass(queue, ["web"], now)).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("not queued"));
    expect(await queueOpenPrProjectPass(null, ["web"], now)).toEqual([]);
    log.mockRestore();
  });
});

describe("OpenPrPass", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let project: Project;
  let github: Map<number, PullRequest>;
  let mainChecks: HeadCheck[];
  let limited: boolean;
  let gateResult: string;
  let offerResult: string;
  let deps: OpenPrPassDeps;
  let pass: OpenPrPass;

  const required: RequiredCheck[] = [{ name: "ci" } as RequiredCheck];

  beforeEach(async () => {
    clock = Date.parse("2026-12-20T01:00:00.000Z");
    tracker = new InMemoryWorkTracker(() => new Date((clock += 1000)));
    service = new TicketService(tracker);
    project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    project = await tracker.updateProject(project.id, { buildEnabled: true });
    github = new Map();
    mainChecks = [{ name: "ci", status: "completed", conclusion: "success" } as HeadCheck];
    limited = false;
    gateResult = "queued";
    offerResult = "queued";
    deps = {
      tracker,
      host: {
        getPullRequest: vi.fn(async (_r: string, n: number) => github.get(n) ?? null),
        getRepo: vi.fn(async () => ({ fullName: REPO, defaultBranch: "main" }) as Repo),
        branchSha: vi.fn(async () => "mainsha"),
        listRequiredChecks: vi.fn(async () => required),
        listHeadChecks: vi.fn(async () => ({ items: mainChecks, complete: true })),
      },
      gate: { recheck: vi.fn(async () => ({ result: gateResult })) },
      offerSessionPr: vi.fn(async () => offerResult),
      fixer: { sweep: vi.fn(async () => null) },
      syncer: { next: vi.fn(async () => null) },
      gitHubLimited: () => limited,
      now: () => new Date(clock),
    };
    pass = new OpenPrPass(deps);
  });

  /** A ticket in review whose latest link is an open PR on `headRef`. */
  async function linked(number: number, headRef: (key: string) => string, extra = {}) {
    let t = await service.create(project.id, story, "andy");
    t = await service.move(project.id, t.id, "ready_for_review", "andy", {
      force: true,
      reason: "setup",
    });
    const p = pr(number, headRef(t.key), extra);
    await tracker.linkPullRequest(project.id, t.id, { ...p, mergeSha: null }, "system");
    github.set(number, p);
    return t;
  }

  it("GivenAGreenAgentPrNoEventWoke_WhenPassed_ThenTheGateOffersItToTheQueue", async () => {
    const t = await linked(836, (k) => `agent/${k}/abc`);
    const result = await pass.hourlyPass(project.id);
    expect(deps.gate.recheck).toHaveBeenCalledWith(
      REPO,
      836,
      expect.objectContaining({ id: project.id }),
    );
    expect(result).toMatchObject({
      skipped: null,
      prs: [{ pr: 836, ticket: t.key, kind: "agent", actions: ["offered"] }],
    });
    expect(deps.fixer.sweep).toHaveBeenCalledOnce();
  });

  it("GivenTheLadder_WhenPassed_ThenItGetsTheOpenPrsByTicketAfterTheRepairs", async () => {
    const climb = vi.fn(
      async (_p: Project, _repo: string, _prs: ReadonlyMap<string, PullRequest>) =>
        [{ ticket: "x" }] as never,
    );
    pass = new OpenPrPass({ ...deps, ladder: { project: climb } });
    const t = await linked(836, (k) => `agent/${k}/abc`);
    const result = await pass.hourlyPass(project.id);
    expect(climb).toHaveBeenCalledOnce();
    const prs = climb.mock.calls[0]![2];
    expect(prs.get(t.key)?.number).toBe(836);
    expect(result!.ladderSteps).toBe(1);
  });

  it("GivenARedMain_WhenPassed_ThenTheLadderRunsNoStep", async () => {
    const climb = vi.fn(async () => []);
    pass = new OpenPrPass({ ...deps, ladder: { project: climb } });
    mainChecks = [{ name: "ci", status: "completed", conclusion: "failure" } as HeadCheck];
    await linked(836, (k) => `agent/${k}/abc`);
    await pass.hourlyPass(project.id);
    expect(climb).not.toHaveBeenCalled();
  });

  it("GivenACleanSessionPr_WhenPassed_ThenTheAutoOfferTakesIt", async () => {
    await linked(828, () => "claude/project-thread-abc");
    const result = await pass.hourlyPass(project.id);
    expect(deps.offerSessionPr).toHaveBeenCalledWith(expect.anything(), REPO, 828);
    expect(deps.gate.recheck).not.toHaveBeenCalled();
    expect(result!.prs[0]).toMatchObject({ kind: "session", actions: ["offered"] });
    // No agent PR: the fix sweep has nothing to look at.
    expect(deps.fixer.sweep).not.toHaveBeenCalled();
  });

  it("GivenARedAgentPr_WhenPassed_ThenTheFixSweepStartsAFix", async () => {
    gateResult = "assessed";
    deps.fixer.sweep = vi.fn(async () => run("fix-1"));
    await linked(900, (k) => `agent/${k}/abc`);
    const result = await pass.hourlyPass(project.id);
    expect(result).toMatchObject({ fixStarted: "fix-1", prs: [{ actions: ["judged"] }] });
  });

  it("GivenAConflictingPr_WhenPassed_ThenOneSyncTickRuns", async () => {
    deps.syncer.next = vi.fn(async () => run("sync-1"));
    gateResult = "assessed";
    await linked(901, (k) => `agent/${k}/abc`, { conflicts: true });
    await linked(902, () => "claude/thread-y", { conflicts: true });
    const result = await pass.hourlyPass(project.id);
    expect(deps.syncer.next).toHaveBeenCalledOnce();
    expect(result!.syncStarted).toBe("sync-1");
    expect(result!.prs.every((r) => r.actions.includes("conflict"))).toBe(true);
  });

  it("GivenNoConflict_WhenPassed_ThenNoSyncTick", async () => {
    await linked(903, (k) => `agent/${k}/abc`, { conflicts: false });
    await pass.hourlyPass(project.id);
    expect(deps.syncer.next).not.toHaveBeenCalled();
  });

  it("GivenARedDefaultBranch_WhenPassed_ThenNothingStarts", async () => {
    mainChecks = [{ name: "ci", status: "completed", conclusion: "failure" } as HeadCheck];
    await linked(904, (k) => `agent/${k}/abc`, { conflicts: true });
    const result = await pass.hourlyPass(project.id);
    expect(result!.skipped).toBe("main_red");
    expect(deps.gate.recheck).not.toHaveBeenCalled();
    expect(deps.fixer.sweep).not.toHaveBeenCalled();
    expect(deps.syncer.next).not.toHaveBeenCalled();
  });

  it.each([
    ["red", "failure", "main_red"],
    ["green, its re-run's result never recorded", "success", null],
  ])(
    "GivenMainIs_%s_WhenPassedWithNoPrOpen_ThenItsRoundIsLookedAt",
    async (_, conclusion, skipped) => {
      const look = vi.fn(async () => ({ state: null, released: false }));
      deps.queue = { rounds: { look }, advance: vi.fn() };
      mainChecks = [{ name: "ci", status: "completed", conclusion } as HeadCheck];
      expect(await pass.hourlyPass(project.id)).toMatchObject({ skipped, prs: [] });
      expect(look).toHaveBeenCalledExactlyOnceWith(REPO, project.id, "mainsha", true);
    },
  );

  it("GivenTheGitHubLimitGuard_WhenPassed_ThenNothingIsReadOrStarted", async () => {
    limited = true;
    await linked(905, (k) => `agent/${k}/abc`);
    const result = await pass.hourlyPass(project.id);
    expect(result!.skipped).toBe("github_limit");
    expect(deps.host.getPullRequest).not.toHaveBeenCalled();
  });

  it("GivenALowCallBudget_WhenALowPriorityProjectsHourlyPassRuns_ThenItWaits", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await linked(910, (k) => `agent/${k}/abc`);
    await tracker.updateProject(project.id, { dispatchPriority: "low" });
    deps.callBudget = () => ({ remaining: 1500, limit: 5000 });
    expect(await pass.hourlyPass(project.id)).toMatchObject({ skipped: "call_budget", prs: [] });
    expect(deps.host.getPullRequest).not.toHaveBeenCalled();
    expect(deps.fixer.sweep).not.toHaveBeenCalled();

    // AI-995: a project's own pass after a settings apply isn't delayed.
    expect((await pass.projectPass(project.id))?.skipped).toBeNull();

    // A normal-priority project runs at the same reading; no reading runs every project.
    await tracker.updateProject(project.id, { dispatchPriority: "normal" });
    expect((await pass.hourlyPass(project.id))!.skipped).toBeNull();
    await tracker.updateProject(project.id, { dispatchPriority: "low" });
    deps.callBudget = () => null;
    expect((await pass.hourlyPass(project.id))!.skipped).toBeNull();
    vi.restoreAllMocks();
  });

  it("GivenAVeryLowCallBudget_WhenPassed_ThenOnlyAHighPriorityProjectRuns", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await linked(911, (k) => `agent/${k}/abc`);
    deps.callBudget = () => ({ remaining: 1000, limit: 5000 });
    expect((await pass.hourlyPass(project.id))!.skipped).toBe("call_budget");
    await tracker.updateProject(project.id, { dispatchPriority: "high" });
    expect((await pass.hourlyPass(project.id))!.skipped).toBeNull();
    vi.restoreAllMocks();
  });

  it("GivenPausedOrBuildsOff_WhenPassed_ThenSkipped", async () => {
    await linked(906, (k) => `agent/${k}/abc`);
    await tracker.updateProject(project.id, { buildEnabled: false });
    expect((await pass.hourlyPass(project.id))!.skipped).toBe("builds_off");
    expect(deps.host.getPullRequest).not.toHaveBeenCalled();
  });

  it("GivenDraftsAndOtherBranches_WhenPassed_ThenSkippedWithNoAction", async () => {
    await linked(907, () => "claude/draft", { draft: true });
    await linked(908, () => "dependabot/npm/x");
    const result = await pass.hourlyPass(project.id);
    expect(result!.prs).toEqual([]);
    expect(deps.fixer.sweep).not.toHaveBeenCalled();
  });

  it("GivenAnUnownedPrsOwnerTicketInReview_WhenPassed_ThenItsPrIsNotRead", async () => {
    const t = await linked(909, () => "claude/no-ticket");
    await tracker.updateTicket(
      project.id,
      t.id,
      { fields: { title: "Unowned PR #909: opened by a Claude session" } },
      "system",
    );
    const result = await pass.hourlyPass(project.id);
    expect(result!.prs).toEqual([]);
    expect(deps.host.getPullRequest).not.toHaveBeenCalled();
  });

  it("GivenMorePrsThanTheCap_WhenPassed_ThenAtMostTheCapIsRead", async () => {
    for (let i = 0; i < OPEN_PR_PASS_MAX_PRS + 3; i++) {
      await linked(1000 + i, (k) => `agent/${k}/abc`);
    }
    const result = await pass.hourlyPass(project.id);
    expect(deps.host.getPullRequest).toHaveBeenCalledTimes(OPEN_PR_PASS_MAX_PRS);
    expect(result!.prs).toHaveLength(OPEN_PR_PASS_MAX_PRS);
  });

  it("GivenFiftyUntouchedPrs_WhenPassedHourly_ThenEachIsReadWithinThreeHours", async () => {
    // AI-1491: 50 PRs may wait for Andy; the read cap must not pick the same 20 every hour.
    for (let i = 0; i < 50; i++) await linked(1000 + i, (k) => `agent/${k}/abc`);
    const read = new Set<number>();
    for (let hour = 0; hour < 3; hour++) {
      const result = await pass.hourlyPass(project.id);
      expect(result!.prs).toHaveLength(OPEN_PR_PASS_MAX_PRS);
      for (const p of result!.prs) read.add(p.pr);
      clock += 60 * 60_000;
    }
    expect(read.size).toBe(50);
  });

  it("GivenOnePrFails_WhenPassed_ThenItIsRecordedAndTheRestGoOn", async () => {
    deps.gate.recheck = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ result: "queued" });
    await linked(910, (k) => `agent/${k}/abc`);
    await linked(911, (k) => `agent/${k}/abc`);
    const result = await pass.hourlyPass(project.id);
    expect(result!.prs.map((r) => r.actions).sort()).toEqual([["failed"], ["offered"]]);
  });

  it("GivenASlowGitHub_WhenTheJudgeTimeRunsOut_ThenItStopsJudgingButStillRepairs", async () => {
    // Each gate review takes 10 s: judging stops once 28 s are spent.
    deps.gate.recheck = vi.fn(async () => {
      clock += 10_000;
      return { result: "judged" };
    });
    for (let i = 0; i < 5; i++) await linked(1100 + i, (k) => `agent/${k}/abc`);
    const result = await pass.hourlyPass(project.id);
    expect(result).toMatchObject({ cutShort: true });
    expect(result!.prs).toHaveLength(3);
    expect(deps.fixer.sweep).toHaveBeenCalledOnce();
  });

  it("GivenTheWholeBudgetSpent_WhenARepairIsDue_ThenItIsNotStarted", async () => {
    deps.gate.recheck = vi.fn(async () => {
      clock += 15_000;
      return { result: "judged" };
    });
    deps.fixer.sweep = vi.fn(async () => {
      clock += 15_000;
      return null;
    });
    for (let i = 0; i < 3; i++)
      await linked(1110 + i, (k) => `agent/${k}/abc`, { conflicts: true });
    const result = await pass.hourlyPass(project.id);
    expect(OPEN_PR_PASS_BUDGET_MS).toBeLessThan(60_000);
    expect(deps.fixer.sweep).toHaveBeenCalledOnce();
    // 45 s spent after the fix sweep: past the 40 s budget, so no update-from-main tick.
    expect(deps.syncer.next).not.toHaveBeenCalled();
    expect(result!.cutShort).toBe(true);
  });

  it("GivenPassesAlwaysCutShort_WhenTheHourMoves_ThenTheNextPassStartsOnePrLater", async () => {
    deps.gate.recheck = vi.fn(async () => {
      clock += 30_000;
      return { result: "judged" };
    });
    for (let i = 0; i < 3; i++) await linked(1120 + i, (k) => `agent/${k}/abc`);
    const first = await pass.hourlyPass(project.id);
    clock += 60 * 60_000;
    const second = await pass.hourlyPass(project.id);
    const order = [1120, 1121, 1122];
    const at = order.indexOf(first!.prs[0]!.pr);
    expect(second!.prs[0]!.pr).toBe(order[(at + 1) % 3]);
  });

  it("GivenAProjectPass_WhenDelivered_ThenOnlyThatProjectIsJudgedAndSwept", async () => {
    // AI-995: a settings apply queued it; another project's PRs wait for the hourly pass.
    const other = await tracker.createProject({ name: "Web", key: "WEB", repos: ["a/web"] });
    gateResult = "assessed";
    deps.fixer.sweep = vi.fn(async () => run("fix-1"));
    await linked(123, (k) => `agent/${k}/abc`);
    const result = await pass.projectPass(project.id);
    expect(result).toMatchObject({
      projectId: project.id,
      skipped: null,
      fixStarted: "fix-1",
      prs: [{ pr: 123, actions: ["judged"] }],
    });
    expect(deps.fixer.sweep).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }));
    expect(deps.fixer.sweep).not.toHaveBeenCalledWith(expect.objectContaining({ id: other.id }));
  });

  it("GivenAProjectPassUnderTheLimitGuardOrPaused_WhenDelivered_ThenItIsSkipped", async () => {
    await linked(124, (k) => `agent/${k}/abc`);
    limited = true;
    expect((await pass.projectPass(project.id))!.skipped).toBe("github_limit");
    limited = false;
    await tracker.updateProject(project.id, { paused: true });
    expect((await pass.projectPass(project.id))!.skipped).toBe("paused");
    expect(deps.gate.recheck).not.toHaveBeenCalled();
  });

  it("GivenAPassForAGoneProjectOrAFailingRead_WhenDelivered_ThenNullNotThrown", async () => {
    expect(await pass.projectPass("gone")).toBeNull();
    expect(await pass.hourlyPass("gone")).toBeNull();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(tracker, "getProject").mockRejectedValueOnce(new Error("store down"));
    expect(await pass.projectPass(project.id)).toBeNull();
    log.mockRestore();
  });
});
