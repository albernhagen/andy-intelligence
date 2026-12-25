import type { Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { subjectWorkflow, ticketWorkflow, type TicketWorkflowInput } from "./workflow-ticket";

/** AI-1246: a task past its time cap shows as stuck with Restart; a step waiting on Andy is paused. */

const NOW = new Date("2026-12-25T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const SETTINGS: TicketWorkflowInput["settings"] = {
  autoRefine: true,
  autoBuild: true,
  mergeMode: "all-clean",
  autoPlan: null,
};

function input(over: Partial<TicketWorkflowInput> = {}): TicketWorkflowInput {
  return {
    projectId: "ai",
    key: "AI-7",
    stage: "backlog",
    archived: false,
    upNext: true,
    needsAttention: false,
    advice: null,
    openQuestions: 0,
    run: null,
    pr: null,
    blockedBy: [],
    settings: SETTINGS,
    ...over,
  };
}

const refine = (deadline: string | null) => ({
  runId: "r1",
  since: minutesAgo(50 * 24 * 60),
  step: "refine",
  status: "running",
  deadline,
});

describe("ticketWorkflow past a task's time cap", () => {
  it("GivenARefinePastItsDeadline_WhenDerived_ThenItIsStuckWithARestart", () => {
    const w = ticketWorkflow(input({ run: refine(minutesAgo(60)) }), NOW);
    expect(w.actor).toBe("andy");
    expect(w.running).toMatchObject({ state: "stuck", href: "/p/ai/runs/r1" });
    expect(w.headline).toBe(
      "Stuck: the refine task ran past its time cap and never reported back.",
    );
    expect(w.action).toEqual({
      label: "Restart the refine task",
      href: "/p/ai/t/AI-7",
      do: "refine",
    });
    expect(w.steps.find((s) => s.key === "working")?.detail).toBe("Refine stuck");
  });

  it("GivenABuildPastItsDeadline_WhenDerived_ThenRestartStartsTheBuild", () => {
    const run = { ...refine(minutesAgo(1)), step: "build" };
    const w = ticketWorkflow(input({ stage: "in_progress", upNext: false, run }), NOW);
    expect(w.action).toMatchObject({ label: "Restart the build task", do: "build" });
  });

  it("GivenAStepRestartCannotTake_WhenStuck_ThenTheActionOpensTheTask", () => {
    const run = { ...refine(minutesAgo(1)), step: "sync" };
    const w = ticketWorkflow(input({ stage: "ready_for_review", upNext: false, run }), NOW);
    expect(w.running?.state).toBe("stuck");
    expect(w.action).toEqual({ label: "Open the update from main task", href: "/p/ai/runs/r1" });
  });

  it("GivenARunBeforeItsDeadline_WhenDerived_ThenItIsRunning", () => {
    const w = ticketWorkflow(input({ run: refine(minutesAgo(-10)) }), NOW);
    expect(w.actor).toBe("system");
    expect(w.running?.state).toBe("running");
    expect(w.headline).toBe("Refining now.");
  });
});

describe("ticketWorkflow while a step waits on Andy", () => {
  it("GivenARefineWithAnOpenQuestion_WhenDerived_ThenTheStripSaysItIsPaused", () => {
    const w = ticketWorkflow(input({ openQuestions: 1, run: refine(minutesAgo(-10)) }), NOW);
    expect(w.headline).toBe("Waits on 1 question.");
    expect(w.running).toMatchObject({
      label: "Refine paused: waits on your answer",
      state: "paused",
    });
    expect(w.steps.find((s) => s.key === "working")?.detail).toBe("Refine paused");
  });

  it("GivenABuildWithAnOpenQuestion_WhenDerived_ThenTheBuildStillShowsRunning", () => {
    const run = { ...refine(minutesAgo(-10)), step: "build" };
    const w = ticketWorkflow(
      input({ stage: "in_progress", upNext: false, openQuestions: 1, run }),
      NOW,
    );
    expect(w.running).toMatchObject({ label: "Building (agent task)", state: "running" });
    expect(w.steps.find((s) => s.key === "working")?.detail).not.toBe("Build paused");
  });

  it("GivenARefinePastItsDeadlineWithAnOpenQuestion_WhenDerived_ThenStuckWinsWithARestart", () => {
    const w = ticketWorkflow(input({ openQuestions: 1, run: refine(minutesAgo(60)) }), NOW);
    expect(w.running?.state).toBe("stuck");
    expect(w.action).toMatchObject({ label: "Restart the refine task", do: "refine" });
  });
});

describe("subjectWorkflow past a task's time cap", () => {
  const ticket = {
    id: "t7",
    projectId: "ai",
    key: "AI-7",
    type: "bug",
    parentId: null,
    stage: "backlog",
    archived: false,
    needsAttention: false,
    needsYouReason: null,
    blockedBy: [],
    acceptanceCriteria: [],
    upNextRank: "0000000001",
  } as unknown as Ticket;

  it("GivenTheTicketsOnlyActiveRunIsPastItsDeadline_WhenDerived_ThenTheStripShowsItStuck", () => {
    const w = subjectWorkflow(
      {
        ticket,
        project: {
          id: "ai",
          autoRefine: true,
          autoBuild: true,
          mergeMode: "all-clean",
          deployKind: "none",
        },
        tickets: [ticket],
        runs: [
          {
            id: "r1",
            step: "refine",
            status: "running",
            deadline: minutesAgo(60),
            startedAt: minutesAgo(50 * 24 * 60),
            createdAt: minutesAgo(50 * 24 * 60),
          },
        ],
        questions: [],
        breakdown: null,
        milestones: [],
        pr: null,
      },
      NOW,
    );
    expect(w.running?.state).toBe("stuck");
    expect(w.action?.do).toBe("refine");
  });
});
