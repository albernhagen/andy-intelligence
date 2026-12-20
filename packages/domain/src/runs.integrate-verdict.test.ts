import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type IntegrateOutput,
  type Run,
  type Stage,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncEpicStages } from "./epic-state";
import { e2eBugTicket, failureGroups } from "./integrate";
import { RunService } from "./runs";
import { TicketService } from "./tickets";
import { WorkflowExecutor } from "./test-executor";

/** AI-858 (ADR-0357): the integrator's verdict closes the epic or opens its bug tickets. */
const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-20T12:00:00.000Z");

const result = (over: Partial<IntegrateOutput> = {}): IntegrateOutput => ({
  summary: "The e2e command ran.",
  verdict: "pass",
  command: "pnpm test:e2e",
  commit: "0123456789abcdef",
  output: "",
  failures: [],
  ...over,
});

describe("the integrator's verdict on its epic", () => {
  let raw: InMemoryWorkTracker;
  let tracker: WorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let tickets: TicketService;
  let projectId: string;
  let now: Date;

  const get = async (t: Pick<Ticket, "id">) => (await raw.getTicket(projectId, t.id))!;
  const moveTo = (t: Ticket, to: Stage) =>
    tracker.updateTicket(projectId, t.id, { stage: { to, forced: false, reason: null } }, "system");
  /** An epic whose one ticket merged: the sync puts it where its tickets give it. */
  const mergedEpic = async () => {
    const epic = await tracker.createTicket(projectId, { type: "epic", title: "Epic" }, "andy");
    const child = await tracker.createTicket(
      projectId,
      { type: "feature", title: "Child", parentId: epic.id },
      "andy",
    );
    await moveTo(child, "done");
    return get(epic);
  };
  const report = async (run: Run, output: IntegrateOutput) => {
    const caller = (await runs.get(run.id))!.executor!;
    await service.report(run.id, caller, {
      status: "succeeded",
      summary: "ignored",
      output: { ...output, blockers: [] },
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
    });
  };
  const integrate = async (epic: Ticket) =>
    (await service.integrateEpic(projectId, epic.id)).started!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = NOW;
    raw = new InMemoryWorkTracker(() => now);
    tracker = syncEpicStages(raw);
    runs = new InMemoryRunStore(() => now);
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => now,
    );
    tickets = new TicketService(
      tracker,
      undefined,
      undefined,
      () => NOW,
      undefined,
      undefined,
      undefined,
      undefined,
      runs,
    );
    projectId = (await raw.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await raw.updateProject(projectId, {
      buildEnabled: true,
      runsAtOnce: 1,
      e2eCommand: "pnpm test:e2e",
    });
  });

  it("GivenAnE2eCommand_WhenAnEpicsLastTicketMerges_ThenTheEpicWaitsForItsE2eRunInsteadOfClosing", async () => {
    const epic = await mergedEpic();

    expect(epic.stage).toBe("ready_for_review");
    const events = await raw.listEvents(projectId, epic.id);
    expect(JSON.stringify(events)).toContain("waits for a passing e2e run");
  });

  it("GivenNoE2eCommand_WhenAnEpicsLastTicketMerges_ThenTheEpicIsDone", async () => {
    await raw.updateProject(projectId, { e2eCommand: "" });

    expect((await mergedEpic()).stage).toBe("done");
  });

  it("GivenAWaitingEpic_WhenTheSuitePasses_ThenTheEpicIsDone", async () => {
    const epic = await mergedEpic();
    const run = await integrate(epic);

    await report(run, result({ verdict: "pass" }));

    expect((await get(epic)).stage).toBe("done");
    expect((await runs.get(run.id))!.integrateVerdict).toBe("pass");
    const events = await raw.listEvents(projectId, epic.id);
    expect(JSON.stringify(events.at(-1))).toContain("The epic is done.");
  });

  it("GivenAnEpicWaitingForAndysCheck_WhenTheSuitePasses_ThenItStillWaitsForHim", async () => {
    const epic = await tracker.createTicket(
      projectId,
      { type: "epic", title: "Checked", needsCheck: true },
      "andy",
    );
    const child = await tracker.createTicket(
      projectId,
      { type: "feature", title: "Child", parentId: epic.id },
      "andy",
    );
    await moveTo(child, "done");

    await report(await integrate(epic), result({ verdict: "pass" }));

    expect((await get(epic)).stage).toBe("ready_for_review");
  });

  it("GivenTwoTestsFailForTheSameCause_WhenTheRunReports_ThenOneBugTicketNamesBothInsideTheEpic", async () => {
    const epic = await mergedEpic();
    const run = await integrate(epic);

    await report(
      run,
      result({
        verdict: "fail",
        failures: [
          {
            cause: "The login page returns 500",
            tests: ["login works", "logout works"],
            logs: "Error: 500 at /login",
          },
        ],
      }),
    );

    const bugs = (await raw.listTickets(projectId, { parentId: epic.id })).filter(
      (t) => t.type === "bug",
    );
    expect(bugs).toHaveLength(1);
    expect(bugs[0]!.title).toBe("Fix e2e: login works, logout works");
    expect(bugs[0]!.body).toContain("Error: 500 at /login");
    expect(bugs[0]!.body).toContain(`/runs/${run.id}`);
    expect((await get(epic)).stage).toBe("in_progress");
    const events = await raw.listEvents(projectId, epic.id);
    expect(JSON.stringify(events)).toContain(`Opened bug tickets: ${bugs[0]!.key}`);
  });

  it("GivenTheBugTicketsMerge_WhenTheEpicIsFinishedAgain_ThenItWaitsAndAnotherIntegratorStarts", async () => {
    const epic = await mergedEpic();
    await report(
      await integrate(epic),
      result({ verdict: "fail", failures: [{ cause: "c", tests: ["t"], logs: "" }] }),
    );
    const [bug] = (await raw.listTickets(projectId, { parentId: epic.id })).filter(
      (t) => t.type === "bug",
    );

    await moveTo(bug!, "done");

    expect((await get(epic)).stage).toBe("ready_for_review");
    expect((await service.integrateEpic(projectId, epic.id)).started).not.toBeNull();
  });

  it("GivenTheLastE2eRunFailed_WhenAndyClosesTheEpic_ThenItIsRefusedWithTheRunsLink", async () => {
    const epic = await mergedEpic();
    const run = await integrate(epic);
    // A failure recorded without its bug tickets (their writes failed): the epic still waits.
    await runs.update(run.id, { status: "succeeded", integrateVerdict: "fail" }, [
      "running",
      "queued",
    ]);

    const close = tickets.move(projectId, epic.id, "done", "andy");

    await expect(close).rejects.toMatchObject({ code: "invalid_transition" });
    await expect(close).rejects.toThrow(`its last e2e run failed (/p/${projectId}/runs/${run.id})`);
    expect((await get(epic)).stage).toBe("ready_for_review");
  });

  it("GivenTheBugTicketsAreOpen_WhenAndyClosesTheEpic_ThenTheRefusalLinksTheFailingRun", async () => {
    const epic = await mergedEpic();
    const run = await integrate(epic);
    await report(
      run,
      result({ verdict: "fail", failures: [{ cause: "c", tests: ["t"], logs: "" }] }),
    );

    await expect(tickets.move(projectId, epic.id, "done", "andy")).rejects.toThrow(
      `/p/${projectId}/runs/${run.id}`,
    );
  });

  /** A failed run recorded without its bug tickets, so the epic keeps waiting in Ready for review. */
  const failedRun = async (epic: Ticket) => {
    const run = await integrate(epic);
    await runs.update(run.id, { status: "succeeded", integrateVerdict: "fail" }, [
      "running",
      "queued",
    ]);
    return run;
  };

  it("GivenALaterE2eRunFailedWithoutAVerdict_WhenAndyClosesTheEpic_ThenTheOldFailNoLongerBlocksIt", async () => {
    const epic = await mergedEpic();
    await failedRun(epic);
    now = new Date(NOW.getTime() + 60_000);
    const later = await integrate(epic);
    await runs.update(later.id, { status: "failed" }, ["running", "queued"]);

    await tickets.move(projectId, epic.id, "done", "andy");

    expect((await get(epic)).stage).toBe("done");
  });

  it("GivenALaterE2eRunStillRunning_WhenAndyClosesTheEpic_ThenTheFailStillBlocksIt", async () => {
    const epic = await mergedEpic();
    const run = await failedRun(epic);
    now = new Date(NOW.getTime() + 60_000);
    await integrate(epic);

    await expect(tickets.move(projectId, epic.id, "done", "andy")).rejects.toThrow(
      `/p/${projectId}/runs/${run.id}`,
    );
  });

  it("GivenTheE2eCommandWasCleared_WhenAndyClosesAnEpicWhoseLastRunFailed_ThenItIsDone", async () => {
    const epic = await mergedEpic();
    await failedRun(epic);
    await raw.updateProject(projectId, { e2eCommand: "" });

    await tickets.move(projectId, epic.id, "done", "andy");

    expect((await get(epic)).stage).toBe("done");
  });

  it("GivenAnEpicWaitingForAnE2eRunThatDidntRun_WhenAndyClosesIt_ThenItIsDone", async () => {
    const epic = await mergedEpic();
    await report(await integrate(epic), result({ verdict: "not_run", command: "" }));

    await tickets.move(projectId, epic.id, "done", "andy");

    expect((await get(epic)).stage).toBe("done");
  });
});

describe("e2e bug tickets", () => {
  const epic = { id: "e1", key: "AI-1", title: "Epic" };
  const run = { id: "r1", projectId: "ai" };

  it("GivenLogsWithAFence_WhenTheTicketIsWritten_ThenTheLogsStayInsideALongerFence", () => {
    const bug = e2eBugTicket(epic, run, result(), {
      cause: "c",
      tests: ["a"],
      logs: "```\nend```",
    });
    expect(bug.body).toContain("````text\n```\nend```\n````");
    expect(bug).toMatchObject({ type: "bug", parentId: "e1" });
  });

  it("GivenManyTests_WhenTheTicketIsWritten_ThenTheTitleNamesThreeAndCountsTheRest", () => {
    const bug = e2eBugTicket(epic, run, result(), {
      cause: "c",
      tests: ["a", "b", "c", "d`\nx", "e"],
      logs: "",
    });
    expect(bug.title).toBe("Fix e2e: a, b, c and 2 more");
    expect(bug.body).toContain("- `d x`");
  });

  it("GivenAFailWithNoGroups_WhenGrouped_ThenOneGroupCoversTheSuite", () => {
    const groups = failureGroups(result({ verdict: "fail", output: "boom" }));
    expect(groups).toEqual([expect.objectContaining({ tests: ["the e2e suite"], logs: "boom" })]);
    expect(failureGroups(result({ verdict: "pass" }))).toEqual([]);
  });
});
