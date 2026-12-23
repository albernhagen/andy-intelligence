import {
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  TASK_EVAL_LIMITS,
  type Run,
  type RunPatch,
} from "@andy/contracts";
import { taskEvalCandidate } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import { DEFAULT_ROUTE } from "./runs/shared";
import { startingCommitOf, taskCaseRefusal } from "./task-eval-task-cases";
import { TaskEvalService } from "./task-evals";

/** AI-1195 (ADR-0530): Andy adds a past agent task as an eval case. */

const ANDY = "user:andy" as const;
const START = "c".repeat(40);
const RED_HEAD = "d".repeat(40);
const NOW = new Date("2026-12-23T10:00:00.000Z");

async function setup() {
  const store = new InMemoryTaskEvalStore();
  const tracker = new InMemoryWorkTracker();
  const runs = new InMemoryRunStore();
  await tracker.createProject({ name: "AI", key: "AI", repos: ["o/r"] });
  const ticket = await tracker.createTicket("ai", { type: "feature", title: "Board" }, "andy");
  const service = new TaskEvalService(
    store,
    { startEvalCase: vi.fn() },
    tracker,
    null,
    null,
    "o/platform",
    () => NOW,
    undefined,
    runs,
  );
  const task = async (step: Run["step"], patch: RunPatch = {}) => {
    const r = await runs.create({
      projectId: "ai",
      ticketId: ticket.id,
      step,
      route: DEFAULT_ROUTE,
      tier: null,
    });
    return runs.update(r.id, { status: "failed", startSha: START, ...patch }, ["queued"]);
  };
  return { store, service, task, ticket };
}

const refusal = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(DomainError);
  return (err as DomainError).message;
};

describe("TaskEvalService.addCaseFromTask", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAnEndedBuild_WhenAndyAddsIt_ThenAnActiveCaseIsPinnedToItsStartingCommit", async () => {
    const { store, service, task, ticket } = await setup();
    const run = await task("build");

    const added = await service.addCaseFromTask(ANDY, "ai", run.id);

    expect(added.case).toMatchObject({
      id: `ai_task_${run.id}`,
      source: "agent_task",
      step: "build",
      runId: run.id,
      ticketKey: ticket.key,
      repo: "o/r",
      baseSha: START,
      knownGoodSha: null,
      failure: null,
      state: "active",
      acceptedBy: ANDY,
    });
    expect(added.retired).toEqual([]);
    expect(added.message).toBe(
      `Added ${ticket.key}'s build task as an eval case, pinned to ccccccc.`,
    );
    expect(await store.getCandidate(added.case.id)).toEqual(added.case);
  });

  it("GivenAFixTask_WhenAdded_ThenItIsPinnedToTheRedPrHeadItStartedFrom", async () => {
    const { service, task } = await setup();
    const run = await task("fix", {
      startSha: null,
      fixRun: {
        buildRunId: "b1",
        pullRequest: "https://github.com/o/r/pull/9",
        number: 9,
        branch: "agent/AI-1/b1",
        headSha: RED_HEAD,
        checks: ["ci"],
        outcome: null,
        answerable: false,
        pushedSha: null,
        reason: null,
      },
    });

    const added = await service.addCaseFromTask(ANDY, "ai", run.id);

    expect(added.case).toMatchObject({ step: "fix", baseSha: RED_HEAD, pullRequest: 9 });
  });

  it("GivenATaskWithNoStartingCommit_WhenAdded_ThenItIsRefusedWithTheReason", async () => {
    const { store, service, task } = await setup();
    const run = await task("refine", { startSha: null });

    expect(await refusal(service.addCaseFromTask(ANDY, "ai", run.id))).toMatch(
      /no recorded starting commit/,
    );
    expect(await store.listCandidates(5)).toEqual([]);
  });

  it("GivenAStepACaseCannotReplay_WhenAdded_ThenItIsRefusedNamingTheStep", async () => {
    const { service, task } = await setup();
    const run = await task("sync");

    expect(await refusal(service.addCaseFromTask(ANDY, "ai", run.id))).toBe(
      "Only a build, refine or fix task can become a case; this one is a sync task.",
    );
  });

  it("GivenTwentyActiveCases_WhenAndyAddsOne_ThenTheOldestRetiresAndTheMessageNamesIt", async () => {
    const { store, service, task } = await setup();
    for (let i = 0; i < TASK_EVAL_LIMITS.activeCasesPerProject; i++) {
      const day = String(i + 1).padStart(2, "0");
      await store.putCandidate(
        taskEvalCandidate({
          id: `ai_AI-${100 + i}`,
          ticketKey: `AI-${100 + i}`,
          createdAt: `2026-12-${day}T00:00:00.000Z`,
        }),
      );
    }
    const run = await task("build");

    const added = await service.addCaseFromTask(ANDY, "ai", run.id);

    expect(added.retired.map((r) => r.id)).toEqual(["ai_AI-100"]);
    expect(added.message).toMatch(
      /It replaced AI-100, the oldest active case: a project keeps at most 20\.$/,
    );
    expect(await store.getCandidate("ai_AI-100")).toMatchObject({
      state: "retired",
      stateReason: expect.stringContaining(added.case.ticketKey),
    });
    expect(await store.listActiveCandidates("ai")).toHaveLength(20);
  });

  it("GivenAnActiveCaseFromTheTask_WhenAddedAgain_ThenItIsRefused", async () => {
    const { service, task } = await setup();
    const run = await task("build");
    await service.addCaseFromTask(ANDY, "ai", run.id);

    expect(await refusal(service.addCaseFromTask(ANDY, "ai", run.id))).toMatch(
      /already an active case/,
    );
  });

  it("GivenSomeoneOtherThanTheOwner_WhenTheyAddACase_ThenItIsRefused", async () => {
    const { store, service, task } = await setup();
    const run = await task("build");

    const err = await service.addCaseFromTask(`agent:${run.id}`, "ai", run.id).catch((e) => e);

    expect(err).toMatchObject({ code: "forbidden" });
    expect(await store.listCandidates(5)).toEqual([]);
  });

  it("GivenAnotherProjectsTask_WhenAdded_ThenItReadsAsNotFound", async () => {
    const { service, task } = await setup();
    const run = await task("build");

    const err = await service.addCaseFromTask(ANDY, "medi", run.id).catch((e) => e);

    expect(err).toMatchObject({ code: "not_found" });
  });
});

describe("taskCaseRefusal", () => {
  const ended = {
    step: "build",
    status: "succeeded",
    startSha: START,
    fixRun: null,
    evalCase: null,
    ticketId: "t1",
  } as const;

  it("GivenAnEndedTicketBuildWithAStartingCommit_ThenNoRefusal", () => {
    expect(taskCaseRefusal(ended)).toBeNull();
  });

  it("GivenARunningTask_ThenItWaitsUntilTheTaskEnds", () => {
    expect(taskCaseRefusal({ ...ended, status: "running" })).toMatch(/hasn't ended/);
  });

  it("GivenAnEvalTask_ThenEvalTasksAreRefused", () => {
    const evalCase = { caseId: "c" } as unknown as Run["evalCase"];
    expect(taskCaseRefusal({ ...ended, evalCase })).toMatch(/eval task/);
  });

  it("GivenAFixWithoutItsPrRecord_ThenItFallsBackToTheReportedStart", () => {
    expect(startingCommitOf({ step: "fix", startSha: START, fixRun: null })).toBe(START);
  });
});
