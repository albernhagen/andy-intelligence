import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_MODEL_CATALOG, refreshCatalog } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";
import { parsePrice } from "./ModelCatalog";

// Models renders Radix Switch, which needs ResizeObserver (AI-376).
stubResizeObserver();

/** AI-477: model versions on Settings → Default models, against the in-process API (AI-1330: nothing to confirm). */

async function modelsPage(moved: boolean, evalRunId?: string, evalsDown = false) {
  const h = renderApp("/settings/models", {
    beforeFetch: async (req) => {
      if (evalsDown && new URL(req.url).pathname === "/api/task-evals") throw new Error("down");
    },
  });
  if (moved) {
    const { catalog } = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], new Date());
    if (evalRunId) {
      const m = catalog.models["claude-fable-5-3"]!;
      catalog.models[m.id] = { ...m, eval: { runId: evalRunId, note: null } };
      await h.taskEvals.put(finishedEvalRun(evalRunId), null);
    }
    await h.modelCatalogStore.put(catalog, null);
  }
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await h.queryClient.invalidateQueries();
  const panel = await screen.findByRole("region", { name: "Model versions" }, PAGE_LOAD);
  return { h, panel };
}

afterEach(() => window.localStorage.clear());

const AT = "2026-12-14T06:00:00.000Z";
function finishedEvalRun(id: string) {
  return {
    id,
    status: "finished" as const,
    startedBy: "system",
    trigger: "Model alias moved: fable claude-fable-5-2 → claude-fable-5-3",
    cases: [
      {
        caseId: "build-ai-cost",
        step: "build" as const,
        project: "AI",
        ticketKey: "AI-424",
        state: "passed" as const,
        runId: null,
        projectId: null,
        model: "fable",
        modelVersion: null,
        effort: null,
        costUsd: 1.5,
        turns: 12,
        capped: false,
        blocked: false,
        failureCause: null,
        reason: null,
        failedCheck: null,
        criteriaMet: null,
        criteriaTotal: null,
        configuration: null,
        seconds: null,
      },
    ],
    stopReason: null,
    routeKey: "build-ai-cost=fable/",
    verdict: {
      state: "passed" as const,
      passRate: 100,
      costPerCompletedUsd: 1.5,
      baselineRunId: "e0",
      baselinePassRate: 80,
      baselineCostPerCompletedUsd: 1.25,
      reasons: [],
    },
    harnessSha: null,
    pullRequest: null,
    mergedAt: null,
    branch: null,
    waitingPullRequests: [],
    testsChange: true,
    weekly: false,
    configurations: [],
    comparison: null,
    createdAt: AT,
    updatedAt: AT,
    endedAt: AT,
  };
}

describe("Model versions", () => {
  it("GivenNoRefreshYet_ThenEachAliasShowsItsModelAndPrice", async () => {
    const { panel } = await modelsPage(false);
    expect(within(panel).getByText("claude-fable-5-2")).toBeTruthy();
    expect(within(panel).getByText("claude-opus-5-6")).toBeTruthy();
    expect(within(panel).getByText(/Last checked: not yet/)).toBeTruthy();
    expect(within(panel).queryByRole("group")).toBeNull();
  });

  it("GivenAMovedAlias_ThenItShowsTheCopiedPriceWithNothingToConfirm", async () => {
    const { panel } = await modelsPage(true);
    expect(within(panel).getByText("claude-fable-5-3")).toBeTruthy();
    expect(within(panel).getByText(/price copied from/)).toBeTruthy();
    expect(within(panel).queryByText(/to confirm/i)).toBeNull();
    expect(within(panel).queryByRole("group")).toBeNull();
  });

  it("GivenAMovedAlias_WhenAndyCorrectsThePrice_ThenItIsStoredAsAListPrice", async () => {
    const { h, panel } = await modelsPage(true);
    const row = within(panel).getByText("claude-fable-5-3").closest("li")!;
    await h.user.click(within(row as HTMLElement).getByRole("button", { name: "Correct price" }));
    const form = within(panel).getByRole("group", {
      name: "Correct the price of claude-fable-5-3",
    });
    const inputPrice = within(form).getByRole("textbox", {
      name: "Input price for claude-fable-5-3, USD per million tokens",
    });
    await h.user.clear(inputPrice);
    await h.user.type(inputPrice, "6");
    await h.user.click(within(form).getByRole("button", { name: "Save price" }));
    await waitFor(async () =>
      expect((await h.modelCatalogStore.get())?.models["claude-fable-5-3"]).toMatchObject({
        priceFrom: null,
        price: { inputUsdPerMTok: 6 },
      }),
    );
    await waitFor(() => expect(within(panel).queryByText(/price copied from/)).toBeNull());
  });
});

describe("parsePrice", () => {
  it("GivenDollarText_ThenANumberOrUndefined", () => {
    expect(parsePrice("$8")).toBe(8);
    expect(parsePrice("0.125")).toBe(0.125);
    expect(parsePrice("-1")).toBeUndefined();
    expect(parsePrice("1.23456")).toBeUndefined();
    expect(parsePrice("")).toBeUndefined();
  });
});

describe("A moved alias's eval run", () => {
  it("GivenTheMovesEvalRunFinished_ThenTheRowShowsItBesideTheRunFromBeforeTheMove", async () => {
    const { panel } = await modelsPage(true, "e1");
    expect(
      await within(panel).findByText(
        /New version: 100% passed, ~\$1\.50 per passed case\. Before the move: 80% passed, ~\$1\.25 per passed case\./,
      ),
    ).toBeTruthy();
  });

  it("GivenTheEvalRunsUnreadable_ThenTheRowSaysNothingAboutTheRun", async () => {
    const { h, panel } = await modelsPage(true, "e1", true);
    await waitFor(() => expect(h.queryClient.getQueryState(["task-evals"])?.status).toBe("error"));
    expect(within(panel).queryByText(/eval run/i)).toBeNull();
  });
});
