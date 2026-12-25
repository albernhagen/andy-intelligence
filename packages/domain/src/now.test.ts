import type { BoardTicket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { MAX_NOW_ENTRIES, STUCK_AFTER_MINUTES, nowSince, nowStrip, type NowBoard } from "./now";

type Over = Partial<Omit<BoardTicket, "summary">> & { summary?: Partial<BoardTicket["summary"]> };

const NOW = new Date("2026-12-07T18:00:00.000Z");
const SINCE = new Date("2026-12-07T07:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const ticket = (n: number, { summary, ...over }: Over = {}): BoardTicket =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Ticket ${n}`,
    type: "feature",
    parentId: null,
    stage: "backlog",
    rank: String(n).padStart(10, "0"),
    archived: false,
    needsAttention: false,
    blockedBy: [],
    upNextRank: null,
    updatedAt: minutesAgo(120),
    ...over,
    summary: { openQuestions: 0, run: null, pullRequest: null, worker: "agent", ...summary },
  }) as BoardTicket;

const run = (startedAt: string | null, createdAt = minutesAgo(200)) =>
  ({ id: "r1", step: "build", status: "running", startedAt, createdAt }) as const;

const board = (...tickets: BoardTicket[]): NowBoard[] => [
  { project: { id: "ai", key: "AI" }, tickets },
];
const strip = (...tickets: BoardTicket[]) => nowStrip(board(...tickets), NOW, SINCE);

describe("nowStrip", () => {
  it("GivenTicketsWithTasks_WhenRead_ThenRunningListsThemLongestFirst", () => {
    const s = strip(
      ticket(1, { stage: "in_progress", summary: { run: run(minutesAgo(5)) } }),
      ticket(2, { stage: "in_progress", summary: { run: run(null, minutesAgo(40)) } }),
    );
    expect(s.running.map((r) => [r.ticketKey, r.step, r.since])).toEqual([
      ["AI-2", "build", minutesAgo(40)],
      ["AI-1", "build", minutesAgo(5)],
    ]);
    expect(s.running[0]).toMatchObject({ projectId: "ai", projectKey: "AI", runId: "r1" });
    expect(s.stuck).toEqual([]);
  });

  it("GivenAQuietAgentTicketInProgress_WhenRead_ThenItIsStuck", () => {
    const s = strip(ticket(1, { stage: "in_progress" }));
    expect(s.stuck).toEqual([
      {
        projectId: "ai",
        projectKey: "AI",
        ticketKey: "AI-1",
        title: "Ticket 1",
        reason: "no_task",
        stage: "in_progress",
        quietSince: minutesAgo(120),
      },
    ]);
  });

  // AI-1246: a task past its time cap is not running: it is stuck, with its task to restart.
  it("GivenATaskPastItsDeadline_WhenRead_ThenItIsStuckNotRunning", () => {
    const overdue = {
      ...run(minutesAgo(50 * 24 * 60)),
      step: "refine" as const,
      deadline: minutesAgo(5),
    };
    const s = strip(
      ticket(1, { stage: "backlog", updatedAt: minutesAgo(1), summary: { run: overdue } }),
      ticket(2, {
        stage: "in_progress",
        summary: { run: { ...run(minutesAgo(5)), deadline: null } },
      }),
    );
    expect(s.running.map((r) => r.ticketKey)).toEqual(["AI-2"]);
    expect(s.stuck).toEqual([
      {
        projectId: "ai",
        projectKey: "AI",
        ticketKey: "AI-1",
        title: "Ticket 1",
        stage: "backlog",
        reason: "task_overdue",
        runId: "r1",
        step: "refine",
        quietSince: minutesAgo(50 * 24 * 60),
      },
    ]);
    expect(s.counts).toEqual({ running: 1, stuck: 1, shipped: 0 });
  });

  it("GivenATicketTheSystemOrAndyHolds_WhenRead_ThenItIsNotStuck", () => {
    const s = strip(
      ticket(1, { stage: "in_progress", needsAttention: true }),
      ticket(2, { stage: "in_progress", summary: { openQuestions: 1 } }),
      ticket(3, { stage: "in_progress", summary: { worker: "me" } }),
      ticket(4, { stage: "in_progress", updatedAt: minutesAgo(STUCK_AFTER_MINUTES - 1) }),
      ticket(5, { stage: "in_progress", archived: true }),
      ticket(6, { stage: "in_progress", type: "epic" }),
      ticket(7, {
        stage: "ready_for_review",
        summary: {
          pullRequest: { number: 7, url: "https://github.com/o/r/pull/7", state: "open" },
        },
      }),
    );
    expect(s.stuck).toEqual([]);
    expect(s.counts).toEqual({ running: 0, stuck: 0, shipped: 0 });
  });

  it("GivenInReviewWithNoOpenPr_WhenRead_ThenItIsStuck", () => {
    expect(strip(ticket(1, { stage: "ready_for_review" })).stuck[0]).toMatchObject({
      stage: "ready_for_review",
      reason: "no_open_pr",
    });
  });

  it("GivenTicketsMergedOrDone_WhenRead_ThenOnlyThoseSinceTheStartOfTheDayAreShippedNewestFirst", () => {
    const s = strip(
      ticket(1, { stage: "done", updatedAt: minutesAgo(30) }),
      ticket(2, { stage: "verifying", updatedAt: minutesAgo(10) }),
      ticket(3, { stage: "done", updatedAt: "2026-12-06T23:00:00.000Z" }),
      ticket(4, { stage: "cancelled", updatedAt: minutesAgo(5) }),
    );
    expect(s.shipped.map((t) => [t.ticketKey, t.stage])).toEqual([
      ["AI-2", "verifying"],
      ["AI-1", "done"],
    ]);
    expect(s.since).toBe(SINCE.toISOString());
  });

  it("GivenMoreThanTheCap_WhenRead_ThenListsAreCutAndCountsAreNot", () => {
    const many = Array.from({ length: MAX_NOW_ENTRIES + 3 }, (_, i) =>
      ticket(i + 1, { stage: "in_progress" }),
    );
    const s = strip(...many);
    expect(s.stuck).toHaveLength(MAX_NOW_ENTRIES);
    expect(s.counts.stuck).toBe(MAX_NOW_ENTRIES + 3);
  });
});

describe("nowSince", () => {
  it("GivenNoTime_WhenResolved_ThenItIs24HoursAgo", () => {
    expect(nowSince(undefined, NOW).toISOString()).toBe(minutesAgo(24 * 60));
  });

  it("GivenATimeOutsideTheWindow_WhenResolved_ThenItIsClampedToAWeekAndNow", () => {
    expect(nowSince("2020-01-01T00:00:00Z", NOW).toISOString()).toBe(minutesAgo(7 * 24 * 60));
    expect(nowSince("2030-01-01T00:00:00Z", NOW).toISOString()).toBe(NOW.toISOString());
    expect(nowSince(SINCE.toISOString(), NOW)).toEqual(SINCE);
  });
});
