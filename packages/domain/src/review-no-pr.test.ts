import {
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type NewTicket,
  type Project,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MOVE_REASON, moveChoice, moveFlag } from "./autopilot-moves";
import { CAUSE_RULES, systemReasonOf } from "./needs-you-reason";
import { ROUTINE_CAUSES } from "./needs-you-summary";
import { TicketService } from "./tickets";
import { REVIEW_NO_PR_MS, REVIEW_NO_PR_NOTE, VerifyingChecks } from "./verifying";

/**
 * AI-1012 (ADR-0351): a ticket with no PR never waits silently in Ready for review. A session
 * can't park it there, a hand move in is flagged an hour later, and Autopilot moves the flag on.
 */

const spike: NewTicket = {
  type: "spike",
  title: "Review the finished experience",
  body: "Walk the app and file findings.",
  acceptanceCriteria: ["Every finding is filed as a ticket"],
  size: "M",
  sizeReason: "a full walk of the app",
};

const PR = { number: 7, url: "https://github.com/a/b/pull/7" };

let tracker: InMemoryWorkTracker;
let queue: InMemoryWatchdogQueue;
let checks: VerifyingChecks;
let service: TicketService;
let project: Project;
let clock: number;
const now = () => new Date(clock);

beforeEach(async () => {
  clock = Date.parse("2026-12-20T08:00:00.000Z");
  tracker = new InMemoryWorkTracker(() => new Date(clock));
  queue = new InMemoryWatchdogQueue();
  checks = new VerifyingChecks(tracker, queue, now);
  service = new TicketService(tracker, null, null, now, null, undefined, (t) =>
    t.stage === "ready_for_review" ? checks.enteredReview(t) : checks.entered(t),
  );
  project = await tracker.createProject({ name: "AI", key: "AI" });
});

async function at(stage: "in_progress" | "ready_for_review"): Promise<Ticket> {
  const t = await service.create(project.id, spike, "andy");
  return service.move(project.id, t.id, stage, "andy", { force: true });
}
const reload = async (t: Ticket) => (await tracker.getTicket(project.id, t.id))!;

describe("a session's move of a ticket with no PR (AI-1012)", () => {
  it("GivenNoOpenPr_WhenASessionMovesItToReadyForReview_ThenRefusedNamingTheMoveToDone", async () => {
    const t = await at("in_progress");
    await expect(service.moveBySession(t.key, "ready_for_review", "andy")).rejects.toThrow(
      "has no open PR, so Ready for review would wait on nothing",
    );
    expect((await reload(t)).stage).toBe("in_progress");
  });

  it("GivenAnOpenPr_WhenASessionMovesItToReadyForReview_ThenMoved", async () => {
    const t = await at("in_progress");
    await tracker.linkPullRequest(project.id, t.id, { ...PR, state: "open" }, "system");
    expect((await service.moveBySession(t.key, "ready_for_review", "andy")).stage).toBe(
      "ready_for_review",
    );
  });

  it("GivenNoPr_WhenASessionMovesItFromInProgressToDone_ThenDoneThroughReview", async () => {
    const t = await at("in_progress");
    expect((await service.moveBySession(t.key, "done", "andy")).stage).toBe("done");
    const moves = (await tracker.listEvents(project.id, t.id))
      .filter((e) => e.kind === "stage_changed")
      .slice(-2)
      .map((e) => [e.data.to, e.data.forced]);
    expect(moves).toEqual([
      ["ready_for_review", false],
      ["done", false],
    ]);
  });

  it("GivenAnOpenPr_WhenASessionMovesItFromInProgressToDone_ThenRefusedTheMergeMovesIt", async () => {
    const t = await at("in_progress");
    await tracker.linkPullRequest(project.id, t.id, { ...PR, state: "open" }, "system");
    await expect(service.moveBySession(t.key, "done", "andy")).rejects.toThrow("PR #7 is open");
    expect((await reload(t)).stage).toBe("in_progress");
  });

  it("GivenAnAgentTaskInFlight_WhenASessionMovesItToDone_ThenRefused", async () => {
    const activeForTicket = vi.fn(async () => [{ id: "run-1" } as Run]);
    service = new TicketService(tracker, { cancelForTicket: vi.fn(), activeForTicket });
    const t = await at("in_progress");
    await expect(service.moveBySession(t.key, "done", "andy")).rejects.toThrow(
      "agent task run-1 is in flight",
    );
    expect((await reload(t)).stage).toBe("in_progress");
  });
});

describe("the no-PR check on Ready for review (AI-1012)", () => {
  it("GivenAHandMoveIntoReview_WhenMoved_ThenACheckIsQueuedAnHourLater", async () => {
    await at("ready_for_review");
    const [queued] = [...queue.queued.values()];
    expect(queued).toMatchObject({
      kind: "verifying",
      at: new Date(clock + REVIEW_NO_PR_MS).toISOString(),
    });
  });

  it("GivenNoPrAfterAnHour_WhenChecked_ThenFlaggedReviewNoPrWithACommentAndAutopilotsPass", async () => {
    const afterFlag = vi.fn(async () => undefined);
    checks = new VerifyingChecks(tracker, queue, now, afterFlag);
    const t = await at("ready_for_review");
    clock += REVIEW_NO_PR_MS + 1000;
    expect(await checks.check(project.id, t.id)).toBe("flagged");
    const flagged = await reload(t);
    expect(flagged.needsAttention).toBe(true);
    expect(flagged.needsYouReason).toMatchObject({ kind: "system", cause: "review_no_pr" });
    const events = await tracker.listEvents(project.id, t.id);
    expect(events.some((e) => e.kind === "comment" && e.body === REVIEW_NO_PR_NOTE)).toBe(true);
    expect(afterFlag).toHaveBeenCalledWith(project.id);
  });

  it("GivenAnOpenPr_WhenChecked_ThenLeftForTheMerge", async () => {
    const t = await at("ready_for_review");
    await tracker.linkPullRequest(project.id, t.id, { ...PR, state: "open" }, "system");
    clock += REVIEW_NO_PR_MS + 1000;
    expect(await checks.check(project.id, t.id)).toBe("has_pr");
    expect((await reload(t)).needsAttention).toBe(false);
  });

  it("GivenAnAgentTaskInFlight_WhenChecked_ThenNotFlaggedAndCheckedAgainAnHourLater", async () => {
    const active = vi.fn(async () => [{ id: "run-1" }]);
    checks = new VerifyingChecks(tracker, queue, now, null, active);
    const t = await at("ready_for_review");
    clock += REVIEW_NO_PR_MS + 1000;
    expect(await checks.check(project.id, t.id)).toBe("task_running");
    expect((await reload(t)).needsAttention).toBe(false);
    expect([...queue.queued.values()].map((c) => c.at)).toContain(
      new Date(clock + REVIEW_NO_PR_MS).toISOString(),
    );
    active.mockResolvedValue([]);
    clock += REVIEW_NO_PR_MS;
    expect(await checks.check(project.id, t.id)).toBe("flagged");
  });

  it("GivenAnEarlyDelivery_WhenChecked_ThenEarlySoTheQueueRetries", async () => {
    const t = await at("ready_for_review");
    clock += REVIEW_NO_PR_MS - 60_000;
    expect(await checks.check(project.id, t.id)).toBe("early");
    expect((await reload(t)).needsAttention).toBe(false);
  });

  it("GivenATicketThatLeftReview_WhenChecked_ThenLeftAlone", async () => {
    const t = await at("ready_for_review");
    await service.move(project.id, t.id, "done", "andy");
    clock += REVIEW_NO_PR_MS + 1000;
    expect(await checks.check(project.id, t.id)).toBe("left");
  });
});

describe("Autopilot and the inbox on a review_no_pr flag (AI-1012)", () => {
  const flagged = (stage: Ticket["stage"]) =>
    ({
      id: "t1",
      key: "AI-1",
      title: "Review",
      stage,
      archived: false,
      needsAttention: true,
      needsYouReason: systemReasonOf("review_no_pr", REVIEW_NO_PR_NOTE, new Date(clock)),
    }) as Ticket;
  const ctx = { enabled: true, undone: new Set<string>(), lastDay: 0 };

  it("GivenTheFlagInReadyForReview_WhenChosen_ThenAutopilotMovesItToDone", () => {
    expect(moveChoice(flagged("ready_for_review"), ctx)).toEqual({
      act: true,
      kind: "move_to_done",
      reason: MOVE_REASON.review_no_pr,
    });
  });

  it("GivenTheFlagOutsideReadyForReview_WhenRead_ThenNotAMoveFlag", () => {
    expect(moveFlag(flagged("in_progress"))).toBeNull();
    expect(moveFlag(flagged("verifying"))).toBeNull();
  });

  it("GivenTheCause_WhenRead_ThenItsButtonIsMoveToDoneInTheToDoneCluster", () => {
    expect(CAUSE_RULES.review_no_pr.action.kind).toBe("move");
    expect(ROUTINE_CAUSES.review_no_pr).toBe("to_done");
  });
});
