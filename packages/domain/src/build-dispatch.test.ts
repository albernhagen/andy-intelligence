import {
  FILE_LEASES_MAX,
  InMemoryCodeHost,
  InMemoryFileLeaseStore,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type Executor,
  type NewTicket,
  type QuotaStore,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdrNumbers } from "./adr-numbers";
import { BuildDispatcher } from "./build-dispatch";
import { MAX_BUILD_RUNS_PER_TICKET, branchFor } from "./builds";
import { MAX_ACTIVE_RUNS_QUOTA_UNKNOWN, MAX_PRS_WAITING_PER_PROJECT } from "./dispatch-caps";
import { wakeAfterRunEnd } from "./dispatch-order";
import { FileLeases } from "./file-leases";
import { flagFixCap } from "./fix-cap-flag";
import { FRESH_BUILD_PREFIX } from "./fresh-build-marks";
import { ProjectService } from "./projects";
import { RunService, type RunResult } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";
import { TicketService } from "./tickets";

/** The owner as owner-only rules take them (AI-19). */
const OWNER = { actor: "andy", email: "andy@example.com" };

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

/** A ticket that meets the Definition of Ready; its touches are its own area (no overlaps). */
const ready = (title: string, extra: Partial<NewTicket> = {}): NewTicket => ({
  type: "feature",
  title,
  body: "Andy can't see his tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
  size: "S",
  sizeReason: "one screen",
  touches: [`areas/${title.replaceAll(" ", "-")}/**`],
  ...extra,
});

describe("BuildDispatcher", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  function wire(
    executor: Executor | null = new WorkflowExecutor(host),
    quota: QuotaStore | null = null,
  ) {
    const runs: RunService = new RunService(
      tracker,
      runStore,
      executor,
      now,
      null,
      async (p) => {
        await dispatcher.next(p);
      },
      host,
    );
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, quota);
    const next = (p: string) => dispatcher.next(p);
    return {
      runs,
      dispatcher,
      tickets: new TicketService(tracker, runs, next),
      projects: new ProjectService(tracker, null, next),
    };
  }

  const builds = async (ticketId: string) =>
    (await runStore.listForTicket(projectId, ticketId)).filter((r) => r.step === "build");
  const inReady = async (title: string, extra: Partial<NewTicket> = {}) => {
    const t = await tracker.createTicket(projectId, ready(title, extra), "andy");
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };
  const succeed = (runs: RunService, run: Run, extra: Partial<RunResult> = {}) =>
    runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
      ...extra,
    });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-11-05T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    host = new InMemoryCodeHost([REPO]);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, {
      autoRefine: false,
      autoBuild: true,
      buildEnabled: true,
    });
  });

  it("GivenAutoBuildOff_WhenATicketReachesReady_ThenNoBuildStarts", async () => {
    await tracker.updateProject(projectId, { autoBuild: false });
    const { tickets } = wire();
    const t = await tracker.createTicket(projectId, ready("Board"), "andy");
    await tickets.move(projectId, t.id, "ready", "andy");
    expect(await builds(t.id)).toEqual([]);
  });

  it("GivenAutoBuildOn_WhenATicketReachesReady_ThenItsBuildStartsAndTheTicketIsInProgress", async () => {
    const { tickets } = wire();
    const t = await tracker.createTicket(projectId, ready("Board"), "andy");
    await tickets.move(projectId, t.id, "ready", "andy");
    const [run] = await builds(t.id);
    expect(run).toMatchObject({ step: "build", status: "queued", tier: "fast" });
    expect(run!.route.model).toBe("sonnet");
    expect((await tracker.getTicket(projectId, t.id))!.stage).toBe("in_progress");
  });

  it("GivenAProjectAndTicketStoredWithExecutorLocal_WhenNext_ThenItsBuildStartsOnActions", async () => {
    // AI-767: the Runs on setting is gone; picks stored before it never route a task elsewhere.
    const { dispatcher } = wire();
    const read = tracker.getProject.bind(tracker);
    vi.spyOn(tracker, "getProject").mockImplementation(async (id) => {
      const project = await read(id);
      return project && ({ ...project, executor: "local" } as typeof project);
    });
    const t = await inReady("Board");
    await tracker.updateTicket(
      projectId,
      t.id,
      { fields: { overrides: { executor: "local" } } } as never,
      "andy",
    );
    await dispatcher.next(projectId);
    const [run] = await builds(t.id);
    expect(run).toMatchObject({ step: "build" });
    expect(run!.executor).not.toBeNull();
  });

  it("GivenSeveralReadyTickets_WhenNext_ThenTheTopOfTheOrderStartsFirst", async () => {
    await tracker.updateProject(projectId, { runsAtOnce: 1 });
    const { dispatcher } = wire();
    const first = await inReady("First");
    const second = await inReady("Second");
    // Andy moves Second to the top (rank is the order, ADR-0058).
    await tracker.updateTicket(projectId, second.id, { fields: { rank: "0000000000" } }, "andy");
    const run = await dispatcher.next(projectId);
    expect(run?.ticketId).toBe(second.id);
    expect(await builds(first.id)).toEqual([]);
  });

  it("GivenATopTicketBlockedByAnUnfinishedTicket_WhenNext_ThenTheNextTicketStarts", async () => {
    const { dispatcher } = wire();
    const blocker = await tracker.createTicket(projectId, ready("Blocker"), "andy");
    const blocked = await inReady("Blocked", { blockedBy: [blocker.key] });
    const free = await inReady("Free");
    const run = await dispatcher.next(projectId);
    expect(run?.ticketId).toBe(free.id);
    expect(await builds(blocked.id)).toEqual([]);
  });

  it("GivenABlockerThatIsDone_WhenNext_ThenTheBlockedTicketStarts", async () => {
    const { dispatcher } = wire();
    const blocker = await tracker.createTicket(projectId, ready("Blocker"), "andy");
    await tracker.updateTicket(
      projectId,
      blocker.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    const blocked = await inReady("Blocked", { blockedBy: [blocker.key] });
    expect((await dispatcher.next(projectId))?.ticketId).toBe(blocked.id);
  });

  it("GivenABlockerInAnotherProject_WhenItReachesDone_ThenTheBlockedProjectIsWokenAndTheTicketStarts", async () => {
    const { dispatcher, tickets } = wire();
    const ops = await tracker.createProject({ name: "Ops", key: "OPS", repos: [] });
    const blocker = await tracker.createTicket(ops.id, ready("Ops"), "andy");
    await tracker.updateTicket(
      ops.id,
      blocker.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const blocked = await inReady("Blocked", { blockedBy: [blocker.key] });

    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await builds(blocked.id)).toEqual([]);

    await tickets.followPullRequest(ops.id, blocker.id, "done", "PR merged");
    const [run] = await builds(blocked.id);
    expect(run).toMatchObject({ step: "build" });
  });

  it("GivenABlockerInTheSameProject_WhenItsPrMerges_ThenTheBlockedTicketStarts", async () => {
    // AI-679: MEDI-12's merge reached Done and nothing woke MEDI's own dispatcher.
    const { dispatcher, tickets } = wire();
    const blocker = await tracker.createTicket(projectId, ready("Blocker"), "andy");
    await tracker.updateTicket(
      projectId,
      blocker.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const blocked = await inReady("Blocked", { blockedBy: [blocker.key] });
    expect(await dispatcher.next(projectId)).toBeNull();

    await tickets.followPullRequest(projectId, blocker.id, "done", "PR merged");
    const [run] = await builds(blocked.id);
    expect(run).toMatchObject({ step: "build" });
  });

  it("GivenOneOfTwoBlockersInOtherProjectsIsDone_WhenWoken_ThenTheTicketStillWaits", async () => {
    const { tickets } = wire();
    const ops = await tracker.createProject({ name: "Ops", key: "OPS", repos: [] });
    const web = await tracker.createProject({ name: "Web", key: "WEB", repos: [] });
    const first = await tracker.createTicket(ops.id, ready("Ops"), "andy");
    const second = await tracker.createTicket(web.id, ready("Web"), "andy");
    const blocked = await inReady("Blocked", { blockedBy: [first.key, second.key] });

    await tickets.move(ops.id, first.id, "done", "andy", { force: true });
    expect(await builds(blocked.id)).toEqual([]);
  });

  it("GivenARunInFlight_WhenNext_ThenNothingStartsUntilItEnds", async () => {
    const { dispatcher, runs } = wire();
    const a = await inReady("A");
    const b = await inReady("B");
    const first = (await dispatcher.next(projectId))!;
    expect(await dispatcher.next(projectId)).toBeNull();
    await runs.context(first.id, first.executor!);
    await succeed(runs, first, {
      branch: branchFor("AI-1", first.id),
      pullRequest: `${REPO.url}/pull/7`,
    });
    // The report ended the run, so the next Ready ticket started on its own.
    expect(first.ticketId).toBe(a.id);
    expect(await builds(b.id)).toHaveLength(1);
  });

  it("GivenFlaggedOrArchivedReadyTickets_WhenNext_ThenTheyAreSkipped", async () => {
    const { dispatcher } = wire();
    const flagged = await inReady("Flagged");
    await tracker.updateTicket(projectId, flagged.id, { fields: { needsAttention: true } }, "andy");
    expect(await dispatcher.next(projectId)).toBeNull();
  });

  it("GivenAnEpicAtTheTopOfReady_WhenNext_ThenItIsSkippedAndTheNextTicketStarts", async () => {
    const { dispatcher } = wire();
    const epic = await inReady("Milestone", {
      type: "epic",
      acceptanceCriteria: [],
      size: null,
      sizeReason: null,
    });
    const story = await inReady("Story");
    expect((await dispatcher.next(projectId))?.ticketId).toBe(story.id);
    expect(await builds(epic.id)).toEqual([]);
  });

  it("GivenATopTicketAssignedToAndy_WhenNext_ThenItIsSkippedAndTheNextTicketStarts", async () => {
    const { dispatcher } = wire();
    const mine = await inReady("Mine", { overrides: { assignee: "me" } });
    const story = await inReady("Story");
    expect((await dispatcher.next(projectId))?.ticketId).toBe(story.id);
    expect(await builds(mine.id)).toEqual([]);
  });

  it("GivenAnArchivedReadyTicket_WhenNext_ThenItIsSkipped", async () => {
    const { dispatcher } = wire();
    const t = await inReady("Archived");
    await tracker.updateTicket(projectId, t.id, { fields: { archived: true } }, "andy");
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await builds(t.id)).toEqual([]);
  });

  it("GivenACancelledTicket_WhenNext_ThenItIsNeverBuilt", async () => {
    const { dispatcher, tickets } = wire();
    const t = await inReady("Cancelled");
    await tracker.updateProject(projectId, { autoBuild: false });
    await tickets.cancel(projectId, t.id, "andy");
    await tracker.updateProject(projectId, { autoBuild: true });
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await builds(t.id)).toEqual([]);
  });

  const decision = async (p = projectId) => (await tracker.getProject(p))?.lastDispatch?.decision;

  /** A ticket in Ready for review; `agent`: a build run opened its PR, waiting on Andy. */
  const inReview = async (title: string, agent: boolean) => {
    const t = await tracker.createTicket(projectId, ready(title), "andy");
    await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    if (!agent) return;
    const run = await runStore.create({
      projectId,
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
    });
    await runStore.update(
      run.id,
      {
        status: "succeeded",
        endedAt: new Date(ms).toISOString(),
        links: { pullRequest: `https://github.com/${REPO.fullName}/pull/1` },
        // ADR-0461: the gate left it for Andy's merge, so it counts toward the PR cap.
        mergeVerdict: "wait",
        verdictReasons: ["mode_manual"],
      },
      ["queued"],
    );
  };

  it("GivenADialOfTwoAndThreeReadyTickets_WhenNext_ThenTheTopTwoStartAndTheDecisionIsTheCap", async () => {
    const { dispatcher } = wire();
    const [a, b, c] = [await inReady("A"), await inReady("B"), await inReady("C")];
    await dispatcher.next(projectId);
    expect(await builds(a.id)).toHaveLength(1);
    expect(await builds(b.id)).toHaveLength(1);
    expect(await builds(c.id)).toEqual([]);
    expect(await decision()).toBe("project_cap");
  });

  describe("largest auto-build size (AI-725)", () => {
    beforeEach(() => tracker.updateProject(projectId, { autoBuildMaxSize: "S" }));

    it("GivenALimitOfS_WhenAnMTicketIsOnTop_ThenTheSTicketBelowItStarts", async () => {
      const { dispatcher } = wire();
      const big = await inReady("Big", { size: "M", sizeReason: "two screens" });
      const small = await inReady("Small");
      expect((await dispatcher.next(projectId))?.ticketId).toBe(small.id);
      expect(await builds(big.id)).toEqual([]);
    });

    it("GivenALimitOfS_WhenOnlyMAndUnsizedTicketsWait_ThenNothingStartsAndTheDecisionIsSizeHeld", async () => {
      const { dispatcher } = wire();
      const big = await inReady("Big", { size: "L", sizeReason: "many screens" });
      const unsized = await inReady("Unsized", { size: null, sizeReason: null });
      expect(await dispatcher.next(projectId)).toBeNull();
      expect(await builds(big.id)).toEqual([]);
      expect(await builds(unsized.id)).toEqual([]);
      expect(await decision()).toBe("size_held");
    });

    it("GivenALimitOfM_WhenAnMTicketWaits_ThenItStarts", async () => {
      await tracker.updateProject(projectId, { autoBuildMaxSize: "M" });
      const { dispatcher } = wire();
      const mid = await inReady("Mid", { size: "M", sizeReason: "two screens" });
      expect((await dispatcher.next(projectId))?.ticketId).toBe(mid.id);
    });

    it("GivenNoLimit_WhenAnLTicketWaits_ThenItStarts", async () => {
      await tracker.updateProject(projectId, { autoBuildMaxSize: null });
      const { dispatcher } = wire();
      const big = await inReady("Big", { size: "L", sizeReason: "many screens" });
      expect((await dispatcher.next(projectId))?.ticketId).toBe(big.id);
    });
  });

  describe("conflict-aware dispatch (ADR-0080)", () => {
    // AI-1395: named files, since a `*.ts` glob over a folder no longer conflicts.
    const DOMAIN_FILES = ["packages/domain/src/runs.ts", "packages/domain/src/x.ts"];
    it("GivenTwoReadyTicketsWithOverlappingTouches_WhenNext_ThenOnlyTheFirstStartsAndTheNextDisjointOneDoes", async () => {
      const { dispatcher } = wire();
      const a = await inReady("A", { touches: DOMAIN_FILES });
      const b = await inReady("B", { touches: ["packages/domain/src/runs.ts"] });
      const c = await inReady("C", { touches: ["apps/web/**/s*.ts"] });
      await dispatcher.next(projectId);
      expect(await builds(a.id)).toHaveLength(1);
      expect(await builds(b.id)).toEqual([]);
      expect(await builds(c.id)).toHaveLength(1);
      expect((await builds(a.id))[0]!.touches).toEqual(DOMAIN_FILES);
    });

    it("GivenAFileLeaseOnAppsWebBoard_WhenNext_ThenATicketTouchingAppsWebWaitsAndTheNextDisjointOneStarts", async () => {
      // AI-847 (ADR-0307): a lease outlives its build until the ticket's PR merges or closes.
      const { dispatcher, runs } = wire();
      const leases = new FileLeases(new InMemoryFileLeaseStore(), now);
      runs.setFileLeases(leases);
      await leases.acquire(projectId, {
        ticketId: "other",
        ticketKey: "AI-9",
        paths: ["apps/web/board.tsx"],
      });
      const web = await inReady("Web", { touches: ["apps/web/b*.tsx"] });
      const api = await inReady("Api", { touches: ["apps/api/s*.ts"] });
      await dispatcher.next(projectId);
      expect(await builds(web.id)).toEqual([]);
      expect(await builds(api.id)).toHaveLength(1);
      expect((await leases.held(projectId)).map((l) => l.ticketKey)).toEqual(["AI-9", api.key]);

      await leases.release(projectId, "other");
      await dispatcher.next(projectId);
      expect(await builds(web.id)).toHaveLength(1);
    });

    it("GivenARedPrsLeaseReleasedByASpentFixCap_WhenNext_ThenAReadyTicketOnTheSamePathsStarts", async () => {
      // AI-1063: fix tasks and the fresh build are spent; the red PR stops holding paths.
      const { dispatcher, runs } = wire();
      const leases = new FileLeases(new InMemoryFileLeaseStore(), now);
      runs.setFileLeases(leases);
      const red = await tracker.createTicket(projectId, { title: "Red" }, "andy");
      const paths = ["apps/web/board.tsx"];
      await leases.acquire(projectId, { ticketId: red.id, ticketKey: red.key, paths });
      const web = await inReady("Web", { touches: ["apps/web/b*.tsx"] });
      await dispatcher.next(projectId);
      expect(await builds(web.id)).toEqual([]);

      await tracker.addComment(projectId, red.id, `${FRESH_BUILD_PREFIX} for PR #7's.`, "system");
      await flagFixCap(tracker, red, () => "checks fail.", { onCapFlagged: null, leases });
      await dispatcher.next(projectId);
      expect(await builds(web.id)).toHaveLength(1);
    });

    it("GivenTheProjectAtTheFileLeaseCap_WhenNext_ThenNoBuildRunIsCreatedAndTheTicketWaits", async () => {
      const { dispatcher, runs } = wire();
      const leases = new FileLeases(new InMemoryFileLeaseStore(), now);
      runs.setFileLeases(leases);
      for (let i = 0; i < FILE_LEASES_MAX; i++) {
        await leases.acquire(projectId, {
          ticketId: `other-${i}`,
          ticketKey: `AI-${1000 + i}`,
          paths: [`libs/lib-${i}`],
        });
      }
      const web = await inReady("Web", { touches: ["apps/web/b*.tsx"] });
      expect(await dispatcher.next(projectId)).toBeNull();
      // A refused lease would fail a build run that counts toward the ticket's build cap.
      expect(await builds(web.id)).toEqual([]);
      expect(await decision()).toBe("touches_overlap");
    });

    it("GivenOnlyTicketsOverlappingAFileLeaseWait_WhenNext_ThenTheDecisionIsTouchesOverlap", async () => {
      const { dispatcher, runs } = wire();
      const leases = new FileLeases(new InMemoryFileLeaseStore(), now);
      runs.setFileLeases(leases);
      await leases.acquire(projectId, {
        ticketId: "other",
        ticketKey: "AI-9",
        paths: ["apps/**/b*.tsx"],
      });
      await inReady("Web", { touches: ["apps/web/b*.tsx"] });
      expect(await dispatcher.next(projectId)).toBeNull();
      expect(await decision()).toBe("touches_overlap");
    });

    it("GivenLeasesOnTheWholeRepoAndKnownPaths_WhenTicketsWithProseTouchesWait_ThenOneStarts", async () => {
      // AI-1002 (ADR-0335): the Dec 20 stall. Open PRs held leases; Ready tickets had unknown touches
      // ("merge path"), which overlapped every lease, so nothing started for hours.
      const { dispatcher, runs } = wire();
      const leases = new FileLeases(new InMemoryFileLeaseStore(), now);
      runs.setFileLeases(leases);
      await leases.acquire(projectId, { ticketId: "a", ticketKey: "AI-8", paths: [] });
      await leases.acquire(projectId, { ticketId: "b", ticketKey: "AI-9", paths: ["docs/"] });
      const prose = await inReady("Prose", { touches: [] });
      const docs = await inReady("Docs", { touches: ["docs/features/x.md"] });
      await dispatcher.next(projectId);
      expect(await builds(prose.id)).toHaveLength(1);
      // Known paths still wait for an overlapping lease.
      expect(await builds(docs.id)).toEqual([]);
    });

    it("GivenOnlyOverlappingTicketsWait_WhenNext_ThenTheDecisionIsTouchesOverlap", async () => {
      const { dispatcher } = wire();
      await inReady("A", { touches: ["packages/domain/src/runs.ts", "packages/domain/src/x.ts"] });
      await dispatcher.next(projectId);
      const b = await inReady("B", { touches: ["packages/domain/src/x.ts"] });
      await dispatcher.next(projectId);
      expect(await builds(b.id)).toEqual([]);
      expect(await decision()).toBe("touches_overlap");
    });

    it("GivenATicketWithNoTouches_WhenARunIsInFlight_ThenItWaitsAndWhenNoneIs_ThenItStarts", async () => {
      const { dispatcher, runs } = wire();
      const a = await inReady("A");
      await dispatcher.next(projectId);
      const unknown = await inReady("Unknown", { touches: [] });
      await dispatcher.next(projectId);
      expect(await builds(unknown.id)).toEqual([]);
      await succeed(runs, (await builds(a.id))[0]!);
      expect(await builds(unknown.id)).toHaveLength(1);
    });

    it("GivenTheBlockingRunEnds_WhenItReports_ThenTheSkippedTicketStarts", async () => {
      const { dispatcher, runs } = wire();
      const a = await inReady("A", { touches: DOMAIN_FILES });
      await dispatcher.next(projectId);
      const b = await inReady("B", { touches: ["packages/domain/src/x.ts"] });
      await succeed(runs, (await builds(a.id))[0]!);
      expect(await builds(b.id)).toHaveLength(1);
    });

    it("GivenTwoConcurrentStartsOfOverlappingTickets_WhenBothAvoidOverlap_ThenOnlyTheOlderBuilds", async () => {
      const { runs } = wire();
      const a = await inReady("A", { touches: DOMAIN_FILES });
      const b = await inReady("B", { touches: ["packages/domain/src/runs.ts"] });
      const results = await Promise.allSettled([
        runs.start(projectId, a.id, "build", undefined, { avoidOverlap: true }),
        runs.start(projectId, b.id, "build", undefined, { avoidOverlap: true }),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect((await builds(b.id))[0]).toMatchObject({ status: "failed" });
      expect((await runs.inFlight(projectId)).map((r) => r.ticketKey)).toEqual([a.key]);
    });

    it("GivenABuildPastItsDeadline_WhenTheViewIsRead_ThenItIsLeftOutAsTheDispatcherIgnoresIt", async () => {
      const { dispatcher, runs } = wire();
      const late = await inReady("Late", { touches: DOMAIN_FILES });
      await dispatcher.next(projectId);
      expect((await runs.inFlight(projectId)).map((r) => r.ticketKey)).toEqual([late.key]);
      ms += 24 * 60 * 60_000; // past every step's deadline
      expect(await runs.inFlight(projectId)).toEqual([]);
      const next = await inReady("Next", { touches: ["packages/domain/src/x.ts"] });
      await dispatcher.next(projectId);
      expect(await builds(next.id)).toHaveLength(1);
    });

    it("GivenAdrFiles_WhenTwoBuildsStart_ThenEachReservesTheNextNumberAndThePromptSaysSo", async () => {
      host.files.set("docs/architecture/adr/0079-x.md", "x");
      host.files.set("docs/architecture/adr/0082-y.md", "y");
      const { dispatcher } = wire();
      const [a, b] = [await inReady("A"), await inReady("B")];
      await dispatcher.next(projectId);
      const [runA, runB] = [(await builds(a.id))[0]!, (await builds(b.id))[0]!];
      expect([runA.reservedAdr, runB.reservedAdr]).toEqual([83, 84]);
      expect(runA.prompt).toContain("Your ADR number, if you need one: ADR-0083");
      expect(runA.prompt).toContain(`risk IDs carry the ticket key: R-${a.key} `);
    });

    it("GivenASessionHoldsAnAdrNumber_WhenABuildStarts_ThenTheBuildSkipsIt", async () => {
      host.files.set("docs/architecture/adr/0082-y.md", "y");
      const { dispatcher } = wire();
      const held = await tracker.createTicket(projectId, { title: "Held" }, "system");
      const a = await inReady("A");
      const session = new AdrNumbers(tracker, host);
      expect(await session.reserveForTicket("user:andy", held.key)).toMatchObject({ number: 83 });
      await dispatcher.next(projectId);
      expect((await builds(a.id))[0]!.reservedAdr).toBe(84);
    });

    it("GivenNoAdrFiles_WhenABuildStarts_ThenNoNumberIsReserved", async () => {
      const { dispatcher } = wire();
      const a = await inReady("A");
      await dispatcher.next(projectId);
      const run = (await builds(a.id))[0]!;
      expect(run.reservedAdr).toBeNull();
      expect(run.prompt).toContain("No ADR number is reserved");
    });
  });

  it("GivenPaused_WhenNext_ThenNothingStartsAndPausedIsRecorded", async () => {
    await tracker.updateProject(projectId, { paused: true });
    const { dispatcher } = wire();
    const t = await inReady("A");
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await builds(t.id)).toEqual([]);
    expect(await decision()).toBe("paused");
  });

  it("GivenPaused_WhenAndyResumes_ThenTheWaitingTicketStarts", async () => {
    await tracker.updateProject(projectId, { paused: true });
    const { projects } = wire();
    const t = await inReady("A");
    await projects.update(projectId, { paused: false }, OWNER);
    expect(await builds(t.id)).toHaveLength(1);
    expect(await decision()).toBe("started");
  });

  it("GivenTheDialIsFull_WhenAndyRaisesIt_ThenTheNextTicketStarts", async () => {
    await tracker.updateProject(projectId, { runsAtOnce: 1 });
    const { dispatcher, projects } = wire();
    await inReady("A");
    const b = await inReady("B");
    await dispatcher.next(projectId);
    expect(await builds(b.id)).toEqual([]);
    await projects.update(projectId, { runsAtOnce: 2 }, OWNER);
    expect(await builds(b.id)).toHaveLength(1);
  });

  it("GivenAgentPrsWaitingAtTheCap_WhenNext_ThenNothingStartsAndTheReasonIsRecorded", async () => {
    const { dispatcher } = wire();
    for (let i = 0; i < MAX_PRS_WAITING_PER_PROJECT; i++) await inReview(`Built ${i}`, true);
    await inReady("Waiting");
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await decision()).toBe("prs_waiting_cap");
  });

  it("GivenPrsAndyOpenedHimself_WhenNext_ThenTheyDontCountTowardTheCap", async () => {
    const { dispatcher } = wire();
    for (let i = 0; i < MAX_PRS_WAITING_PER_PROJECT; i++) await inReview(`Own ${i}`, false);
    await inReady("Waiting");
    expect(await dispatcher.next(projectId)).not.toBeNull();
  });

  it("GivenAWaitingPrLeavesReview_WhenItMerges_ThenDispatchRunsAgain", async () => {
    const { tickets } = wire();
    for (let i = 0; i < MAX_PRS_WAITING_PER_PROJECT; i++) await inReview(`Built ${i}`, true);
    const waiting = await inReady("Waiting");
    const [first] = await tracker.listTickets(projectId, { stage: "ready_for_review" });
    await tickets.move(projectId, first!.id, "done", "andy");
    expect(await builds(waiting.id)).toHaveLength(1);
  });

  it("GivenQuotaAtThePauseLevel_WhenNext_ThenNothingStartsAndTheReserveIsRecorded", async () => {
    const quota = new InMemoryQuotaStore();
    await quota.save([
      {
        provider: "claude-sub",
        window: "5h",
        usedPct: 90,
        resetsAt: new Date(ms + 3_600_000).toISOString(),
        source: "test",
        takenAt: new Date(ms).toISOString(),
        confidence: "high",
      },
    ]);
    const { runs } = wire();
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, quota);
    await inReady("A");
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await decision()).toBe("quota_reserve");
  });

  it("GivenQuotaAt92AndAPauseLevelOf99_WhenNext_ThenNothingStartsAndCapIsLoggedAsQuotaReserve", async () => {
    const quota = new InMemoryQuotaStore();
    await quota.save([
      {
        provider: "claude-sub",
        window: "5h",
        usedPct: 92,
        resetsAt: new Date(ms + 3_600_000).toISOString(),
        source: "test",
        takenAt: new Date(ms).toISOString(),
        confidence: "high",
      },
    ]);
    const { runs } = wire();
    const real = runs.routingOf.bind(runs);
    vi.spyOn(runs, "routingOf").mockImplementation(async (id: string) => {
      const routing = await real(id);
      return {
        ...routing,
        providers: {
          ...routing.providers,
          "claude-sub": { ...routing.providers["claude-sub"], warnPct: 95, pausePct: 99 },
        },
      };
    });
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, quota);
    const ticket = await inReady("A");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await dispatcher.next(projectId)).toBeNull();
    const logged = log.mock.calls.join("\n");
    log.mockRestore();
    expect(logged).toContain("cap");
    expect(await builds(ticket.id)).toHaveLength(0);
    expect(await decision()).toBe("quota_reserve");
  });

  it("GivenTheBrakeReadFails_WhenNext_ThenNothingStartsAndTheErrorIsLogged", async () => {
    const quota = new InMemoryQuotaStore();
    const latest = quota.latest.bind(quota);
    let calls = 0;
    quota.latest = async (provider) => {
      // The level read before the brake succeeds; only the brake's own read fails.
      if (++calls > 1) throw new Error("quota read failed");
      return latest(provider);
    };
    const { runs } = wire();
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, quota);
    const ticket = await inReady("A");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(log.mock.calls.join("\n")).toContain("quota read failed");
    log.mockRestore();
    expect(await builds(ticket.id)).toHaveLength(0);
  });

  it("GivenAWarnLevelReading_WhenNext_ThenOneBuildStartsAndTheSecondWaitsOnQuotaWarn", async () => {
    const quota = new InMemoryQuotaStore();
    await quota.save([
      {
        provider: "claude-sub",
        window: "5h",
        usedPct: 75,
        resetsAt: new Date(ms + 3_600_000).toISOString(),
        source: "test",
        takenAt: new Date(ms).toISOString(),
        confidence: "high",
      },
    ]);
    const { runs } = wire();
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, quota);
    const a = await inReady("A");
    const b = await inReady("B");
    expect(await dispatcher.next(projectId)).not.toBeNull();
    expect(await builds(a.id)).toHaveLength(1);
    expect(await builds(b.id)).toHaveLength(0);
    expect(await decision()).toBe("quota_warn");

    // The run's end frees the slot: the waiter is woken and starts, still one at a time.
    const [first] = await runStore.listActive(projectId);
    await succeed(runs, first!);
    await dispatcher.next(projectId);
    expect(await builds(b.id)).toHaveLength(1);
    expect(await runStore.listActive(projectId)).toHaveLength(1);
  });

  it("GivenAPauseLevelReadingOverSixHoursOld_WhenNext_ThenDispatchStarts", async () => {
    const quota = new InMemoryQuotaStore();
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 99,
        resetsAt: new Date(ms + 6 * 86_400_000).toISOString(),
        source: "test",
        takenAt: new Date(ms - 7 * 3_600_000).toISOString(),
        confidence: "high",
      },
    ]);
    const { runs } = wire();
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, quota);
    await inReady("A");
    expect(await dispatcher.next(projectId)).not.toBeNull();
  });

  it("GivenTheSameIdleDecision_WhenNextRunsAgain_ThenItsTimeStaysWhenItBegan", async () => {
    await tracker.updateProject(projectId, { paused: true });
    const { dispatcher } = wire();
    await dispatcher.next(projectId);
    const first = (await tracker.getProject(projectId))!.lastDispatch;
    await dispatcher.next(projectId);
    expect((await tracker.getProject(projectId))!.lastDispatch).toEqual(first);
  });

  it("GivenNoReadyTicket_WhenNext_ThenNothingReadyIsRecorded", async () => {
    const { dispatcher } = wire();
    await dispatcher.next(projectId);
    expect(await decision()).toBe("nothing_ready");
  });

  it("GivenTheGlobalCapIsFull_WhenARunEndsElsewhere_ThenTheWaitingProjectStarts", async () => {
    // No quota reading: the cap across projects is the one for unknown quota (AI-722).
    await tracker.updateProject(projectId, { runsAtOnce: MAX_ACTIVE_RUNS_QUOTA_UNKNOWN });
    host = new InMemoryCodeHost([REPO, { ...REPO, fullName: "albernhagen/b" }]);
    const { dispatcher, runs } = wire();
    const started: Run[] = [];
    for (let i = 0; i < MAX_ACTIVE_RUNS_QUOTA_UNKNOWN; i++) await inReady(`A${i}`);
    await dispatcher.next(projectId);
    for (const r of await runStore.listActive(projectId)) started.push(r);
    expect(started).toHaveLength(MAX_ACTIVE_RUNS_QUOTA_UNKNOWN);

    const b = await tracker.createProject({ name: "B", key: "B", repos: ["albernhagen/b"] });
    await tracker.updateProject(b.id, { autoBuild: true, buildEnabled: true });
    const t = await tracker.createTicket(b.id, ready("B1"), "andy");
    await tracker.updateTicket(
      b.id,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    expect(await dispatcher.next(b.id)).toBeNull();
    expect(await decision(b.id)).toBe("global_cap");

    await succeed(runs, started[0]!);
    await dispatcher.wakeGlobalCapWaiters(projectId);
    expect(await runStore.listActive(b.id)).toHaveLength(1);
  });

  it("GivenAProjectIdleOnTheWarnCap_WhenARunEndsElsewhere_ThenTheRunEndPathWakesTheWaiterFirst", async () => {
    const quota = new InMemoryQuotaStore();
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 72,
        resetsAt: new Date(ms + 3 * 86_400_000).toISOString(),
        source: "test",
        takenAt: new Date(ms).toISOString(),
        confidence: "high",
      },
    ]);
    host = new InMemoryCodeHost([REPO, { ...REPO, fullName: "albernhagen/b" }]);
    const { runs } = wire();
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, quota);
    await inReady("A1");
    await dispatcher.next(projectId);
    const [running] = await runStore.listActive(projectId);

    const b = await tracker.createProject({ name: "B", key: "B", repos: ["albernhagen/b"] });
    await tracker.updateProject(b.id, { autoBuild: true, buildEnabled: true });
    const t = await tracker.createTicket(b.id, ready("B1"), "andy");
    await tracker.updateTicket(
      b.id,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    expect(await dispatcher.next(b.id)).toBeNull();
    expect(await decision(b.id)).toBe("quota_warn");

    // The production run-end path (apps/api/src/app.ts): wakeAfterRunEnd → dispatchNext.
    await succeed(runs, running!);
    await wakeAfterRunEnd({
      freedBy: projectId,
      listProjects: () => tracker.listProjects(),
      now,
      globalActive: async () => (await runs.activeCounts(projectId)).global,
      globalCap: () => runs.globalCapFor(projectId),
      dispatch: async (id, wakeWaiters) => {
        if (wakeWaiters) await dispatcher.wakeGlobalCapWaiters(id);
        await dispatcher.next(id);
      },
    });
    expect(await runStore.listActive(b.id)).toHaveLength(1);
    expect(await runStore.listActive(projectId)).toHaveLength(0);
  });

  it("GivenATicketAtItsBuildCap_WhenNext_ThenItIsFlaggedNotStarted", async () => {
    const { dispatcher } = wire();
    const t = await inReady("Capped");
    for (let i = 0; i < MAX_BUILD_RUNS_PER_TICKET; i++) {
      const run = await runStore.create({
        projectId,
        ticketId: t.id,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: "fast",
        deadline: null,
      });
      await runStore.update(
        run.id,
        { status: "failed", executor: { repo: REPO.fullName, ref: "r", externalId: `${i}` } },
        ["queued"],
      );
    }
    expect(await dispatcher.next(projectId)).toBeNull();
    expect((await tracker.getTicket(projectId, t.id))!.needsAttention).toBe(true);
  });

  it("GivenBuildsNotEnabled_WhenNext_ThenNothingStartsEvenWithAutoBuildOn", async () => {
    await tracker.updateProject(projectId, { buildEnabled: false });
    const { dispatcher } = wire();
    const t = await inReady("Board");
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await builds(t.id)).toEqual([]);
  });

  it("GivenBuildsNotEnabled_WhenAndyTurnsAutoBuildOn_ThenItIsRefused", async () => {
    await tracker.updateProject(projectId, { autoBuild: false, buildEnabled: false });
    const { projects } = wire();
    await expect(projects.update(projectId, { autoBuild: true }, OWNER)).rejects.toMatchObject({
      code: "not_buildable",
    });
  });

  it("GivenBuildsOn_WhenAndyTurnsThemOff_ThenWhoAndWhenAreRecordedAndAutoBuildGoesOffToo", async () => {
    const { projects } = wire();
    const off = await projects.update(projectId, { buildEnabled: false }, OWNER);
    expect(off).toMatchObject({
      buildEnabled: false,
      autoBuild: false,
      buildEnabledBy: "andy@example.com",
    });
    expect(off.buildEnabledAt).not.toBeNull();
  });

  it("GivenNoExecutor_WhenNext_ThenNothingStartsAndNothingThrows", async () => {
    const { dispatcher } = wire(null);
    await inReady("Board");
    expect(await dispatcher.next(projectId)).toBeNull();
  });

  it("GivenAWaitingReadyTicket_WhenAutoBuildIsTurnedOn_ThenItsBuildStarts", async () => {
    await tracker.updateProject(projectId, { autoBuild: false });
    const { projects } = wire();
    const t = await inReady("Board");
    await projects.update(projectId, { autoBuild: true }, OWNER);
    expect(await builds(t.id)).toHaveLength(1);
  });

  describe("epics (AI-848)", () => {
    const epic = () => tracker.createTicket(projectId, { title: "Epic", type: "epic" }, "andy");
    /** The wait reasons logged for the ticket, in order. */
    const waitReasons = (key: string) =>
      vi
        .mocked(console.log)
        .mock.calls.flatMap((c) => {
          try {
            return [
              JSON.parse(String(c[0])) as { message?: string; ticket?: string; reason?: string },
            ];
          } catch {
            return [];
          }
        })
        .filter((l) => l.message === "build waits" && l.ticket === key)
        .map((l) => l.reason);

    it("GivenThreeReadyTicketsAndEpicRunsAtOnce2_WhenNext_ThenTheTopTwoInBoardOrderStart", async () => {
      await tracker.updateProject(projectId, { runsAtOnce: 4, epicRunsAtOnce: 2 });
      const { dispatcher } = wire();
      const e = await epic();
      const a = await inReady("A", { parentId: e.id });
      const b = await inReady("B", { parentId: e.id });
      const c = await inReady("C", { parentId: e.id });
      // Board order is the priority: C moves to the top.
      await tracker.updateTicket(projectId, c.id, { fields: { rank: "0000000000" } }, "andy");

      await dispatcher.next(projectId);

      expect(await builds(c.id)).toHaveLength(1);
      expect(await builds(a.id)).toHaveLength(1);
      expect(await builds(b.id)).toEqual([]);
      expect(waitReasons(b.key)).toEqual(["epic_cap"]);
      expect(await decision()).toBe("started");
      // The next pass starts nothing: the epic's two are in flight.
      expect(await dispatcher.next(projectId)).toBeNull();
      expect(await decision()).toBe("epic_cap");
    });

    it("GivenTheDialBelowTheEpicLimit_WhenNext_ThenTheDialHolds", async () => {
      await tracker.updateProject(projectId, { runsAtOnce: 1, epicRunsAtOnce: 3 });
      const { dispatcher } = wire();
      const e = await epic();
      const a = await inReady("A", { parentId: e.id });
      const b = await inReady("B", { parentId: e.id });
      await dispatcher.next(projectId);
      expect(await builds(a.id)).toHaveLength(1);
      expect(await builds(b.id)).toEqual([]);
      expect(await decision()).toBe("project_cap");
    });

    it("GivenAnEpicAtItsLimit_WhenNext_ThenAReadyTicketOfAnotherEpicStarts", async () => {
      await tracker.updateProject(projectId, { runsAtOnce: 4, epicRunsAtOnce: 1 });
      const { dispatcher } = wire();
      const [e1, e2] = [await epic(), await epic()];
      const a = await inReady("A", { parentId: e1.id });
      const b = await inReady("B", { parentId: e1.id });
      const c = await inReady("C", { parentId: e2.id });
      await dispatcher.next(projectId);
      expect(await builds(a.id)).toHaveLength(1);
      expect(await builds(b.id)).toEqual([]);
      expect(await builds(c.id)).toHaveLength(1);
      expect(await decision()).toBe("started");
    });

    it("GivenABlockerNotMerged_WhenNext_ThenTheTicketWaitsWithReasonBlocker", async () => {
      const { dispatcher } = wire();
      const e = await epic();
      const blocker = await tracker.createTicket(
        projectId,
        ready("Blocker", { parentId: e.id }),
        "andy",
      );
      await tracker.updateTicket(
        projectId,
        blocker.id,
        { stage: { to: "ready_for_review", forced: true, reason: null } },
        "andy",
      );
      const blocked = await inReady("Blocked", { parentId: e.id, blockedBy: [blocker.key] });

      expect(await dispatcher.next(projectId)).toBeNull();
      expect(await builds(blocked.id)).toEqual([]);
      expect(waitReasons(blocked.key)).toEqual(["blocker"]);
    });

    it("GivenACycleInBlockedBy_WhenNext_ThenNoneInItStartsAndTheEpicIsFlaggedUntilItIsBroken", async () => {
      const { dispatcher } = wire();
      const e = await epic();
      const a = await inReady("A", { parentId: e.id });
      const b = await inReady("B", { parentId: e.id, blockedBy: [a.key] });
      await tracker.updateTicket(projectId, a.id, { fields: { blockedBy: [b.key] } }, "andy");
      const free = await inReady("Free", { parentId: e.id });

      await dispatcher.next(projectId);

      expect(await builds(a.id)).toEqual([]);
      expect(await builds(b.id)).toEqual([]);
      expect(await builds(free.id)).toHaveLength(1);
      expect(waitReasons(a.key)).toEqual(["blocker_cycle"]);
      const flagged = (await tracker.getTicket(projectId, e.id))!;
      expect(flagged.needsAttention).toBe(true);
      expect(flagged.needsYouReason).toMatchObject({ kind: "system", cause: "blocker_cycle" });

      // A second pass doesn't flag it again.
      const comment = vi.spyOn(tracker, "addComment");
      await dispatcher.next(projectId);
      expect(comment).not.toHaveBeenCalled();

      // Andy breaks the cycle: the flag clears; B still waits for A.
      await tracker.updateTicket(projectId, a.id, { fields: { blockedBy: [] } }, "andy");
      await dispatcher.next(projectId);
      expect((await tracker.getTicket(projectId, e.id))!.needsAttention).toBe(false);
      expect(await builds(a.id)).toHaveLength(1);
    });

    it("GivenACycleOfTicketsWithNoEpic_WhenNext_ThenEachReadyOneIsFlaggedUntilItIsBroken", async () => {
      const { dispatcher } = wire();
      const a = await inReady("A");
      const b = await inReady("B", { blockedBy: [a.key] });
      await tracker.updateTicket(projectId, a.id, { fields: { blockedBy: [b.key] } }, "andy");

      expect(await dispatcher.next(projectId)).toBeNull();

      for (const t of [a, b]) {
        const now = (await tracker.getTicket(projectId, t.id))!;
        expect(now.needsAttention).toBe(true);
        expect(now.needsYouReason).toMatchObject({ kind: "system", cause: "blocker_cycle" });
      }

      // Andy breaks the cycle: both flags clear, and A starts on the pass after.
      await tracker.updateTicket(projectId, a.id, { fields: { blockedBy: [] } }, "andy");
      await dispatcher.next(projectId);
      expect((await tracker.getTicket(projectId, a.id))!.needsAttention).toBe(false);
      expect((await tracker.getTicket(projectId, b.id))!.needsAttention).toBe(false);
      await dispatcher.next(projectId);
      expect(await builds(a.id)).toHaveLength(1);
      expect(await builds(b.id)).toEqual([]);
    });

    it("GivenAnEpicFlaggedForAnotherCause_WhenACycleForms_ThenTheCycleFlagFollowsOnceThatClears", async () => {
      const { dispatcher } = wire();
      const e = await epic();
      await tracker.updateTicket(
        projectId,
        e.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: {
              kind: "system",
              cause: "build_cap",
              note: "Build ran 3 times.",
              at: new Date().toISOString(),
            },
          },
        },
        "system",
      );
      const a = await inReady("A", { parentId: e.id });
      const b = await inReady("B", { parentId: e.id, blockedBy: [a.key] });
      await tracker.updateTicket(projectId, a.id, { fields: { blockedBy: [b.key] } }, "andy");

      await dispatcher.next(projectId);
      expect((await tracker.getTicket(projectId, e.id))!.needsYouReason).toMatchObject({
        cause: "build_cap",
      });
      expect(waitReasons(a.key)).toEqual(["blocker_cycle"]);

      // Andy settles the other flag: the next pass flags the cycle.
      await tracker.updateTicket(
        projectId,
        e.id,
        { fields: { needsAttention: false, needsYouReason: null } },
        "andy",
      );
      await dispatcher.next(projectId);
      expect((await tracker.getTicket(projectId, e.id))!.needsYouReason).toMatchObject({
        cause: "blocker_cycle",
      });
      expect(await builds(a.id)).toEqual([]);
    });

    it("GivenNestedEpics_WhenNext_ThenTheLimitCountsEachTicketsDirectEpic", async () => {
      await tracker.updateProject(projectId, { runsAtOnce: 4, epicRunsAtOnce: 1 });
      const { dispatcher } = wire();
      const top = await epic();
      const child = await tracker.createTicket(
        projectId,
        { title: "Child epic", type: "epic", parentId: top.id },
        "andy",
      );
      const a = await inReady("A", { parentId: top.id });
      const b = await inReady("B", { parentId: child.id });
      const c = await inReady("C", { parentId: child.id });

      await dispatcher.next(projectId);

      expect(await builds(a.id)).toHaveLength(1);
      expect(await builds(b.id)).toHaveLength(1);
      expect(await builds(c.id)).toEqual([]);
      expect(waitReasons(c.key)).toEqual(["epic_cap"]);
    });

    it("GivenTheCycleFlagWriteFails_WhenNext_ThenTheCycleWaitsAndAFreeTicketStillStarts", async () => {
      const { dispatcher } = wire();
      const e = await epic();
      const a = await inReady("A", { parentId: e.id });
      const b = await inReady("B", { parentId: e.id, blockedBy: [a.key] });
      await tracker.updateTicket(projectId, a.id, { fields: { blockedBy: [b.key] } }, "andy");
      const free = await inReady("Free", { parentId: e.id });
      vi.spyOn(tracker, "addComment").mockRejectedValueOnce(new Error("store down"));

      await dispatcher.next(projectId);

      expect(await builds(a.id)).toEqual([]);
      expect(await builds(free.id)).toHaveLength(1);
    });
  });
});
