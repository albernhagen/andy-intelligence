import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { TASK_EVAL_LIMITS } from "@andy/contracts";
import { taskEvalCandidate } from "@andy/contracts/testing";
import { DEFAULT_ROUTE } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { offersEvalCase } from "./AddEvalCase";

/** AI-1195: Add as eval case on a past agent task's page, over the real API in-process. */

const START = "c".repeat(40);

async function endedBuild(startSha: string | null) {
  const h = renderApp("/", { githubConnected: true });
  await h.tracker.createProject({
    name: "AI",
    key: "AI",
    repos: ["albernhagen/andy-intelligence"],
  });
  const ticket = await h.tracker.createTicket("ai", { type: "feature", title: "Board" }, "andy");
  const run = await h.runs.create({
    projectId: "ai",
    ticketId: ticket.id,
    step: "build",
    route: DEFAULT_ROUTE,
    tier: null,
  });
  await h.runs.update(run.id, { status: "failed", endedAt: "2026-12-20T10:00:00.000Z", startSha }, [
    "queued",
  ]);
  await h.router.navigate({ to: `/p/ai/runs/${run.id}` });
  await h.router.invalidate();
  return { h, run, ticket };
}

describe("Add as eval case (AI-1195)", () => {
  it("GivenAnEndedBuildWithAStartingCommit_WhenAndyAddsIt_ThenAnActiveCasePinnedThereIsStored", async () => {
    const { h, run, ticket } = await endedBuild(START);

    await h.user.click(await screen.findByRole("button", { name: "Add as eval case" }, PAGE_LOAD));

    expect((await screen.findByRole("status")).textContent).toBe(
      `Added ${ticket.key}'s build task as an eval case, pinned to ccccccc.`,
    );
    expect(await h.taskEvals.listCandidates(5)).toMatchObject([
      { source: "agent_task", step: "build", runId: run.id, baseSha: START, state: "active" },
    ]);
  });

  it("GivenATwentyCaseProject_WhenAndyAddsATask_ThenTheLineSaysWhichCaseItReplaced", async () => {
    const { h, ticket } = await endedBuild(START);
    for (let i = 0; i < TASK_EVAL_LIMITS.activeCasesPerProject; i++) {
      await h.taskEvals.putCandidate(
        taskEvalCandidate({
          id: `ai_AI-${100 + i}`,
          ticketKey: `AI-${100 + i}`,
          createdAt: `2026-12-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        }),
      );
    }

    await h.user.click(await screen.findByRole("button", { name: "Add as eval case" }, PAGE_LOAD));

    expect((await screen.findByRole("status")).textContent).toBe(
      `Added ${ticket.key}'s build task as an eval case, pinned to ccccccc. It replaced AI-100, the oldest active case: a project keeps at most 20.`,
    );
    expect(await h.taskEvals.getCandidate("ai_AI-100")).toMatchObject({ state: "retired" });
  });

  it("GivenATaskAlreadyACase_WhenAndyAddsItAgain_ThenTheRefusalSaysWhy", async () => {
    const { h } = await endedBuild(START);
    const button = await screen.findByRole("button", { name: "Add as eval case" }, PAGE_LOAD);
    await h.user.click(button);
    await screen.findByRole("status");

    await h.user.click(button);

    expect((await screen.findByRole("alert")).textContent).toMatch(/already an active case/);
    expect(await h.taskEvals.listCandidates(5)).toHaveLength(1);
  });

  it("GivenATaskWithNoStartingCommit_ThenThePageDoesNotOfferTheAction", async () => {
    await endedBuild(null);

    await screen.findByText("Agent task ·", { exact: false }, PAGE_LOAD);
    expect(screen.queryByRole("button", { name: "Add as eval case" })).toBeNull();
  });

  it("GivenOtherTasks_ThenThePageOffersTheActionOnlyOnEndedTicketBuildRefineAndFixTasks", () => {
    const ended = {
      status: "succeeded",
      ticketId: "t",
      evalCase: null,
      startSha: START,
      fixRun: null,
    } as const;
    expect(offersEvalCase({ ...ended, step: "refine" })).toBe(true);
    expect(offersEvalCase({ ...ended, step: "fix" })).toBe(true);
    expect(offersEvalCase({ ...ended, step: "build", startSha: null })).toBe(false);
    expect(offersEvalCase({ ...ended, step: "sync" })).toBe(false);
    expect(offersEvalCase({ ...ended, step: "build", status: "running" })).toBe(false);
    expect(offersEvalCase({ ...ended, step: "build", ticketId: null })).toBe(false);
  });
});
