import {
  type CodeHostEvent,
  InMemoryCodeHost,
  InMemoryFileLeaseStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileLeases } from "./file-leases";
import { PullRequestTickets } from "./pull-requests";
import { RunService } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";
import { TicketService } from "./tickets";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-13T12:00:00.000Z");

describe("RunService file leases (AI-847)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let leases: FileLeases;
  let service: RunService;
  let projectId: string;

  const ready = async (title: string, extra: Partial<NewTicket> = {}) => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
        ...extra,
      },
      "andy",
    );
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };
  /** The build finished and opened its PR: no longer in flight, its lease kept. */
  const succeeded = (run: Run) =>
    runs.update(run.id, { status: "succeeded", endedAt: NOW.toISOString() }, ["queued", "running"]);
  const held = async () => (await leases.held(projectId)).map((l) => [l.ticketKey, l.paths]);

  const tickets = () => new TicketService(tracker, service, null, () => NOW);
  const linkPr = (ticketId: string, number: number, state: "open" | "merged" | "closed") =>
    tracker.linkPullRequest(
      projectId,
      ticketId,
      { number, url: `${REPO.url}/pull/${number}`, state },
      "system",
    );
  const toStage = (ticketId: string, to: "done" | "cancelled") =>
    tracker.updateTicket(
      projectId,
      ticketId,
      { stage: { to, forced: true, reason: null } },
      "andy",
    );
  const failedReport = {
    status: "failed" as const,
    summary: "the checks failed",
    output: buildOutput,
    tokensIn: 1000,
    tokensOut: 200,
    costUsd: 0.42,
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
    );
    leases = new FileLeases(new InMemoryFileLeaseStore(), () => NOW);
    service.setFileLeases(leases);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 3 });
  });

  it("GivenATicketTouchingAppsWebBoard_WhenItsBuildStarts_ThenItHoldsALeaseOnThatPath", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    await service.start(projectId, t.id, "build");
    expect(await held()).toEqual([[t.key, ["apps/web/board.tsx"]]]);
    expect(await service.heldLeases(projectId)).toHaveLength(1);
  });

  it("GivenALeaseOnAppsWebBoard_WhenTheDispatcherStartsATicketTouchingAppsWeb_ThenRefusedNamingTheOverlap", async () => {
    const a = await ready("Board", { touches: ["apps/web/board.tsx"] });
    await succeeded(await service.start(projectId, a.id, "build"));
    const b = await ready("Web", { touches: ["apps/web/b*.tsx"] });
    await expect(
      service.start(projectId, b.id, "build", undefined, { avoidOverlap: true }),
    ).rejects.toMatchObject({
      code: "run_limit",
      message: expect.stringContaining(`${a.key} holds a file lease on \`apps/web/board.tsx\``),
    });
    const [failed] = await runs.listForTicket(projectId, b.id);
    expect(failed).toMatchObject({
      status: "failed",
      error: expect.stringContaining("file lease"),
    });
    expect(await held()).toEqual([[a.key, ["apps/web/board.tsx"]]]);
  });

  it("GivenAnOverlappingLease_WhenAndyStartsTheBuild_ThenItRunsWithoutALeaseAndTheCommentSaysWhy", async () => {
    const a = await ready("Board", { touches: ["apps/web/board.tsx"] });
    await service.start(projectId, a.id, "build");
    const b = await ready("Web", { touches: ["apps/web/b*.tsx"] });
    const run = await service.request(projectId, b.id, "build", "andy");
    expect(run.status).not.toBe("failed");
    expect(await held()).toEqual([[a.key, ["apps/web/board.tsx"]]]);
    const events = JSON.stringify(await tracker.listEvents(projectId, b.id));
    expect(events).toContain(
      `No file lease: ${a.key} holds a file lease on \`apps/web/board.tsx\``,
    );
  });

  it("GivenABuildThatFails_WhenItReports_ThenItsLeaseIsReleasedUnlessARetryIsInFlight", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const run = await service.start(projectId, t.id, "build");
    await service.context(run.id, run.executor!);
    await service.report(run.id, run.executor!, {
      status: "failed",
      summary: "the checks failed",
      output: buildOutput,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
    });
    const inFlight = (await runs.listActive(projectId)).filter(
      (r: Run) => r.ticketId === t.id && r.step === "build",
    );
    // A retried build keeps the ticket's lease; an ended one gives it back.
    expect(await held()).toEqual(inFlight.length ? [[t.key, ["apps/web/board.tsx"]]] : []);
  });

  it("GivenABuildThatFailsWithoutARetry_WhenItReports_ThenItsLeaseIsReleased", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const run = await service.start(projectId, t.id, "build");
    await service.context(run.id, run.executor!);
    // Stop any automatic retry: the ticket has no build in flight after this one.
    vi.spyOn(runs, "listActive").mockResolvedValue([]);
    await service.report(run.id, run.executor!, {
      status: "failed",
      summary: "the checks failed",
      output: buildOutput,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
    });
    expect(await held()).toEqual([]);
  });

  it("GivenATicketWhosePrIsOpen_WhenAReworkBuildFails_ThenItsLeaseIsKept", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const run = await service.start(projectId, t.id, "build");
    await service.context(run.id, run.executor!);
    // The ticket's earlier PR is open: it waits in Ready for review.
    await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready_for_review", forced: false, reason: null } },
      "system",
    );
    vi.spyOn(runs, "listActive").mockResolvedValue([]);
    await service.report(run.id, run.executor!, {
      status: "failed",
      summary: "the checks failed",
      output: buildOutput,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
    });
    expect(await held()).toEqual([[t.key, ["apps/web/board.tsx"]]]);
  });

  it("GivenAReworkInProgressWithItsPrOpen_WhenTheReworkBuildFails_ThenItsLeaseIsKept", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const run = await service.start(projectId, t.id, "build");
    await service.context(run.id, run.executor!);
    // The ticket was sent back for rework: In progress, with its earlier PR still open.
    await tracker.linkPullRequest(
      projectId,
      t.id,
      { number: 7, url: "https://github.com/albernhagen/andy-intelligence/pull/7", state: "open" },
      "system",
    );
    expect((await tracker.getTicket(projectId, t.id))?.stage).toBe("in_progress");
    vi.spyOn(runs, "listActive").mockResolvedValue([]);
    await service.report(run.id, run.executor!, {
      status: "failed",
      summary: "the checks failed",
      output: buildOutput,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
    });
    expect(await held()).toEqual([[t.key, ["apps/web/board.tsx"]]]);
  });

  it("GivenAFirstBuildWhoseDispatchFails_WhenTheStartThrows_ThenTheLeaseItTookIsReleased", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    vi.spyOn(WorkflowExecutor.prototype, "start").mockRejectedValueOnce(
      new Error("dispatch refused"),
    );
    await expect(service.start(projectId, t.id, "build")).rejects.toThrow();
    expect(await held()).toEqual([]);
  });

  it("GivenAnOpenPrsLease_WhenAReworkStartFailsToDispatch_ThenTheLeaseIsKept", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const first = await service.start(projectId, t.id, "build");
    await succeeded(first);
    // Its PR is open; a rework build starts and renews the lease, then dispatch is refused.
    await tracker.linkPullRequest(
      projectId,
      t.id,
      { number: 7, url: "https://github.com/albernhagen/andy-intelligence/pull/7", state: "open" },
      "system",
    );
    vi.spyOn(WorkflowExecutor.prototype, "start").mockRejectedValueOnce(
      new Error("dispatch refused"),
    );
    await expect(service.start(projectId, t.id, "build")).rejects.toThrow();
    expect(await held()).toEqual([[t.key, ["apps/web/board.tsx"]]]);
  });

  it("GivenABuildThatSucceedsWithAPr_WhenItReports_ThenItsLeaseIsKept", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const run = await service.start(projectId, t.id, "build");
    await service.context(run.id, run.executor!);
    vi.spyOn(runs, "listActive").mockResolvedValue([]);
    await service.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      branch: `agent/${t.key}/${run.id}`,
      pullRequest: `${REPO.url}/pull/7`,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
    });
    expect((await runs.get(run.id))?.status).toBe("succeeded");
    expect(await held()).toEqual([[t.key, ["apps/web/board.tsx"]]]);
  });

  it("GivenEmptyTouchesAndASucceededBuild_WhenAnotherBuildIsDispatched_ThenTheLeaseDoesntRefuseIt", async () => {
    // AI-1002 (ADR-0335): a lease naming no paths held every ticket back while its PR was open.
    const a = await ready("Whole repo", { touches: [] });
    await succeeded(await service.start(projectId, a.id, "build"));
    // The build ended; its lease stays until its PR merges or closes.
    expect(await runs.listActive(projectId)).toEqual([]);
    expect(await held()).toEqual([[a.key, []]]);
    const b = await ready("Docs", { touches: ["docs/x.md"] });
    await service.start(projectId, b.id, "build", undefined, { avoidOverlap: true });
    expect(await held()).toEqual([
      [a.key, []],
      [b.key, ["docs/x.md"]],
    ]);
  });

  it.each(["queued", "running"])(
    "GivenA%sBuild_WhenAndyCancelsItsTicket_ThenItsLeaseIsReleased (AI-1568)",
    async (state) => {
      const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
      const run = await service.start(projectId, t.id, "build");
      if (state === "running") await service.context(run.id, run.executor!);
      expect((await runs.get(run.id))?.status).toBe(state);
      await tickets().cancel(projectId, t.id, "andy");
      expect((await runs.get(run.id))?.status).toBe("cancelled");
      expect(await held()).toEqual([]);
    },
  );

  it("GivenACancelledTicketWithAnOpenPr_WhenItsPrCloses_ThenTheLeaseIsKeptUntilThen (AI-1568)", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const run = await service.start(projectId, t.id, "build");
    await service.context(run.id, run.executor!);
    await linkPr(t.id, 7, "open");
    // A newer PR that merged doesn't hide the one still open.
    await linkPr(t.id, 8, "merged");
    await tickets().cancel(projectId, t.id, "andy");
    await service.releaseClosedLeases(projectId);
    expect(await held()).toEqual([[t.key, ["apps/web/board.tsx"]]]);

    const project = (await tracker.getProject(projectId))!;
    const closed: Extract<CodeHostEvent, { kind: "pull_request" }> = {
      kind: "pull_request",
      deliveryId: "d-1",
      projectId,
      repo: REPO.fullName,
      action: "closed",
      receivedAt: NOW.toISOString(),
      pullRequest: {
        number: 7,
        state: "closed",
        draft: false,
        title: `${t.key}: Board`,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: `${t.key}/board`,
        headSha: "abc",
        baseRef: "main",
        url: `${REPO.url}/pull/7`,
      },
    };
    await new PullRequestTickets(tickets(), tracker, { leases }).apply(closed, project);
    expect(await held()).toEqual([]);
  });

  it("GivenADoneTicketArchivedWhileItsBuildRuns_WhenTheBuildEnds_ThenItsLeaseIsReleased (AI-1568)", async () => {
    const t = await ready("Board", { touches: ["apps/web/board.tsx"] });
    const run = await service.start(projectId, t.id, "build");
    await service.context(run.id, run.executor!);
    await toStage(t.id, "done");
    await tickets().archive(projectId, t.id, true, "andy");
    // The task still runs, so the sweep leaves its lease.
    expect(await service.releaseClosedLeases(projectId)).toEqual([]);
    expect(await held()).toHaveLength(1);
    await service.report(run.id, run.executor!, failedReport);
    expect(await held()).toEqual([]);
  });

  it("GivenLeasesOfClosedTicketsWithNothingRunningOrOpen_WhenTheSweepRuns_ThenOnlyThoseAreReleased (AI-1568)", async () => {
    const leased = async (title: string) => {
      const t = await ready(title, { touches: [`apps/web/${title}.tsx`] });
      await leases.acquire(projectId, { ticketId: t.id, ticketKey: t.key, paths: t.touches });
      return t;
    };
    const cancelled = await leased("cancelled");
    await toStage(cancelled.id, "cancelled");
    const done = await leased("done");
    await linkPr(done.id, 5, "open");
    await linkPr(done.id, 5, "merged");
    await toStage(done.id, "done");
    const archived = await leased("archived");
    await toStage(archived.id, "done");
    await tracker.updateTicket(projectId, archived.id, { fields: { archived: true } }, "andy");
    const openPr = await leased("open-pr");
    await linkPr(openPr.id, 6, "open");
    await toStage(openPr.id, "done");
    const waiting = await leased("ready");

    expect(await service.releaseClosedLeases(projectId)).toEqual([
      cancelled.key,
      done.key,
      archived.key,
    ]);
    expect((await held()).map(([key]) => key)).toEqual([openPr.key, waiting.key]);
  });
});
