import { Project as ProjectSchema, type SystemReviewRun } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  DESIGN_REVIEW_NO_UI_RECHECK_DAYS,
  DESIGN_REVIEW_SCREENS_DIR,
  designReviewKind,
  weeklyReviewRun,
} from "./weekly-reviews";

const project = ProjectSchema.parse({
  id: "p1",
  name: "Trail log",
  repos: ["albernhagen/trail-log"],
  key: "TL",
  gcpDevProjectId: null,
  gcpProdProjectId: null,
  autonomy: "manual",
  monthlyBudgetUsd: null,
  enabled: true,
});
const now = new Date("2026-12-09T12:00:00.000Z");
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();

const week = (at: string, runId: string | null, notApplicable: string | null): SystemReviewRun =>
  weeklyReviewRun({
    projectId: project.id,
    type: "design",
    week: at.slice(0, 10),
    runId,
    output: { summary: "Screens hold up.", notApplicable, findings: [] },
    at,
  });

const prepare = (history: SystemReviewRun[]) =>
  designReviewKind.prepare({
    project,
    repo: "albernhagen/trail-log",
    lastRanAt: history[0]?.ranAt ?? null,
    history,
    now,
    tracker: { listTickets: () => Promise.resolve({ items: [], nextCursor: null }) } as never,
  });

describe("weekly design review (AI-589)", () => {
  it("GivenNoEarlierWeek_WhenPrepared_ThenItRunsAndPointsTheAgentAtTheScreens", async () => {
    expect(await prepare([])).toEqual({
      applicable: true,
      context: { screens: expect.objectContaining({ dir: DESIGN_REVIEW_SCREENS_DIR }) },
    });
  });

  it("GivenTheAgentFoundNoWebUiRecently_WhenPrepared_ThenTheWeekIsCarriedForwardWithItsReason", async () => {
    const found = week(daysAgo(7), "run-1", "no web UI: no front-end app in the repo");

    expect(await prepare([found])).toEqual({
      applicable: false,
      reason: "no web UI: no front-end app in the repo",
    });
  });

  it("GivenCarriedWeeksSinceTheAgentLooked_WhenTheRecheckIsDue_ThenAnAgentLooksAgain", async () => {
    const looked = week(daysAgo(DESIGN_REVIEW_NO_UI_RECHECK_DAYS), "run-1", "no web UI");
    const carried = [7, 14, 21].map((d) => week(daysAgo(d), null, "no web UI"));

    expect((await prepare([...carried, looked])).applicable).toBe(true);
    expect(
      (await prepare([...carried.slice(1), week(daysAgo(20), "run-2", "no web UI")])).applicable,
    ).toBe(false);
  });

  it("GivenTheLastLookFoundAUi_WhenPrepared_ThenItRuns", async () => {
    expect((await prepare([week(daysAgo(7), "run-1", null)])).applicable).toBe(true);
  });
});
