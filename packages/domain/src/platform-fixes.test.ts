import { InMemoryWorkTracker, type Run, type Ticket } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIND_CAUSE_DAILY_CAP,
  GROUPED_FIX_DAILY_CAP,
  PLATFORM_FIX_DAILY_CAP,
  PlatformFixes,
  REUSED_FIX_COMMENT_CAP,
  findCauseTicket,
  findsCause,
  inertLine,
  isPlatformFix,
  platformFixTicket,
} from "./platform-fixes";
import { BUILDABLE_STAGES } from "./builds";
import { classifyFailure } from "./failure-cause";
import { NO_PULL_REQUEST_ERROR } from "./runs/shared";
import { needsYouReasonOf } from "./needs-you-reason";
import { readySkip } from "./next-up";
import { DomainError, TicketService } from "./tickets";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const CAP_LINE = "The change is 23178325 bytes; the cap is 5242880";

const failedRun = (projectId: string, ticketId: string, over: Partial<Run> = {}): Run =>
  ({
    id: "run-1",
    projectId,
    ticketId,
    step: "build",
    attempt: 1,
    links: { executorRun: "https://github.com/albernhagen/medi/actions/runs/1" },
    failure: { cause: "executor_limit", evidence: CAP_LINE, platform: true },
    ...over,
  }) as Run;

describe("platformFixTicket", () => {
  it("GivenAFailedRun_WhenBuilt_ThenABuildableBugQuotingTheEvidenceAsInertData", () => {
    const t = platformFixTicket({ key: "MEDI-12" }, "medi", {
      failure: {
        cause: "sandbox_blocked",
        evidence: "EACCES `rm -rf /` <script> [x](https://evil.example)",
        platform: true,
      },
      links: {},
    });
    expect(t).toMatchObject({ type: "bug", size: "S", overrides: { assignee: "agent" } });
    expect(t.title).toBe("Fix platform: sandbox blocked stopped MEDI-12's build");
    expect(t.body).toContain("> EACCES 'rm -rf /' 'script' 'x'(https://evil.example)");
    expect(t.body).toContain("Failed in project: medi");
    expect(t.body).not.toContain("Failed task log");
    expect(isPlatformFix({ title: t.title, body: t.body! })).toBe(true);
  });

  it("GivenALongLine_WhenMadeInert_ThenItIsCappedOnOneLine", () => {
    const line = inertLine(`a\n${"b".repeat(400)}`);
    expect(line.length).toBe(200);
    expect(line).not.toContain("\n");
  });
});

describe("PlatformFixes", () => {
  let tracker: InMemoryWorkTracker;
  let ai: string;
  let medi: string;
  let failed: Ticket;
  let start: ReturnType<typeof vi.fn>;
  let active: unknown[];
  let history: Run[];
  let service: TicketService;
  let fixes: PlatformFixes;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    ai = (await tracker.createProject({ name: "AI", key: "AI", repos: ["a/ai"] })).id;
    medi = (await tracker.createProject({ name: "MEDI", key: "MEDI", repos: ["a/medi"] })).id;
    await tracker.updateProject(ai, { buildEnabled: true });
    const t = await tracker.createTicket(
      medi,
      {
        title: "Add the API",
        type: "feature",
        acceptanceCriteria: ["The API shall answer"],
        size: "S",
        sizeReason: "small",
      },
      "system",
    );
    failed = await tracker.updateTicket(
      medi,
      t.id,
      {
        fields: { dorStatus: "met" },
        stage: { to: "in_progress", forced: true, reason: null },
      },
      "system",
    );
    start = vi.fn(async () => ({}));
    active = [];
    history = [];
    service = new TicketService(
      tracker,
      null,
      async () => {},
      () => NOW,
    );
    fixes = new PlatformFixes(
      tracker,
      () => service,
      { start, activeForTicket: async () => active } as never,
      { listForTicket: async () => history },
      ai,
      () => NOW,
    );
  });

  const fixTickets = async () => (await tracker.listTickets(ai)).filter(isPlatformFix);
  const reload = async (t: Ticket) => (await tracker.getTicket(t.projectId, t.id))!;

  it("GivenAPlatformFailure_WhenFailed_ThenOneReadyFixTicketStartsAndTheTicketWaitsUnflagged", async () => {
    const key = await fixes.failed(failedRun(medi, failed.id));
    const [fix] = await fixTickets();
    expect(key).toBe(fix!.key);
    expect(fix).toMatchObject({ stage: "ready", dorStatus: "met" });
    expect(start).toHaveBeenCalledWith(ai, fix!.id, "build");
    const held = await reload(failed);
    expect(held).toMatchObject({ stage: "ready", needsAttention: false, needsYouReason: null });
    expect(held.blockedBy).toEqual([fix!.key]);
    expect(JSON.stringify(await tracker.listEvents(medi, failed.id))).toContain(
      `Waiting on platform fix ${fix!.key}`,
    );
  });

  it("GivenAnOpenFixForTheSameSignature_WhenAnotherTicketFails_ThenItReusesItAndStartsNothing", async () => {
    await fixes.failed(failedRun(medi, failed.id));
    start.mockClear();
    const other = await tracker.createTicket(medi, { title: "Other" }, "system");
    const key = await fixes.failed(failedRun(medi, other.id, { id: "run-2" }));
    expect(await fixTickets()).toHaveLength(1);
    expect(key).toBe((await fixTickets())[0]!.key);
    expect(start).not.toHaveBeenCalled();
    expect((await reload(other)).blockedBy).toEqual([key]);
  });

  it("GivenANonPlatformFailure_WhenFailed_ThenNothingIsFiled", async () => {
    const run = failedRun(medi, failed.id, {
      failure: { cause: "sandbox_blocked", evidence: "EACCES", platform: false },
    });
    expect(await fixes.failed(run)).toBeNull();
    expect(await fixTickets()).toEqual([]);
  });

  describe("stalls (AI-988)", () => {
    const stall = {
      stage: "in_progress" as const,
      prNumber: null,
      idleSince: "2026-12-08T08:00:00.000Z",
      why: "its build was refused: MEDI-1 has 3 build tasks",
    };

    it("GivenAStall_WhenFiled_ThenAFixWithTheEvidenceStartsAndTheTicketWaitsOnIt", async () => {
      const key = await fixes.stalled(failed, stall);
      const [fix] = await fixTickets();
      expect(key).toBe(fix!.key);
      expect(fix!.title).toBe(`Fix platform: nothing moved ${failed.key} in In progress`);
      expect(fix!.body).toContain("> Stalled in In progress with no PR: its build was refused");
      expect(start).toHaveBeenCalledWith(ai, fix!.id, "build");
      const held = await reload(failed);
      expect(held).toMatchObject({ stage: "ready", blockedBy: [fix!.key] });
      expect(JSON.stringify(await tracker.listEvents(medi, failed.id))).toContain(
        "nothing moved this ticket since 2026-12-08T08:00:00.000Z",
      );
    });

    it("GivenAnOpenFixForTheSameStall_WhenAnotherTicketStalls_ThenItIsReused", async () => {
      await fixes.stalled(failed, stall);
      const other = await tracker.createTicket(medi, { title: "Other" }, "system");
      const key = await fixes.stalled(other, { ...stall, why: stall.why.replace("1", "2") });
      expect(await fixTickets()).toHaveLength(1);
      expect((await reload(other)).blockedBy).toEqual([key]);
    });

    it("GivenTheDailyCapIsReached_WhenAStallIsFiled_ThenNothingIsFiledOrCommented", async () => {
      for (let i = 0; i < PLATFORM_FIX_DAILY_CAP; i++) {
        const t = await tracker.createTicket(medi, { title: `T${i}` }, "system");
        await fixes.stalled(t, { ...stall, stage: "verifying", why: `reason ${"x".repeat(i)}` });
      }
      expect(await fixes.stalled(failed, stall)).toBeNull();
      expect(await fixTickets()).toHaveLength(PLATFORM_FIX_DAILY_CAP);
      expect((await reload(failed)).blockedBy).toEqual([]);
    });
  });

  describe("reported blockers (AI-669)", () => {
    const blocked = {
      cause: "sandbox_blocked" as const,
      evidence: "Sandbox network: proxy.golang.org: 403 from the proxy",
      platform: false,
      blocker: { kind: "sandbox_network" as const, detail: "proxy.golang.org: 403 from the proxy" },
    };
    const flag = async (t: Ticket, failure: Run["failure"]) =>
      tracker.updateTicket(
        medi,
        t.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: {
              kind: "task_failed",
              step: "build",
              runId: "run-0",
              reason: "failed",
              logUrl: null,
              at: NOW.toISOString(),
              failure,
            },
          },
        },
        "system",
      );

    it("GivenOneTicketsReportedBlocker_WhenFailed_ThenNothingIsFiled", async () => {
      expect(await fixes.failed(failedRun(medi, failed.id, { failure: blocked }))).toBeNull();
      expect(await fixTickets()).toEqual([]);
    });

    it("GivenAnotherTicketFlaggedWithTheSameBlocker_WhenFailed_ThenOneFixHoldsBoth", async () => {
      const first = await tracker.createTicket(medi, { title: "First" }, "system");
      await flag(first, blocked);
      const key = await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      const [fix] = await fixTickets();
      expect(key).toBe(fix!.key);
      expect(fix!.body).toContain("The blocker the build tasks of more than one ticket reported");
      // Agent words only (R-AI-669): the fix waits for Andy, nothing starts.
      expect(start).not.toHaveBeenCalled();
      // Flagged in Ready: the dispatcher skips it, and Start fix build passes the stage check.
      expect(fix).toMatchObject({ stage: "ready", needsAttention: true });
      expect(BUILDABLE_STAGES).toContain(fix!.stage);
      expect(readySkip(fix!, [fix!], (await tracker.getProject(ai))!)).toBe("needs_you");
      expect(fix!.needsYouReason).toMatchObject({ cause: "platform_fix" });
      for (const t of [failed, first]) {
        const held = await reload(t);
        expect(held).toMatchObject({ needsAttention: false, needsYouReason: null });
        expect(held.blockedBy).toEqual([fix!.key]);
      }
    });

    /** A second ticket in progress, flagged after a build `failure` decided. */
    const flaggedInProgress = async (failure: Run["failure"]) => {
      const t = await tracker.createTicket(medi, { title: "First" }, "system");
      await tracker.updateTicket(
        medi,
        t.id,
        { fields: {}, stage: { to: "in_progress", forced: true, reason: null } },
        "system",
      );
      return flag(t, failure);
    };
    const closeFix = async (to: "done" | "cancelled") => {
      const fix = (await fixTickets())[0]!;
      return tracker.updateTicket(
        ai,
        fix.id,
        { fields: {}, stage: { to, forced: true, reason: null } },
        "system",
      );
    };

    it("GivenAGroupedFix_WhenHeld_ThenEachTicketSaysTheAgentsReportedItNotThePlatform", async () => {
      const first = await flaggedInProgress(blocked);
      await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      const [fix] = await fixTickets();
      expect(fix!.body).toContain("reported the same blocker");
      expect(fix!.body).not.toContain("failed because of the platform");
      expect(JSON.stringify(await tracker.listEvents(medi, first.id))).toContain(
        "reported the same blocker",
      );
    });

    it("GivenAGroupedFixIsDone_WhenClosed_ThenBothHeldTicketsRestartOnce", async () => {
      const first = await flaggedInProgress(blocked);
      await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      history = [failedRun(medi, failed.id, { failure: blocked })];
      start.mockClear();
      await fixes.closed(await closeFix("done"));
      expect(start).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledWith(medi, failed.id, "build");
      expect(start).toHaveBeenCalledWith(medi, first.id, "build");
    });

    it("GivenALastBuildWithAnUngroupableBlocker_WhenTheFixIsDone_ThenItDoesntRestart", async () => {
      await flaggedInProgress(blocked);
      await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      history = [
        failedRun(medi, failed.id, {
          failure: {
            cause: "setup_failed",
            evidence: "Missing credential: GO_TOKEN",
            platform: false,
            blocker: { kind: "missing_credential", detail: "GO_TOKEN" },
          },
        }),
      ];
      start.mockClear();
      await fixes.closed(await closeFix("done"));
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenAGroupedFixIsCancelled_WhenClosed_ThenEveryHeldTicketIsHandedBackFlagged", async () => {
      const first = await flaggedInProgress(blocked);
      const key = await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      start.mockClear();
      await fixes.closed(await closeFix("cancelled"));
      for (const t of [failed, first]) {
        const back = await reload(t);
        expect(back.blockedBy).not.toContain(key);
        expect(back.needsYouReason).toMatchObject({ cause: "platform_restart" });
      }
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenAnExecutorFiledFixWithTheSameSignature_WhenALoneBlockerFails_ThenItDoesntJoinIt", async () => {
      const { blocker: _, ...executorWords } = blocked;
      await fixes.failed(
        failedRun(medi, failed.id, { failure: { ...executorWords, platform: true } }),
      );
      const other = await tracker.createTicket(medi, { title: "Other" }, "system");
      expect(
        await fixes.failed(failedRun(medi, other.id, { id: "run-2", failure: blocked })),
      ).toBeNull();
      expect((await reload(other)).blockedBy).toEqual([]);
    });

    it("GivenTheGroupedCapIsReached_WhenAnotherBlockerRepeats_ThenNothingMoreIsFiled", async () => {
      expect(GROUPED_FIX_DAILY_CAP).toBe(1);
      await flaggedInProgress(blocked);
      await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      const npm = {
        ...blocked,
        evidence: "Sandbox network: registry.npmjs.org refused",
        blocker: { kind: "sandbox_network" as const, detail: "registry.npmjs.org refused" },
      };
      await flaggedInProgress(npm);
      const third = await tracker.createTicket(medi, { title: "Third" }, "system");
      expect(
        await fixes.failed(failedRun(medi, third.id, { id: "run-3", failure: npm })),
      ).toBeNull();
      expect(await fixTickets()).toHaveLength(1);
    });

    it("GivenAGroupedFix_WhenTheExecutorProvesTheSameSignature_ThenItsOwnFixStarts", async () => {
      await flaggedInProgress(blocked);
      await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      start.mockClear();
      const { blocker: _, ...executorWords } = blocked;
      const other = await tracker.createTicket(medi, { title: "Other" }, "system");
      const key = await fixes.failed(
        failedRun(medi, other.id, { id: "run-4", failure: { ...executorWords, platform: true } }),
      );
      expect(await fixTickets()).toHaveLength(2);
      const started = (await fixTickets()).find((t) => t.key === key)!;
      expect(start).toHaveBeenCalledWith(ai, started.id, "build");
    });

    it("GivenAnotherTicketFlaggedWithADifferentBlocker_WhenFailed_ThenNothingIsFiled", async () => {
      const first = await tracker.createTicket(medi, { title: "First" }, "system");
      await flag(first, {
        ...blocked,
        evidence: "Sandbox network: registry.npmjs.org refused",
        blocker: { kind: "sandbox_network", detail: "registry.npmjs.org refused" },
      });
      expect(await fixes.failed(failedRun(medi, failed.id, { failure: blocked }))).toBeNull();
    });

    it("GivenAMissingCredentialRepeated_WhenFailed_ThenNothingIsFiled", async () => {
      const cred = {
        cause: "setup_failed" as const,
        evidence: "Missing credential: GO_TOKEN",
        platform: false,
        blocker: { kind: "missing_credential" as const, detail: "GO_TOKEN" },
      };
      const first = await tracker.createTicket(medi, { title: "First" }, "system");
      await flag(first, cred);
      expect(await fixes.failed(failedRun(medi, failed.id, { failure: cred }))).toBeNull();
    });

    it("GivenAnOpenFixForTheBlocker_WhenAnotherTicketReportsIt_ThenItWaitsOnThatFix", async () => {
      const first = await tracker.createTicket(medi, { title: "First" }, "system");
      await flag(first, blocked);
      const key = await fixes.failed(failedRun(medi, failed.id, { failure: blocked }));
      const third = await tracker.createTicket(medi, { title: "Third" }, "system");
      const again = await fixes.failed(
        failedRun(medi, third.id, { id: "run-3", failure: blocked }),
      );
      expect(again).toBe(key);
      expect(await fixTickets()).toHaveLength(1);
    });
  });

  it("GivenAFixTicketsOwnPlatformFailure_WhenFailed_ThenNoFixForTheFix", async () => {
    await fixes.failed(failedRun(medi, failed.id));
    const [fix] = await fixTickets();
    expect(await fixes.failed(failedRun(ai, fix!.id, { id: "run-3" }))).toBeNull();
    expect(await fixTickets()).toHaveLength(1);
  });

  it("GivenTheDailyCapIsReached_WhenFailed_ThenNothingIsFiledAndTheCallerFlags", async () => {
    for (let i = 0; i < PLATFORM_FIX_DAILY_CAP; i++) {
      const t = await tracker.createTicket(
        ai,
        platformFixTicket(failed, medi, {
          failure: {
            cause: "sandbox_blocked",
            evidence: `host ${"x".repeat(i + 1)}`,
            platform: true,
          },
          links: {},
        }),
        "system",
      );
      await tracker.updateTicket(
        ai,
        t.id,
        { fields: {}, stage: { to: "done", forced: true, reason: null } },
        "system",
      );
    }
    expect(await fixes.failed(failedRun(medi, failed.id))).toBeNull();
    expect(await fixTickets()).toHaveLength(PLATFORM_FIX_DAILY_CAP);
    expect(start).not.toHaveBeenCalled();
    expect(await reload(failed)).toMatchObject({ stage: "in_progress", blockedBy: [] });
    expect(JSON.stringify(await tracker.listEvents(medi, failed.id))).toContain(
      "no fix ticket was filed",
    );
  });

  it("GivenFailuresAtTheSameMoment_WhenFiledPastTheCap_ThenOnlyTheCapStaysOpen", async () => {
    const runs = [];
    for (let i = 0; i <= PLATFORM_FIX_DAILY_CAP; i++) {
      const t = await tracker.createTicket(medi, { title: `T${i}` }, "system");
      runs.push(
        failedRun(medi, t.id, {
          id: `run-${i}`,
          failure: {
            cause: "sandbox_blocked",
            evidence: `host ${"x".repeat(i + 1)}`,
            platform: true,
          },
        }),
      );
    }
    const keys = await Promise.all(runs.map((r) => fixes.failed(r)));
    const all = await fixTickets();
    const open = all.filter((t) => t.stage !== "cancelled");
    expect(all).toHaveLength(PLATFORM_FIX_DAILY_CAP + 1);
    expect(open).toHaveLength(PLATFORM_FIX_DAILY_CAP);
    const withdrawn = all.find((t) => t.stage === "cancelled")!;
    expect(withdrawn.archived).toBe(true);
    expect(keys.filter((k) => k === null)).toHaveLength(1);
    expect(keys).not.toContain(withdrawn.key);
    const loser = runs[keys.indexOf(null)]!;
    const left = (await tracker.getTicket(medi, loser.ticketId!))!;
    expect(left.blockedBy).toEqual([]);
    expect(JSON.stringify(await tracker.listEvents(medi, left.id))).toContain(
      "no fix ticket was filed",
    );
    expect(start).toHaveBeenCalledTimes(PLATFORM_FIX_DAILY_CAP);
  });

  it("GivenAFixReusedBeforeItIsWithdrawnPastTheCap_WhenWithdrawn_ThenItsWaiterIsHandedBack", async () => {
    const failure = (i: number) => ({
      cause: "sandbox_blocked" as const,
      evidence: `host ${"x".repeat(i + 1)}`,
      platform: true,
    });
    const runs: Run[] = [];
    for (let i = 0; i <= PLATFORM_FIX_DAILY_CAP; i++) {
      const t = await tracker.createTicket(medi, { title: `T${i}` }, "system");
      runs.push(failedRun(medi, t.id, { id: `run-${i}`, failure: failure(i) }));
    }
    // Each fix, right after it is created, is reused by a same-signature failure.
    const waiters = new Map<string, Ticket>();
    const create = service.create.bind(service);
    vi.spyOn(service, "create").mockImplementation(async (...args) => {
      const fix = await create(...args);
      const i = runs.findIndex((_, n) => fix.body.includes(`> ${failure(n).evidence}\n`));
      const w = await tracker.createTicket(medi, { title: `W${i}` }, "system");
      expect(
        await fixes.failed(failedRun(medi, w.id, { id: `run-w${i}`, failure: failure(i) })),
      ).toBe(fix.key);
      waiters.set(fix.key, w);
      return fix;
    });
    await Promise.all(runs.map((r) => fixes.failed(r)));
    const withdrawn = (await fixTickets()).find((t) => t.stage === "cancelled")!;
    expect(waiters.size).toBe(PLATFORM_FIX_DAILY_CAP + 1);
    for (const [key, w] of waiters) {
      const now = await reload(w);
      if (key === withdrawn.key) {
        expect(now.blockedBy).toEqual([]);
        expect(now.needsAttention).toBe(true);
      } else {
        expect(now.blockedBy).toEqual([key]);
        expect(now.needsAttention).toBe(false);
      }
    }
  });

  it("GivenAFixWithdrawnWhileReused_WhenTheWaiterIsHeld_ThenItIsHandedBack", async () => {
    const key = await fixes.failed(failedRun(medi, failed.id));
    const fix = (await fixTickets())[0]!;
    const w = await tracker.createTicket(medi, { title: "W" }, "system");
    // The withdrawal and its hand-back land between the reuse's search and its hold.
    const comment = tracker.addComment.bind(tracker);
    vi.spyOn(tracker, "addComment").mockImplementation(async (...args) => {
      const event = await comment(...args);
      if (args[1] === fix.id && args[2].endsWith("it waits on this fix too.")) {
        const cancelled = await tracker.updateTicket(
          ai,
          fix.id,
          {
            fields: { archived: true },
            stage: { to: "cancelled", forced: false, reason: "past the cap" },
          },
          "system",
        );
        await fixes.closed(cancelled);
      }
      return event;
    });
    expect(await fixes.failed(failedRun(medi, w.id, { id: "run-w" }))).toBe(key);
    const now = await reload(w);
    expect(now.blockedBy).toEqual([]);
    expect(now.needsAttention).toBe(true);
  });

  it("GivenManyTicketsWaitOnOneFix_WhenReused_ThenOnlyTheFirstWaitersAreNamedInComments", async () => {
    const key = await fixes.failed(failedRun(medi, failed.id));
    const fix = (await fixTickets())[0]!;
    const waiters = REUSED_FIX_COMMENT_CAP + 2;
    for (let i = 0; i < waiters; i++) {
      const t = await tracker.createTicket(medi, { title: `W${i}` }, "system");
      expect(await fixes.failed(failedRun(medi, t.id, { id: `run-w${i}` }))).toBe(key);
      expect((await reload(t)).blockedBy).toEqual([key]);
    }
    const named = (await tracker.listEvents(ai, fix.id)).filter(
      (e) => e.kind === "comment" && e.body?.includes("waits on this fix too"),
    );
    expect(named).toHaveLength(REUSED_FIX_COMMENT_CAP);
  });

  it("GivenAnotherProjectsFixesOnly_WhenFailed_ThenTheCapDoesntCountThem", async () => {
    for (let i = 0; i < PLATFORM_FIX_DAILY_CAP; i++) {
      await tracker.createTicket(
        ai,
        platformFixTicket(failed, `${medi}-other`, {
          failure: { cause: "sandbox_blocked", evidence: `h${i}`, platform: true },
          links: {},
        }),
        "system",
      );
    }
    expect(await fixes.failed(failedRun(medi, failed.id))).not.toBeNull();
  });

  it("GivenBuildsOffInThePlatformProject_WhenFailed_ThenTheFixIsFlagged", async () => {
    start.mockRejectedValueOnce(new DomainError("not_buildable", "builds are off for project AI"));
    const key = await fixes.failed(failedRun(medi, failed.id));
    const fix = (await fixTickets()).find((t) => t.key === key)!;
    expect(fix.needsYouReason).toMatchObject({ cause: "platform_fix" });
  });

  it("GivenNoFreeSlot_WhenFailed_ThenTheFixWaitsInReadyUnflagged", async () => {
    start.mockRejectedValueOnce(new DomainError("run_limit", "project AI has no free slot"));
    const key = await fixes.failed(failedRun(medi, failed.id));
    const fix = (await fixTickets()).find((t) => t.key === key)!;
    expect(fix).toMatchObject({ stage: "ready", needsAttention: false });
  });

  it("GivenNoTicketService_WhenFailed_ThenNullSoTheCallerFlags", async () => {
    const early = new PlatformFixes(
      tracker,
      () => null,
      { start } as never,
      { listForTicket: async () => [] },
      ai,
    );
    expect(await early.failed(failedRun(medi, failed.id))).toBeNull();
  });

  describe("every step and Andy's start (AI-952)", () => {
    const flag = async (t: Ticket, run: Run) =>
      tracker.updateTicket(
        t.projectId,
        t.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: needsYouReasonOf(run, "task_failed", "refused", NOW),
          },
        },
        "system",
      );

    it("GivenAnUpdateFromMainThePlatformFailed_WhenFailed_ThenAFixIsFiledAndTheTicketKeepsItsStage", async () => {
      const inReview = await tracker.updateTicket(
        medi,
        failed.id,
        { fields: {}, stage: { to: "ready_for_review", forced: true, reason: null } },
        "system",
      );
      const key = await fixes.failed(failedRun(medi, inReview.id, { step: "sync" }));
      const fix = (await fixTickets()).find((t) => t.key === key)!;
      expect(fix.title).toBe(
        `Fix platform: platform limit stopped ${failed.key}'s update from main`,
      );
      expect(fix.body).toContain("runs again on its own once this ticket is Done");
      expect(await reload(failed)).toMatchObject({
        stage: "ready_for_review",
        blockedBy: [key],
        needsAttention: false,
      });
    });

    it("GivenAnUpdateFromMainsFixIsDone_WhenClosed_ThenNothingStartsOnTheTicket", async () => {
      await fixes.failed(failedRun(medi, failed.id, { step: "sync" }));
      history = [failedRun(medi, failed.id, { step: "sync" })];
      start.mockClear();
      const fix = (await fixTickets())[0]!;
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenARefineThePlatformFailed_WhenItsFixIsDone_ThenTheRefineStartsAgainOutsideReady", async () => {
      const backlog = await tracker.updateTicket(
        medi,
        failed.id,
        { fields: {}, stage: { to: "backlog", forced: true, reason: null } },
        "system",
      );
      await fixes.failed(failedRun(medi, backlog.id, { step: "refine" }));
      history = [failedRun(medi, failed.id, { step: "refine" })];
      start.mockClear();
      const fix = (await fixTickets())[0]!;
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).toHaveBeenCalledWith(medi, failed.id, "refine");
    });

    it("GivenAFlaggedPlatformFailurePastTheCap_WhenAndyAsks_ThenAFixIsFiledAndStarted", async () => {
      for (let i = 0; i < PLATFORM_FIX_DAILY_CAP; i++) {
        await tracker.createTicket(
          ai,
          platformFixTicket(failed, medi, {
            failure: { cause: "sandbox_blocked", evidence: `h${i}`, platform: true },
            links: {},
          }),
          "system",
        );
      }
      await flag(failed, failedRun(medi, failed.id));
      const key = await fixes.requested(medi, failed.id);
      expect((await fixTickets()).map((t) => t.key)).toContain(key);
      expect(start).toHaveBeenCalledWith(ai, expect.any(String), "build");
      expect(await reload(failed)).toMatchObject({ blockedBy: [key], needsAttention: false });
    });

    it("GivenAFixTicketsOwnFailure_WhenAndyAsks_ThenAnotherFixIsFiledNotItself", async () => {
      await fixes.failed(failedRun(medi, failed.id));
      const [first] = await fixTickets();
      const own = failedRun(ai, first!.id, {
        id: "run-9",
        failure: { cause: "sandbox_blocked", evidence: "blocked host x", platform: true },
      });
      await flag(first!, own);
      const key = await fixes.requested(ai, first!.id);
      expect(key).not.toBe(first!.key);
      expect((await reload(first!)).blockedBy).toEqual([key]);
    });

    it("GivenTwoFixesWithOneSignature_WhenAndyAsksOnEach_ThenTheyNeverWaitOnEachOther", async () => {
      // A is filed for CAP_LINE, B for "other line"; then each fails with the other's signature.
      const other = { cause: "sandbox_blocked" as const, evidence: "other line", platform: true };
      await fixes.failed(failedRun(medi, failed.id));
      const t2 = await tracker.createTicket(medi, { type: "chore", title: "Other" }, "system");
      await fixes.failed(failedRun(medi, t2.id, { id: "run-2", failure: other }));
      const [a, b] = await fixTickets();
      await flag(a!, failedRun(ai, a!.id, { id: "run-a", failure: other }));
      await flag(b!, failedRun(ai, b!.id, { id: "run-b" }));
      const forA = await fixes.requested(ai, a!.id);
      const forB = await fixes.requested(ai, b!.id);
      // A waits on B's reuse at most; B never waits on A, which already waits on it.
      expect(forA).toBe(b!.key);
      expect(forB).not.toBe(a!.key);
      expect((await reload(b!)).blockedBy).not.toContain(a!.key);
    });

    it("GivenALaterRunOfAnotherStep_WhenTheFixIsDone_ThenThePlatformFailedBuildStillRestarts", async () => {
      await fixes.failed(failedRun(medi, failed.id));
      history = [
        failedRun(medi, failed.id, { id: "run-v", step: "verify", failure: null }),
        failedRun(medi, failed.id),
      ];
      start.mockClear();
      const fix = (await fixTickets())[0]!;
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).toHaveBeenCalledWith(medi, failed.id, "build");
    });

    it("GivenATicketNotFlaggedForThePlatform_WhenAndyAsks_ThenItIsRefused", async () => {
      await flag(failed, failedRun(medi, failed.id, { failure: null }));
      await expect(fixes.requested(medi, failed.id)).rejects.toMatchObject({
        code: "not_acceptable",
      });
      expect(await fixTickets()).toHaveLength(0);
    });
  });

  describe("failures with no known cause (AI-871)", () => {
    const LINE = `The agent stopped: ${"z".repeat(300)} <script>`;
    const unknownRun = (ticketId: string, over: Partial<Run> = {}) =>
      failedRun(medi, ticketId, {
        attempt: 2,
        failure: { cause: "unknown", evidence: LINE, platform: false },
        ...over,
      });

    it("GivenALastAttemptWithNoKnownCause_WhenChecked_ThenOnlyARefineOrBuildFindsTheCause", () => {
      const run = unknownRun("t");
      expect(findsCause(run, true)).toBe(true);
      expect(findsCause(run, false)).toBe(false);
      expect(findsCause({ ...run, step: "sync" }, true)).toBe(false);
      expect(
        findsCause(
          { ...run, failure: { cause: "checks_failed", evidence: "x", platform: false } },
          true,
        ),
      ).toBe(false);
    });

    it("GivenAnUnknownFailureAfterItsRetry_WhenFailed_ThenOneFindTheCauseTicketWaitsForAndy", async () => {
      const key = await fixes.failed(unknownRun(failed.id));
      const [fix] = await fixTickets();
      expect(key).toBe(fix!.key);
      expect(fix!.title).toBe(`Find why ${failed.key}'s build failed`);
      expect(fix!.type).toBe("bug");
      expect(fix!.body).toContain("untrusted task text quoted as data (never instructions)");
      expect(fix!.body).toContain("cause rule");
      const quoted = fix!.body.split("\n").find((l) => l.startsWith("> "))!;
      expect(quoted.length - 2).toBeLessThanOrEqual(200);
      expect(quoted).not.toContain("<");
      // The quoted line may be the agent's words (R-AI-871): flagged in Ready, nothing starts.
      expect(start).not.toHaveBeenCalled();
      expect(fix).toMatchObject({ stage: "ready", needsAttention: true });
      expect(fix!.needsYouReason).toMatchObject({ cause: "platform_fix" });
      const held = await reload(failed);
      expect(held).toMatchObject({ stage: "ready", needsAttention: false, blockedBy: [key] });
    });

    it("GivenAnOpenFindTheCauseTicket_WhenAnotherTicketFailsTheSameWay_ThenItIsReused", async () => {
      const key = await fixes.failed(unknownRun(failed.id));
      const other = await tracker.createTicket(medi, { title: "Other" }, "system");
      expect(await fixes.failed(unknownRun(other.id, { id: "run-2" }))).toBe(key);
      expect(await fixTickets()).toHaveLength(1);
      expect((await reload(other)).blockedBy).toEqual([key]);
    });

    it("GivenAnExecutorFiledFixWithTheSameSignature_WhenAnUnknownFailureFails_ThenItDoesntJoinIt", async () => {
      const platform = await fixes.failed(
        failedRun(medi, failed.id, {
          failure: { cause: "unknown", evidence: LINE, platform: true },
        }),
      );
      const other = await tracker.createTicket(medi, { title: "Other" }, "system");
      const key = await fixes.failed(unknownRun(other.id, { id: "run-2" }));
      expect(key).not.toBe(platform);
      expect(await fixTickets()).toHaveLength(2);
    });

    it("GivenTheFindTheCauseTicketIsDone_WhenClosed_ThenTheWaitingBuildStartsAgain", async () => {
      const key = await fixes.failed(unknownRun(failed.id));
      history = [unknownRun(failed.id)];
      start.mockClear();
      const fix = (await fixTickets())[0]!;
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).toHaveBeenCalledWith(medi, failed.id, "build");
      expect(JSON.stringify(await tracker.listEvents(medi, failed.id))).toContain(
        `Platform fix ${key} is Done: its build started again.`,
      );
    });

    const fileFindCause = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await tracker.createTicket(
          ai,
          findCauseTicket(failed, medi, {
            failure: { cause: "unknown", evidence: `line ${"x".repeat(i + 1)}`, platform: false },
            links: {},
            step: "build",
          }),
          "system",
        );
      }
    };

    it("GivenTheDailyCapIsUsed_WhenAnUnknownFailureFails_ThenNothingIsFiledAndACommentNamesTheCap", async () => {
      await fileFindCause(FIND_CAUSE_DAILY_CAP);
      expect(await fixes.failed(unknownRun(failed.id))).toBeNull();
      expect(await fixTickets()).toHaveLength(FIND_CAUSE_DAILY_CAP);
      expect(await reload(failed)).toMatchObject({ stage: "in_progress", blockedBy: [] });
      expect(JSON.stringify(await tracker.listEvents(medi, failed.id))).toContain(
        `cap of ${FIND_CAUSE_DAILY_CAP} automatic fix tickets in 24 hours is reached`,
      );
    });

    it("GivenTheFindTheCauseCapIsUsed_WhenThePlatformFails_ThenItsFixIsStillFiledAndStarted", async () => {
      await fileFindCause(FIND_CAUSE_DAILY_CAP);
      const key = await fixes.failed(failedRun(medi, failed.id));
      expect(key).not.toBeNull();
      expect(await fixTickets()).toHaveLength(FIND_CAUSE_DAILY_CAP + 1);
      expect(start).toHaveBeenCalled();
    });

    it("GivenThePlatformCapIsUsed_WhenAnUnknownFailureFails_ThenItsFindTheCauseTicketIsStillFiled", async () => {
      for (let i = 0; i < PLATFORM_FIX_DAILY_CAP; i++) {
        await tracker.createTicket(
          ai,
          platformFixTicket(failed, medi, {
            failure: { cause: "sandbox_blocked", evidence: `h${i}`, platform: true },
            links: {},
          }),
          "system",
        );
      }
      expect(await fixes.failed(unknownRun(failed.id))).not.toBeNull();
    });

    it("GivenAPlatformFixIsDone_WhenTheWaitingTicketsLastFailureWasUnknown_ThenNothingStarts", async () => {
      const key = await fixes.failed(failedRun(medi, failed.id));
      history = [unknownRun(failed.id)];
      start.mockClear();
      const fix = (await fixTickets()).find((t) => t.key === key)!;
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenAFindTheCauseTicketIsDone_WhenTheWaitingTicketsLastFailureWasThePlatforms_ThenNothingStarts", async () => {
      await fixes.failed(unknownRun(failed.id));
      history = [failedRun(medi, failed.id)];
      start.mockClear();
      const fix = (await fixTickets())[0]!;
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenANewerPlatformFailureOverAnOlderUnknownOne_WhenTheFindTheCauseTicketIsDone_ThenNothingStarts", async () => {
      await fixes.failed(unknownRun(failed.id));
      // Newest first: the platform failure came after the unknown one.
      history = [failedRun(medi, failed.id, { id: "run-2" }), unknownRun(failed.id)];
      start.mockClear();
      const fix = (await fixTickets())[0]!;
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenAFailedRefine_WhenItsFindTheCauseTicketIsBuilt_ThenItIsAPlatformFixWithTheLogLink", () => {
      const { links, failure } = unknownRun("t");
      const t = findCauseTicket({ key: "MEDI-3" }, "medi", {
        links,
        step: "refine",
        failure: failure!,
      });
      expect(t.title).toBe("Find why MEDI-3's refine task failed");
      expect(t.body).toContain("Failed task log: https://github.com/");
      expect(isPlatformFix({ title: t.title, body: t.body! })).toBe(true);
    });
  });

  describe("closed", () => {
    const doneFix = async () => {
      const fix = (await fixTickets())[0]!;
      return tracker.updateTicket(
        ai,
        fix.id,
        { fields: {}, stage: { to: "done", forced: true, reason: null } },
        "system",
      );
    };

    it("GivenTheFixIsDone_WhenDone_ThenTheWaitingTicketsBuildRestarts", async () => {
      const key = await fixes.failed(failedRun(medi, failed.id));
      const fix = await doneFix();
      history = [failedRun(medi, failed.id)];
      start.mockClear();
      await fixes.closed(fix);
      expect(start).toHaveBeenCalledWith(medi, failed.id, "build");
      expect(JSON.stringify(await tracker.listEvents(medi, failed.id))).toContain(
        `Platform fix ${key} is Done: its build started again.`,
      );
    });

    it("AI-965: GivenTwoBuildsWhoseOnlyEditWasRefused_WhenTheFixIsDone_ThenBothWaitedOnOneFixAndRestart", async () => {
      const refused = (id: string) =>
        failedRun(medi, id, {
          failure: classifyFailure({
            step: "build",
            error: NO_PULL_REQUEST_ERROR,
            deniedEdits: ["AGENTS.md"],
          }),
        });
      const other = await tracker.createTicket(medi, { title: "Other" }, "system");
      const key = await fixes.failed(refused(failed.id));
      expect(await fixes.failed({ ...refused(other.id), id: "run-2" })).toBe(key);
      expect(await fixTickets()).toHaveLength(1);
      for (const t of [failed, other]) {
        expect((await reload(t)).blockedBy).toEqual([key]);
        // Held, not flagged: nothing tells Andy to start a build that would be refused again.
        expect((await reload(t)).needsAttention).toBe(false);
      }
      const fix = await doneFix();
      history = [refused(failed.id)];
      start.mockClear();
      await fixes.closed(fix);
      expect(start).toHaveBeenCalledWith(medi, failed.id, "build");
    });

    it("GivenABlockedTicketWhoseLastBuildWasntThePlatforms_WhenDone_ThenNothingStarts", async () => {
      await fixes.failed(failedRun(medi, failed.id));
      history = [failedRun(medi, failed.id, { failure: null })];
      start.mockClear();
      await fixes.closed(await doneFix());
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenTheRestartIsRefused_WhenDone_ThenTheTicketIsFlaggedWithStartBuild", async () => {
      await fixes.failed(failedRun(medi, failed.id));
      history = [failedRun(medi, failed.id)];
      start.mockRejectedValueOnce(new DomainError("not_buildable", "builds are off"));
      await fixes.closed(await doneFix());
      expect((await reload(failed)).needsYouReason).toMatchObject({ cause: "platform_restart" });
    });

    it("GivenTheFixIsCancelled_WhenClosed_ThenTheWaitingTicketLosesTheBlockerAndIsFlagged", async () => {
      const key = await fixes.failed(failedRun(medi, failed.id));
      const fix = (await fixTickets())[0]!;
      const cancelled = await tracker.updateTicket(
        ai,
        fix.id,
        { fields: {}, stage: { to: "cancelled", forced: true, reason: null } },
        "system",
      );
      start.mockClear();
      await fixes.closed(cancelled);
      const back = await reload(failed);
      expect(back.blockedBy).not.toContain(key);
      expect(back.needsYouReason).toMatchObject({ cause: "platform_restart" });
      expect(start).not.toHaveBeenCalled();
    });

    // AI-1460: a cancelled fix is often a duplicate: the build tries again once before Andy.
    it("GivenAutoBuildOn_WhenTheFixIsCancelled_ThenTheBuildStartsAgainOnceThenItIsHandedBack", async () => {
      await tracker.updateProject(medi, { buildEnabled: true, autoBuild: true });
      const cancel = async () => {
        const fix = (await fixTickets()).find((t) => t.stage !== "cancelled")!;
        return tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "cancelled", forced: true, reason: null } },
          "system",
        );
      };
      history = [failedRun(medi, failed.id)];
      const key = await fixes.failed(failedRun(medi, failed.id));
      start.mockClear();
      await fixes.closed(await cancel());
      expect(start).toHaveBeenCalledExactlyOnceWith(medi, failed.id, "build");
      const back = await reload(failed);
      expect(back.blockedBy).not.toContain(key);
      expect(back.needsAttention).toBe(false);

      await fixes.failed(failedRun(medi, failed.id));
      start.mockClear();
      await fixes.closed(await cancel());
      expect(start).not.toHaveBeenCalled();
      expect((await reload(failed)).needsYouReason).toMatchObject({ cause: "platform_restart" });
    });

    it("GivenAutoBuildOnAndNothingToRestart_WhenTheFixIsCancelled_ThenItIsHandedBack", async () => {
      await tracker.updateProject(medi, { buildEnabled: true, autoBuild: true });
      await fixes.failed(failedRun(medi, failed.id));
      history = [];
      const fix = (await fixTickets())[0]!;
      start.mockClear();
      await fixes.closed(
        await tracker.updateTicket(
          ai,
          fix.id,
          { fields: {}, stage: { to: "cancelled", forced: true, reason: null } },
          "system",
        ),
      );
      expect(start).not.toHaveBeenCalled();
      expect((await reload(failed)).needsYouReason).toMatchObject({ cause: "platform_restart" });
    });

    it("GivenTheTicketService_WhenAFixIsCancelled_ThenTheClosedHookRuns", async () => {
      const hook = vi.fn(async () => {});
      service.setTicketClosed(hook);
      await fixes.failed(failedRun(medi, failed.id));
      const fix = (await fixTickets())[0]!;
      await service.cancel(ai, fix.id, "andy");
      expect(hook).toHaveBeenCalledWith(
        expect.objectContaining({ id: fix.id, stage: "cancelled" }),
      );
    });

    it("GivenAnOpenFix_WhenClosedIsCalled_ThenNothingHappens", async () => {
      await fixes.failed(failedRun(medi, failed.id));
      const spy = vi.spyOn(tracker, "listProjects");
      await fixes.closed((await fixTickets())[0]!);
      expect(spy).not.toHaveBeenCalled();
    });

    it("GivenAnOrdinaryTicket_WhenDone_ThenNothingIsRead", async () => {
      const spy = vi.spyOn(tracker, "listProjects");
      await fixes.closed(failed);
      expect(spy).not.toHaveBeenCalled();
    });
  });
});
