import {
  buildRun,
  type FileLease,
  type InFlightRun,
  type PrWait,
  type Project,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { IN_REVIEW_READS_MAX, InFlightViewReader, inFlightPrs } from "./in-flight-view";
import { MAX_PRS_WAITING_PER_PROJECT } from "./dispatch-caps";
import type { DispatchFacts } from "./next-up";

/** AI-902: Board → In flight and MCP `list_in_flight`. */

const NOW = new Date("2026-12-13T12:00:00.000Z");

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
    touches: [`areas/${n}/s*.ts`],
    overrides: {},
    parentId: null,
    milestoneId: null,
    updatedAt: NOW.toISOString(),
    ...over,
  }) as Ticket;

const task = (
  ticketKey: string,
  step: InFlightRun["step"],
  runId = `r-${ticketKey}`,
  status: InFlightRun["status"] = "running",
) =>
  ({
    runId,
    ticketKey,
    ticketTitle: null,
    step,
    status,
    branch: null,
    pullRequest: null,
    startedAt: NOW.toISOString(),
    touches: [],
    reservedAdr: null,
  }) satisfies InFlightRun;

const wait = (ticketKey: string, kind: PrWait["kind"], text: string): PrWait => ({
  projectId: "ai",
  ticketKey,
  prNumber: 7,
  prUrl: "https://github.com/albernhagen/andy-intelligence/pull/7",
  kind,
  text,
  inInbox: false,
  judgedAt: null,
});

describe("inFlightPrs", () => {
  const titles = new Map([["AI-1", "Show it"]]);

  it("GivenNoTaskOnThePr_WhenListed_ThenTheLineIsWhatItWaitsOn", () => {
    const [pr] = inFlightPrs([wait("AI-1", "checks_running", "checks running")], [], titles);
    expect(pr).toMatchObject({ ticketTitle: "Show it", task: null, line: "checks running" });
  });

  it("GivenAFixRunningOnFailedChecks_WhenListed_ThenTheLineSaysTheFixAndWhatItFixes", () => {
    const [pr] = inFlightPrs(
      [wait("AI-1", "checks_failed", "checks failed")],
      [task("AI-1", "fix", "r9")],
      titles,
    );
    expect(pr).toMatchObject({
      kind: "checks_failed",
      task: { runId: "r9", step: "fix", status: "running" },
      line: "fix running (checks failed)",
    });
  });

  it("GivenAFixWhoseJobIsQueuedOnGitHub_WhenListed_ThenItWaitsForARunner", () => {
    const fix = { ...task("AI-1", "fix", "r9"), runnerWaitSince: "2026-12-31T14:04:51.000Z" };
    const [pr] = inFlightPrs([wait("AI-1", "checks_failed", "checks failed")], [fix], titles);
    expect(pr).toMatchObject({
      task: { runId: "r9", status: "queued" },
      line: "fix waiting for a GitHub runner (checks failed)",
    });
  });

  it("GivenAQueuedFix_WhenListed_ThenTheLineSaysQueuedNotRunning", () => {
    const [pr] = inFlightPrs(
      [wait("AI-1", "review_finding", "a review finding is open")],
      [task("AI-1", "fix", "r9", "queued")],
      titles,
    );
    expect(pr).toMatchObject({
      task: { status: "queued" },
      line: "fix queued (a review finding is open)",
    });
  });

  it("GivenAnUpdateFromMainRunning_WhenListed_ThenTheLineSaysSo", () => {
    const [pr] = inFlightPrs(
      [wait("AI-1", "sync", "conflicts with main: needs an update from main")],
      [task("AI-1", "sync")],
      titles,
    );
    expect(pr?.line).toBe("updating from main");
  });

  it("GivenAnotherTicketsTaskOrABuild_WhenListed_ThenThePrKeepsItsOwnWait", () => {
    const [pr] = inFlightPrs(
      [wait("AI-1", "review_finding", "a review finding is open")],
      [task("AI-2", "fix"), task("AI-1", "build")],
      titles,
    );
    expect(pr).toMatchObject({ task: null, line: "a review finding is open" });
  });
});

describe("InFlightViewReader", () => {
  const project = {
    id: "ai",
    key: "AI",
    autoBuild: true,
    buildEnabled: true,
    paused: false,
    runsAtOnce: 2,
    defaultWorker: "agent",
    autoBuildMaxSize: null,
    milestonesInOrder: false,
  } as unknown as Project;
  const facts: DispatchFacts = { canDispatch: true, globalActive: 0, quotaLevel: "ok" };

  function reader(
    tickets: Ticket[],
    over: {
      dispatch?: boolean;
      factsFail?: boolean;
      runsOf?: (ticketId: string) => Run[];
      leases?: FileLease[] | "fail";
      waits?: PrWait[];
    } = {},
  ) {
    const tracker = {
      getProject: vi.fn(),
      listProjects: vi.fn(() => Promise.resolve([project])),
      listQuestions: vi.fn(() => Promise.resolve([])),
      listTickets: vi.fn(() => Promise.resolve(tickets)),
    };
    const runStore = {
      listActive: vi.fn(() => Promise.resolve([] as Run[])),
      listForTicket: vi.fn((_p: string, id: string) => Promise.resolve(over.runsOf?.(id) ?? [])),
    };
    const runs = {
      inFlight: vi.fn(() => Promise.resolve([task("AI-1", "fix")])),
      heldLeases: vi.fn(() =>
        over.leases === "fail"
          ? Promise.reject(new Error("store down"))
          : Promise.resolve(over.leases ?? []),
      ),
    };
    const prWaits = {
      read: vi.fn(() =>
        Promise.resolve({
          waits: over.waits ?? [wait("AI-1", "checks_failed", "checks failed")],
          truncated: false,
        }),
      ),
    };
    const dispatch =
      over.dispatch === false
        ? null
        : {
            facts: vi.fn((_p: string, known: { leases?: readonly FileLease[] }) =>
              over.factsFail
                ? Promise.reject(new Error("quota down"))
                : Promise.resolve({ ...facts, leases: known.leases }),
            ),
          };
    const view = new InFlightViewReader(
      tracker,
      runStore,
      runs,
      prWaits,
      dispatch,
      null,
      { list: () => Promise.resolve(tickets) },
      () => NOW,
    );
    return { view, runStore };
  }

  const inReview = ticket(1, { stage: "ready_for_review", title: "Show it" });

  it("GivenTasksPrsAndReadyTickets_WhenRead_ThenAllThreeListsShow", async () => {
    const { view, runStore } = reader([inReview, ticket(2), ticket(3, { blockedBy: ["AI-1"] })]);
    const v = await view.read("ai");

    expect(v.tasks.map((t) => t.step)).toEqual(["fix"]);
    expect(v.prs).toMatchObject([{ ticketTitle: "Show it", line: "fix running (checks failed)" }]);
    expect(v.queue.map((q) => `${q.ticketKey} ${q.status}`)).toEqual([
      "AI-2 starts_now",
      "AI-3 skipped",
    ]);
    expect(v.queue[1]?.reason).toMatch(/^Blocked by AI-1: Show it/);
    expect(v.idle).toBeTruthy();
    // The Ready and in-review tickets' agent tasks are read, so the caps are checked.
    expect(runStore.listForTicket).toHaveBeenCalledTimes(3);
  });

  it("GivenAFileLease_WhenRead_ThenItIsListedAndTheTicketItHoldsBackNamesIt", async () => {
    // AI-1002: Dec 20, In flight said "starts now" while dispatch skipped every ticket on leases.
    const leases: FileLease[] = [
      {
        ticketId: "t1",
        ticketKey: "AI-1",
        paths: [ticket(2).touches[0]!],
        takenAt: NOW.toISOString(),
      },
      { ticketId: "t9", ticketKey: "AI-9", paths: [], takenAt: NOW.toISOString() },
    ];
    const { view } = reader([inReview, ticket(2), ticket(3)], { leases });
    const v = await view.read("ai");
    expect(v.leases).toEqual([
      {
        ticketKey: "AI-1",
        ticketTitle: "Show it",
        paths: leases[0]!.paths,
        takenAt: NOW.toISOString(),
        blocks: true,
      },
      { ticketKey: "AI-9", ticketTitle: "", paths: [], takenAt: NOW.toISOString(), blocks: false },
    ]);
    expect(v.queue.map((q) => `${q.ticketKey} ${q.status}`)).toEqual([
      "AI-2 skipped",
      "AI-3 starts_now",
    ]);
    expect(v.queue[0]?.reason).toMatch(/file lease AI-1: Show it holds/);
  });

  it("GivenLeasesUnreadable_WhenRead_ThenTheQueueSaysItCouldntBeRead", async () => {
    const { view } = reader([inReview, ticket(2)], { leases: "fail" });
    const v = await view.read("ai");
    expect(v.prs).toHaveLength(1);
    expect(v.leases).toEqual([]);
    expect(v.queue).toEqual([]);
    expect(v.queueTruncated).toBe(true);
    expect(v.idle).toBeNull();
  });

  it("GivenThePrsWaitingCapReached_WhenRead_ThenNothingStartsAndTheIdleLineSaysWhy", async () => {
    const reviews = Array.from({ length: MAX_PRS_WAITING_PER_PROJECT }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const built = (id: string): Run[] => [
      {
        ...buildRun(
          {
            projectId: "ai",
            ticketId: id,
            step: "build",
            route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
            tier: null,
          },
          `b-${id}`,
          NOW,
        ),
        status: "succeeded",
        links: { pullRequest: `https://github.com/a/b/pull/${id.slice(1)}` },
        // ADR-0461: only PRs waiting on Andy fill the cap.
        mergeVerdict: "wait",
        verdictReasons: ["mode_manual"],
      },
    ];
    const { view } = reader([...reviews, ticket(2)], {
      runsOf: (id) => (id === "t2" ? [] : built(id)),
    });
    const v = await view.read("ai");

    expect(v.queue.map((q) => `${q.ticketKey} ${q.status}`)).toEqual(["AI-2 next"]);
    expect(v.idle).toMatch(/open PRs and tasks/);
  });

  it("GivenThePrsWaitingOnAndyListedAfterTheReadCap_WhenRead_ThenTheyAreReadFirstAndTheCapHolds", async () => {
    const red = IN_REVIEW_READS_MAX;
    const reviews = Array.from({ length: red + MAX_PRS_WAITING_PER_PROJECT }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const andys = (i: number) => i >= red;
    const built = (id: string): Run[] => {
      const i = Number(id.slice(1)) - 100;
      return [
        {
          ...buildRun(
            {
              projectId: "ai",
              ticketId: id,
              step: "build",
              route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
              tier: null,
            },
            `b-${id}`,
            NOW,
          ),
          status: "succeeded",
          links: { pullRequest: `https://github.com/a/b/pull/${id.slice(1)}` },
          ...(andys(i)
            ? { mergeVerdict: "wait", verdictReasons: ["mode_manual"] }
            : {
                mergeVerdict: "wait",
                verdictReasons: ["gate_not_clean"],
                gateReasons: ["checks_failed"],
              }),
        },
      ];
    };
    const waits = reviews.map((t, i) =>
      wait(
        t.key,
        andys(i) ? "your_merge" : "checks_failed",
        andys(i) ? "your merge" : "checks failed",
      ),
    );
    const { view, runStore } = reader([...reviews, ticket(2)], {
      runsOf: (id) => (id === "t2" ? [] : built(id)),
      waits,
    });
    const v = await view.read("ai");

    expect(runStore.listForTicket).toHaveBeenCalledTimes(1 + IN_REVIEW_READS_MAX);
    expect(v.queue.map((q) => `${q.ticketKey} ${q.status}`)).toEqual(["AI-2 next"]);
    expect(v.idleCap).toMatchObject({ yourMerge: MAX_PRS_WAITING_PER_PROJECT, notJudged: 0 });
  });

  it("GivenMoreInReviewTicketsThanTheCap_WhenRead_ThenOnlyTheCapsAgentTasksAreRead", async () => {
    const reviews = Array.from({ length: IN_REVIEW_READS_MAX + 5 }, (_, i) =>
      ticket(100 + i, { stage: "ready_for_review" }),
    );
    const { view, runStore } = reader([...reviews, ticket(2)]);
    await view.read("ai");

    // One Ready ticket plus the capped in-review ones (ADR-0191).
    expect(runStore.listForTicket).toHaveBeenCalledTimes(1 + IN_REVIEW_READS_MAX);
    // AI-1491: the cap reads only builds; the Ready ticket's build limit reads every task.
    expect(IN_REVIEW_READS_MAX).toBe(60);
    expect(runStore.listForTicket).toHaveBeenCalledWith("ai", "t100", "build");
    expect(runStore.listForTicket).toHaveBeenCalledWith("ai", "t2", undefined);
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    const { view } = reader([]);
    await expect(view.read("nope")).rejects.toThrow(/not found/);
  });

  it("GivenDispatchFactsUnreadable_WhenRead_ThenTasksAndPrsStillShowAndTheQueueSaysSo", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { view } = reader([inReview, ticket(2)], { factsFail: true });
    const v = await view.read("ai");

    expect(v.tasks).toHaveLength(1);
    expect(v.prs).toHaveLength(1);
    expect(v).toMatchObject({ queue: [], queueTruncated: true, idle: null });
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("GivenNoDispatch_WhenRead_ThenTheQueueIsEmpty", async () => {
    const { view } = reader([ticket(2)], { dispatch: false });
    expect(await view.read("ai")).toMatchObject({ queue: [], queueTruncated: true, idle: null });
  });
});
