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
  needsYouWeekText,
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
        flagEvent("c", daysAgo(1), system("merge_hold", daysAgo(1))),
      ]),
      ...needsYouRaises({ id: "d", title: "D" }, [flagEvent("d", daysAgo(4), failed(daysAgo(4)))]),
      // Last week: counted only in its total.
      ...needsYouRaises({ id: "e", title: "E" }, [
        flagEvent("e", daysAgo(9), system("merge_hold", daysAgo(9))),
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
      ["merge_hold", 0, 0, 1],
      ["task_failed", 0, 0, 1],
      ["verify_cap", 0, 1, 0],
      ["verifying_stuck", 1, 0, 0],
    ]);
    const text = needsYouWeekText(report);
    expect(text).toContain("4 Needs-you rows this week, 2 last week");
    expect(text).toContain("Autopilot is off.");
    expect(text).toContain("settled 1, would be settled 0, needs Andy 0");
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
    expect(NEEDS_YOU_WEEK_TICKET_MAX).toBeGreaterThan(0);
  });

  it("GivenDays_WhenAskedForTheReportDay_ThenOnlyMondayInTheTimeZone", () => {
    expect(isNeedsYouWeekDay(new Date("2026-12-14T15:00:00Z"), "America/Denver")).toBe(true);
    // Monday 03:00 UTC is still Sunday evening in Denver.
    expect(isNeedsYouWeekDay(new Date("2026-12-14T03:00:00Z"), "America/Denver")).toBe(false);
  });
});
