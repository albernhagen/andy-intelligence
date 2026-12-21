import {
  InMemoryWorkTracker,
  IntegrateOutput,
  type Ticket,
  type Stage,
  type WorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncEpicStages } from "./epic-state";
import {
  applyIntegrateVerdict,
  E2E_BUG_PREFIX,
  e2eBugTitle,
  groupFailures,
  integrateResult,
} from "./integrate";
import { TicketService } from "./tickets";

/** AI-858 (ADR-0367): the integrator's verdict opens bug tickets or closes the epic. */
const AT = new Date("2026-12-20T12:00:00.000Z");

const result = (over: Partial<IntegrateOutput> = {}): IntegrateOutput =>
  IntegrateOutput.parse({
    summary: "2 of 14 e2e tests failed.",
    verdict: "fail",
    command: "pnpm test:e2e",
    commit: "abc123",
    output: "2 failed",
    ...over,
  });

const SAME_CAUSE = [
  { tests: ["login works"], cause: "The API returns 500 on /session.", log: "POST /session 500" },
  { tests: ["logout works"], cause: "the API returns 500 on /session", log: "DELETE /session 500" },
];

describe("applyIntegrateVerdict", () => {
  let raw: InMemoryWorkTracker;
  let tracker: WorkTracker;
  let service: TicketService;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    raw = new InMemoryWorkTracker(() => AT);
    await raw.createProject({ key: "AI", name: "AI", repos: ["o/r"] });
    tracker = syncEpicStages(raw);
    service = new TicketService(tracker);
  });

  const get = async (t: Pick<Ticket, "id">) => (await raw.getTicket("ai", t.id))!;
  const moveTo = (t: Ticket, to: Stage) =>
    tracker.updateTicket("ai", t.id, { stage: { to, forced: false, reason: null } }, "system");
  const mergedEpic = async (needsCheck = false) => {
    const epic = await service.create("ai", { type: "epic", title: "Epic", needsCheck }, "andy");
    const child = await service.create(
      "ai",
      { type: "feature", title: "Child", parentId: epic.id },
      "andy",
    );
    await moveTo(child, "done");
    return get(epic);
  };
  const run = (epic: Ticket, id = "run-1") => ({ id, projectId: "ai", ticketId: epic.id });
  const bugs = async (epic: Ticket) =>
    (await raw.listTickets("ai", { parentId: epic.id })).filter((t) =>
      t.title.startsWith(E2E_BUG_PREFIX),
    );

  it("GivenTwoTestsFailForTheSameCause_WhenTheVerdictIsApplied_ThenOneBugTicketNamesBoth", async () => {
    const epic = await mergedEpic();
    const failures = [
      ...SAME_CAUSE,
      { tests: ["signup works"], cause: "The signup form has no submit button.", log: "" },
    ];

    const { note } = await applyIntegrateVerdict(tracker, run(epic), result({ failures }), AT);

    const opened = await bugs(epic);
    expect(opened.map((t) => t.title)).toEqual([
      "E2E fails: login works, logout works",
      "E2E fails: signup works",
    ]);
    expect(opened[0]).toMatchObject({ type: "bug", parentId: epic.id, stage: "backlog" });
    expect(opened[0]!.body).toContain("- `login works`\n- `logout works`");
    expect(opened[0]!.body).toContain("POST /session 500\nDELETE /session 500");
    expect(opened[0]!.body).toContain(`/p/ai/runs/run-1`);
    expect(note).toContain(opened.map((t) => t.key).join(", "));
    expect(await get(epic)).toMatchObject({
      stage: "in_progress",
      e2e: { verdict: "fail", runId: "run-1" },
    });
  });

  it("GivenAFailedRun_WhenAndyClosesTheEpic_ThenItIsRefusedWithALinkToTheRun", async () => {
    const epic = await mergedEpic(true);
    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);
    const [bug] = await bugs(epic);
    await moveTo(bug!, "done");
    expect((await get(epic)).stage).toBe("ready_for_review");

    await expect(service.moveBySession(epic.key, "done", "andy")).rejects.toMatchObject({
      code: "invalid_transition",
      message: expect.stringContaining("its last e2e run failed (/p/ai/runs/run-1)"),
    });
    expect((await get(epic)).stage).toBe("ready_for_review");
  });

  it("GivenTheBugTicketsMerged_WhenTheNextRunPasses_ThenTheEpicIsDone", async () => {
    const epic = await mergedEpic();
    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);
    const [bug] = await bugs(epic);
    await moveTo(bug!, "done");
    // The failed run holds it: without a check it would have closed itself here.
    expect((await get(epic)).stage).toBe("ready_for_review");

    const { note } = await applyIntegrateVerdict(
      tracker,
      run(epic, "run-2"),
      result({ verdict: "pass" }),
      AT,
    );

    expect(note).toContain("is done");
    expect(await get(epic)).toMatchObject({
      stage: "done",
      e2e: { verdict: "pass", runId: "run-2" },
    });
  });

  it("GivenAnEpicWaitingForTheCheck_WhenTheSuitePasses_ThenTheSystemMarksItDone", async () => {
    const epic = await mergedEpic(true);
    expect(epic.stage).toBe("ready_for_review");

    await applyIntegrateVerdict(tracker, run(epic), result({ verdict: "pass" }), AT);

    expect((await get(epic)).stage).toBe("done");
  });

  it("GivenAReplayedFailedVerdict_WhenAppliedAgain_ThenNoSecondBugTicketOpens", async () => {
    const epic = await mergedEpic();
    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);
    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);
    expect(await bugs(epic)).toHaveLength(1);
  });

  it("GivenAFailedRunAndNoLaterRun_WhenAndyForcesTheClose_ThenTheEpicIsDone", async () => {
    const epic = await mergedEpic();
    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);
    const [bug] = await bugs(epic);
    await moveTo(bug!, "done");
    // A later run that doesn't run (no e2e command, builds off) leaves the hold in place.
    await applyIntegrateVerdict(tracker, run(epic, "run-2"), result({ verdict: "not_run" }), AT);
    expect((await get(epic)).stage).toBe("ready_for_review");

    await expect(service.move("ai", epic.id, "done", "andy")).rejects.toMatchObject({
      code: "invalid_transition",
    });
    const closed = await service.move("ai", epic.id, "done", "andy", {
      force: true,
      reason: "e2e can't run here",
    });

    expect(closed.stage).toBe("done");
  });

  it("GivenAnEpicStillInProgress_WhenAndyForcesItDone_ThenItIsRefused", async () => {
    const epic = await mergedEpic();
    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);
    expect((await get(epic)).stage).toBe("in_progress");

    await expect(
      service.move("ai", epic.id, "done", "andy", { force: true }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
  });

  it("GivenTheBugTicketIsDone_WhenTheFailedRunIsReplayed_ThenNoNewTicketOpens", async () => {
    const epic = await mergedEpic();
    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);
    const [bug] = await bugs(epic);
    await moveTo(bug!, "done");

    await applyIntegrateVerdict(tracker, run(epic), result({ failures: SAME_CAUSE }), AT);

    expect(await bugs(epic)).toHaveLength(1);
    expect((await get(epic)).stage).toBe("ready_for_review");
  });

  it("GivenTwoCausesWithTheSameTests_WhenApplied_ThenEachCauseGetsATicket", async () => {
    const epic = await mergedEpic();
    const failures = [
      { tests: ["login works"], cause: "The API returns 500.", log: "" },
      { tests: ["login works"], cause: "The page times out.", log: "" },
    ];

    await applyIntegrateVerdict(tracker, run(epic), result({ failures }), AT);

    const opened = await bugs(epic);
    expect(opened).toHaveLength(2);
    expect(opened[1]!.body).toContain("The page times out.");
  });

  it("GivenARunThatDidntRun_WhenApplied_ThenTheEpicIsLeftAlone", async () => {
    const epic = await mergedEpic();
    const { note } = await applyIntegrateVerdict(
      tracker,
      run(epic),
      result({ verdict: "not_run" }),
      AT,
    );
    expect(note).toBe("");
    expect(await get(epic)).toMatchObject({ stage: "done" });
    expect((await get(epic)).e2e ?? null).toBeNull();
  });
});

describe("e2e bug ticket helpers", () => {
  it("GivenAFailWithNoFailuresListed_WhenGrouped_ThenOneGroupNamesTheCommand", () => {
    const groups = groupFailures(result());
    expect(groups).toEqual([
      {
        tests: ["the e2e command (pnpm test:e2e)"],
        cause: "2 of 14 e2e tests failed.",
        log: "2 failed",
      },
    ]);
  });

  it("GivenManyLongTestNames_WhenTitled_ThenTheTitleIsCutAndCountsTheRest", () => {
    const tests = Array.from({ length: 12 }, (_, i) => `a fairly long e2e test name ${i}`);
    const title = e2eBugTitle(tests);
    expect(title.length).toBeLessThan(200);
    expect(title).toMatch(/^E2E fails: a fairly long e2e test name 0, .* and \d+ more$/);
  });

  it("GivenAResultWithFailures_WhenChecked_ThenItKeepsThem", () => {
    const checked = integrateResult({ ...result({ failures: SAME_CAUSE }), blockers: [] });
    expect("output" in checked && checked.output.failures).toHaveLength(2);
  });
});
