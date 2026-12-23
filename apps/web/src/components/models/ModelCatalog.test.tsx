import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_MODEL_CATALOG, refreshCatalog } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";
import { ModelPricesToConfirm, parsePrice } from "./ModelCatalog";

// Models renders Radix Switch, which needs ResizeObserver (AI-376).
stubResizeObserver();

/** AI-477: model versions on Settings → Default models and prices to confirm, against the in-process API. */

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
    expect(within(panel).getByText("claude-opus-5-5")).toBeTruthy();
    expect(within(panel).getByText(/Last checked: not yet/)).toBeTruthy();
    expect(within(panel).queryByRole("group")).toBeNull();
  });

  it("GivenAMovedAlias_WhenAndyConfirmsThePrice_ThenItIsStoredAndTheItemGoes", async () => {
    const { h, panel } = await modelsPage(true);
    expect(within(panel).getByText("price to confirm")).toBeTruthy();
    const form = within(panel).getByRole("group", {
      name: "Confirm the price of claude-fable-5-3",
    });
    expect(within(form).getByText(/copied from/)).toBeTruthy();
    const inputPrice = within(form).getByRole("textbox", {
      name: "Input price for claude-fable-5-3, USD per million tokens",
    });
    await h.user.clear(inputPrice);
    await h.user.type(inputPrice, "6");
    await h.user.click(within(form).getByRole("button", { name: "Confirm price" }));
    await waitFor(async () =>
      expect((await h.modelCatalogStore.get())?.models["claude-fable-5-3"]).toMatchObject({
        provisional: false,
        price: { inputUsdPerMTok: 6 },
      }),
    );
    await waitFor(() => expect(within(panel).queryByText("price to confirm")).toBeNull());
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

describe("ModelPricesToConfirm (Inbox)", () => {
  it("GivenAPriceToConfirm_ThenTheInboxSectionSaysWhyAndOffersTheForm", async () => {
    const h = renderApp("/", { ui: <ModelPricesToConfirm /> });
    const { catalog } = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], new Date());
    await h.modelCatalogStore.put(catalog, null);
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole(
      "region",
      { name: "Model prices to confirm" },
      PAGE_LOAD,
    );
    expect(within(section).getByText(/what Fable runs now/)).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Confirm price" })).toBeTruthy();
  });

  it("GivenNoPriceToConfirm_ThenNothingRenders", async () => {
    const h = renderApp("/", { ui: <ModelPricesToConfirm /> });
    await h.queryClient.invalidateQueries();
    await waitFor(() => expect(h.queryClient.getQueryData(["model-catalog"])).toBeDefined());
    expect(screen.queryByRole("region", { name: "Model prices to confirm" })).toBeNull();
  });

  it("GivenTheMovesEvalRunFinished_ThenTheItemShowsItBesideTheRunFromBeforeTheMove", async () => {
    const { panel } = await modelsPage(true, "e1");
    const form = within(panel).getByRole("group", {
      name: "Confirm the price of claude-fable-5-3",
    });
    expect(
      await within(form).findByText(
        /New version: 100% passed, ~\$1\.50 per passed case\. Before the move: 80% passed, ~\$1\.25 per passed case\./,
      ),
    ).toBeTruthy();
  });

  it("GivenTheEvalRunsUnreadable_ThenTheItemSaysNothingAboutTheRun", async () => {
    const { h, panel } = await modelsPage(true, "e1", true);
    const form = within(panel).getByRole("group", {
      name: "Confirm the price of claude-fable-5-3",
    });
    await waitFor(() => expect(h.queryClient.getQueryState(["task-evals"])?.status).toBe("error"));
    expect(within(form).queryByText(/eval run/i)).toBeNull();
  });
});
