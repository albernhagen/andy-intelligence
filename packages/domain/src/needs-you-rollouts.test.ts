import { describe, expect, it } from "vitest";
import type { Question, Ticket } from "@andy/contracts";
import { groupCountIn, inboxCards, summaryIn, waitingCounts } from "./inbox-order";
import { rolloutLine, rolloutOf, rolloutView } from "./needs-you-rollouts";

const AT = "2026-12-20T10:00:00.000Z";

const flagged = (id: string, projectId: string, title: string, note = "it failed") =>
  ({
    id,
    projectId,
    key: `${projectId.toUpperCase()}-${id.replace(/\D/g, "") || "1"}`,
    title,
    type: "chore",
    stage: "ready",
    rank: id,
    archived: false,
    needsAttention: true,
    needsYouReason: {
      kind: "task_failed",
      step: "build",
      reason: note,
      at: AT,
      runId: null,
    },
  }) as unknown as Ticket;

const question = (id: string, ticketId: string, projectId: string) =>
  ({ id, ticketId, projectId, urgency: "normal", createdAt: AT, text: "Which?" }) as Question;

const SETTINGS = "Platform GitHub settings not applied";
const MANUAL = "Manual update: Move the lint config";

describe("rollout rows (AI-1058)", () => {
  it("GivenUpdateTicketTitles_WhenReadForARollout_ThenEachMapsToItsRolloutAndOthersToNone", () => {
    expect(rolloutOf({ title: SETTINGS })).toMatchObject({ kind: "version" });
    expect(rolloutOf({ title: "Baseline GitHub settings not applied" })).toMatchObject({
      kind: "version",
    });
    expect(rolloutOf({ title: MANUAL })).toEqual({
      kind: "manual_update",
      key: "Move the lint config",
      title: MANUAL,
    });
    expect(rolloutOf({ title: "Catch up: Move the lint config" })?.key).toBe(
      "Move the lint config",
    );
    expect(rolloutOf({ title: "Fix the login page" })).toBeNull();
    expect(rolloutOf({ title: "Manual update: " })).toBeNull();
    expect(rolloutOf(undefined)).toBeNull();
  });

  it("GivenThreeProjectsFailingOneManualUpdate_WhenListed_ThenOneRowNamesEachProjectAndCause", () => {
    const data = {
      questions: [question("q1", "c1", "gamma")],
      tickets: [
        flagged("a1", "alpha", MANUAL, "lint broke"),
        flagged("b1", "beta", MANUAL, "tests broke"),
        flagged("c1", "gamma", MANUAL),
        flagged("x1", "alpha", "Fix the login page"),
      ],
    };
    const { active } = inboxCards(data);
    expect(active.filter((c) => c.rollout)).toHaveLength(1);
    expect(active).toHaveLength(2);
    const row = active.find((c) => c.rollout);
    expect(row?.rollout?.title).toBe(MANUAL);
    expect(row?.rollout?.projects.map((p) => [p.projectId, p.ticketKey, p.cause])).toEqual(
      expect.arrayContaining([
        ["alpha", "ALPHA-1", "The build task failed: lint broke"],
        ["beta", "BETA-1", "The build task failed: tests broke"],
        ["gamma", "GAMMA-1", "1 open question"],
      ]),
    );
    expect(rolloutLine(row?.rollout?.projects ?? [])).toContain("BETA-1: ");
    // MCP's shape: the ticket key and cause per project, no internal ticket ids.
    expect(row?.rollout && rolloutView(row.rollout).projects[0]).toEqual({
      projectId: row?.projectId,
      ticket: row?.ticket?.key,
      cause: row?.rollout?.projects[0]?.cause,
    });
  });

  it("GivenSettingsAndManualUpdateTickets_WhenListed_ThenOneRowPerRollout", () => {
    const data = {
      questions: [],
      tickets: [
        flagged("a1", "alpha", SETTINGS),
        flagged("b1", "beta", SETTINGS),
        flagged("a2", "alpha", MANUAL),
        flagged("b2", "beta", "Manual update: Another change"),
      ],
    };
    const titles = inboxCards(data).active.map((c) => c.rollout?.title);
    expect(titles).toHaveLength(3);
    expect(new Set(titles)).toEqual(
      new Set(["Platform files update", MANUAL, "Manual update: Another change"]),
    );
  });

  it("GivenOnlyOneProjectReadable_WhenListed_ThenTheRowNamesOnlyThatProject", () => {
    // The API lists only readable projects' tickets; the row names only what it was given.
    const data = { questions: [], tickets: [flagged("a1", "alpha", MANUAL)] };
    const [row] = inboxCards(data).active;
    expect(row?.rollout?.projects.map((p) => p.projectId)).toEqual(["alpha"]);
  });

  it("GivenAProjectScope_WhenListed_ThenTheRowHoldsOnlyThatProject", () => {
    const data = {
      questions: [],
      tickets: [flagged("a1", "alpha", MANUAL), flagged("b1", "beta", MANUAL)],
    };
    const { active } = inboxCards(data, "beta");
    expect(active.map((c) => c.rollout?.projects.map((p) => p.projectId))).toEqual([["beta"]]);
  });

  it("GivenOneDoneAndOneOpenTicket_WhenListed_ThenTheRowIsActiveAndHoldsBoth", () => {
    const done = { ...flagged("a1", "alpha", MANUAL), stage: "done" } as Ticket;
    const data = { questions: [], tickets: [done, flagged("b1", "beta", MANUAL)] };
    const { active, stale } = inboxCards(data);
    expect(stale).toEqual([]);
    expect(active.map((c) => c.rollout?.projects.length)).toEqual([2]);
  });

  it("GivenARolloutAcrossProjects_WhenCounted_ThenTheTotalCountsItsRowOnceAndEachProjectOnce", () => {
    const data = {
      questions: [],
      tickets: [
        flagged("a1", "alpha", MANUAL),
        flagged("b1", "beta", MANUAL),
        flagged("c1", "gamma", MANUAL),
        flagged("x1", "alpha", "Fix the login page"),
      ],
    };
    const counts = waitingCounts(data);
    expect(counts.total).toBe(inboxCards(data).active.length);
    expect(counts.total).toBe(2);
    expect(Object.fromEntries(counts.byProject)).toEqual({ alpha: 2, beta: 1, gamma: 1 });
    expect(groupCountIn(counts, "failed")).toBe(2);
    expect(groupCountIn(counts, "failed", "beta")).toBe(1);
    // The summary's parts still add up to the total.
    const summary = summaryIn(counts);
    expect(summary.routine + summary.judgement).toBe(counts.total);
  });
});
