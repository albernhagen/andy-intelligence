import { describe, expect, it } from "vitest";
import {
  InMemoryAutopilotLog,
  InMemoryWorkTracker,
  type AutopilotAction,
  type NeedsYouReason,
  type TicketEvent,
} from "@andy/contracts";
import {
  NEEDS_YOU_WEEK_TICKET_MAX,
  NeedsYouWeekly,
  autopilotRuleCovers,
  isNeedsYouWeekDay,
  needsYouRaises,
  needsYouWeek,
  needsYouWeekCauseLines,
  needsYouWeekCounts,
  needsYouWeekHeadline,
  needsYouWeekOnMonday,
} from "./needs-you-weekly";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

const system = (cause: string, at: string) =>
  ({ kind: "system", cause, note: "n", at }) as NeedsYouReason;
const failed = (at: string, platform = false) =>
  ({
    kind: "task_failed",
    step: "build",
    runId: "run-1",
    reason: "It failed",
    logUrl: null,
    at,
    failure: { cause: platform ? "executor_limit" : "checks_failed", evidence: "x", platform },
  }) as NeedsYouReason;

let n = 0;
const flagEvent = (ticketId: string, at: string, reason: NeedsYouReason | null): TicketEvent => ({
  id: `e${++n}`,
  ticketId,
  kind: "fields_changed",
  actor: "system",
  runId: null,
  body: null,
  data: {
    diff: {
      needsAttention: { from: false, to: true },
      ...(reason ? { needsYouReason: { from: null, to: reason } } : {}),
    },
  },
  createdAt: at,
});
const clearEvent = (ticketId: string, at: string): TicketEvent => ({
  ...flagEvent(ticketId, at, null),
  data: {
    diff: { needsAttention: { from: true, to: false }, needsYouReason: { from: {}, to: null } },
  },
});
const action = (
  ticketId: string,
  at: string,
  extra: Partial<AutopilotAction> = {},
): AutopilotAction => ({
  id: `a${++n}`,
  projectId: "ai",
  kind: "move_to_done",
  subject: { type: "ticket", id: ticketId, title: `AI-1: t` },
  reason: "r",
  at,
  pullRequest: null,
  undoneAt: null,
  undoneBy: null,
  ...extra,
});

describe("weekly Needs-you report", () => {
  it("GivenFlagHistory_WhenRaisesRead_ThenEachRaiseAndNewReasonIsARowButAClearIsNot", () => {
    const events = [
      flagEvent("t1", daysAgo(3), system("verifying_stuck", daysAgo(3))),
      clearEvent("t1", daysAgo(2)),
      flagEvent("t1", daysAgo(1), failed(daysAgo(1))),
    ];
    const raises = needsYouRaises({ id: "t1", title: "Fix it" }, events);
    expect(raises.map((r) => [r.cause, r.rule])).toEqual([
      ["verifying_stuck", true],
      ["task_failed", true],
    ]);
  });

  // AI-872: a PR only Andy merges is a To merge row, so the weekly report leaves it out.
  it("GivenAMergeHoldFlag_WhenRaisesRead_ThenItIsNoRowButAQuestionAfterItIs", () => {
    const events = [
      flagEvent("t1", daysAgo(3), system("merge_hold", daysAgo(3))),
      flagEvent("t1", daysAgo(2), system("questions", daysAgo(2))),
    ];
    const raises = needsYouRaises({ id: "t1", title: "Bump" }, events);
    expect(raises.map((r) => r.cause)).toEqual(["questions"]);
  });

  // AI-872: the raise is read from the reason alone. A merge_hold flag left up after its PR
  // leaves the To merge list (stale) writes no new reason, so it is still no raise.
  it("GivenAStaleMergeHoldFlag_WhenRaisesRead_ThenItIsNoRow", () => {
    const events = [
      flagEvent("t1", daysAgo(5), system("merge_hold", daysAgo(5))),
      {
        ...flagEvent("t1", daysAgo(2), system("merge_hold", daysAgo(5))),
        data: { diff: { title: { to: "Bump hooks" } } },
      },
    ];
    expect(needsYouRaises({ id: "t1", title: "Bump" }, events)).toEqual([]);
  });

  it("GivenReasons_WhenRuleChecked_ThenOnlyMoveFlagsAndNonPlatformRefineOrBuildFailuresAreCovered", () => {
    const t = { title: "Add it" };
    expect(autopilotRuleCovers(system("verify_cap", NOW.toISOString()), t)).toBe(true);
    expect(autopilotRuleCovers(system("todo", NOW.toISOString()), t)).toBe(false);
    expect(autopilotRuleCovers(system("merge_hold", NOW.toISOString()), t)).toBe(false);
    expect(autopilotRuleCovers(failed(NOW.toISOString()), t)).toBe(true);
    expect(autopilotRuleCovers(failed(NOW.toISOString(), true), t)).toBe(false);
    // AI-901: a halting ticket is never Autopilot's.
    expect(autopilotRuleCovers(system("main_red_fix", NOW.toISOString()), t)).toBe(false);
  });

  it("GivenFixedFlagsAndLog_WhenReported_ThenRowsAreCountedByCauseAndOutcomeWithLastWeekBeside", () => {
    const raises = [
      ...needsYouRaises({ id: "a", title: "A" }, [
        flagEvent("a", daysAgo(2), system("verifying_stuck", daysAgo(2))),
      ]),
      ...needsYouRaises({ id: "b", title: "B" }, [
        flagEvent("b", daysAgo(3), system("verify_cap", daysAgo(3))),
      ]),
      ...needsYouRaises({ id: "c", title: "C" }, [
        flagEvent("c", daysAgo(1), system("sync_cap", daysAgo(1))),
      ]),
      ...needsYouRaises({ id: "d", title: "D" }, [flagEvent("d", daysAgo(4), failed(daysAgo(4)))]),
      // Last week: counted only in its total.
      ...needsYouRaises({ id: "e", title: "E" }, [
        flagEvent("e", daysAgo(9), system("sync_cap", daysAgo(9))),
      ]),
      ...needsYouRaises({ id: "f", title: "F" }, [
        flagEvent("f", daysAgo(10), system("todo", daysAgo(10))),
      ]),
    ];
    const actions = [
      action("a", daysAgo(1.5)),
      // Andy undid it: his again.
      action("d", daysAgo(3.5), { kind: "restart_task", undoneAt: daysAgo(3) }),
      // Before the row was raised: settles nothing.
      action("b", daysAgo(5)),
    ];
    const report = needsYouWeek({
      projectId: "ai",
      projectKey: "AI",
      autopilot: false,
      raises,
      actions,
      now: NOW,
    });
    expect(report.thisWeek).toEqual({ total: 4, settled: 1, wouldSettle: 1, needsAndy: 2 });
    expect(report.lastWeek).toEqual({ total: 2 });
    expect(report.causes.map((c) => [c.cause, c.settled, c.wouldSettle, c.needsAndy])).toEqual([
      ["sync_cap", 0, 0, 1],
      ["task_failed", 0, 0, 1],
      ["verify_cap", 0, 1, 0],
      ["verifying_stuck", 1, 0, 0],
    ]);
    expect(needsYouWeekHeadline(report)).toContain("4 Needs-you rows this week, 2 last week");
    expect(needsYouWeekCounts(report)).toContain("Autopilot is off.");
    expect(needsYouWeekCauseLines(report).join("\n")).toContain(
      "settled 1, would be settled 0, needs Andy 0",
    );
  });

  it("GivenATrackerAndLog_WhenReportRead_ThenItReadsTheSwitchAndCountsTheWeek", async () => {
    const tracker = new InMemoryWorkTracker(() => new Date(daysAgo(2)));
    const project = await tracker.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    const ticket = await tracker.createTicket(
      project.id,
      { type: "feature", title: "Check it" },
      "user:u1",
    );
    await tracker.updateTicket(
      project.id,
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: system("verifying_moved_by_hand", daysAgo(2)),
        },
      },
      "system",
    );
    const log = new InMemoryAutopilotLog();
    const report = await new NeedsYouWeekly(tracker, log, () => NOW).report(project.id);
    expect(report.autopilot).toBe(project.autopilot);
    expect(report.thisWeek).toEqual({ total: 1, settled: 0, wouldSettle: 1, needsAndy: 0 });
    expect(report.partial).toBe(false);
    expect(NEEDS_YOU_WEEK_TICKET_MAX).toBe(100);
  });

  it("GivenMoreChangedTicketsThanTheCap_WhenReportRead_ThenNewestAreKeptAndNoTrendIsShown", async () => {
    let clock = new Date(daysAgo(10));
    const tracker = new InMemoryWorkTracker(() => clock);
    const project = await tracker.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    // Three flagged tickets: one 10 days ago (last week), then two 2 and 1 days ago.
    for (const d of [10, 2, 1]) {
      clock = new Date(daysAgo(d));
      const t = await tracker.createTicket(project.id, { type: "feature", title: `T${d}` }, "u");
      await tracker.updateTicket(
        project.id,
        t.id,
        { fields: { needsAttention: true, needsYouReason: system("verify_cap", daysAgo(d)) } },
        "system",
      );
    }
    const log = new InMemoryAutopilotLog();
    const capped = await new NeedsYouWeekly(tracker, log, () => NOW, 2).report(project.id);
    expect(capped.partial).toBe(true);
    // The two newest tickets are read; the oldest (last week's row) dropped.
    expect(capped.thisWeek.total).toBe(2);
    expect(capped.lastWeek.total).toBe(0);
    expect(needsYouWeekHeadline(capped)).not.toContain("last week,");
    expect(needsYouWeekHeadline(capped)).toContain("not compared with last week");
    expect(needsYouWeekCounts(capped)).toContain("Partial:");

    const full = await new NeedsYouWeekly(tracker, log, () => NOW, 3).report(project.id);
    expect(full.partial).toBe(false);
    expect(needsYouWeekHeadline(full)).toBe("2 Needs-you rows this week, 1 last week");
  });

  it("GivenTheDigestClock_WhenTheWeeklySourceIsRead_ThenOnlyMondayGetsAReportEndingAtThatClock", async () => {
    const asked: Date[] = [];
    const weekly = {
      report: async (projectId: string, at?: Date) => {
        asked.push(at!);
        return needsYouWeek({
          projectId,
          projectKey: "AI",
          autopilot: true,
          raises: [],
          actions: [],
          now: at!,
        });
      },
    };
    const monday = new Date("2026-12-14T15:00:00Z");
    const tuesday = new Date("2026-12-15T15:00:00Z");
    expect(await needsYouWeekOnMonday(weekly, () => tuesday, "America/Denver")("ai")).toBeNull();
    expect(asked).toEqual([]);
    const report = await needsYouWeekOnMonday(weekly, () => monday, "America/Denver")("ai");
    expect(report?.to).toBe(monday.toISOString());
    expect(asked).toEqual([monday]);
    expect(await needsYouWeekOnMonday(undefined, () => monday, "America/Denver")("ai")).toBeNull();
  });

  it("GivenDays_WhenAskedForTheReportDay_ThenOnlyMondayInTheTimeZone", () => {
    expect(isNeedsYouWeekDay(new Date("2026-12-14T15:00:00Z"), "America/Denver")).toBe(true);
    // Monday 03:00 UTC is still Sunday evening in Denver.
    expect(isNeedsYouWeekDay(new Date("2026-12-14T03:00:00Z"), "America/Denver")).toBe(false);
  });
});
