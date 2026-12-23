import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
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

  it("GivenATaskWithNoStartingCommit_WhenAndyAddsIt_ThenTheRefusalSaysWhy", async () => {
    const { h } = await endedBuild(null);

    await h.user.click(await screen.findByRole("button", { name: "Add as eval case" }, PAGE_LOAD));

    expect((await screen.findByRole("alert")).textContent).toMatch(/no recorded starting commit/);
    expect(await h.taskEvals.listCandidates(5)).toEqual([]);
  });

  it("GivenOtherTasks_ThenThePageOffersTheActionOnlyOnEndedTicketBuildRefineAndFixTasks", () => {
    const ended = { status: "succeeded", ticketId: "t", evalCase: null } as const;
    expect(offersEvalCase({ ...ended, step: "refine" })).toBe(true);
    expect(offersEvalCase({ ...ended, step: "fix" })).toBe(true);
    expect(offersEvalCase({ ...ended, step: "sync" })).toBe(false);
    expect(offersEvalCase({ ...ended, step: "build", status: "running" })).toBe(false);
    expect(offersEvalCase({ ...ended, step: "build", ticketId: null })).toBe(false);
  });
});
