import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_MODEL_CATALOG, refreshCatalog } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";
import { ModelPricesToConfirm, parsePrice } from "./ModelCatalog";

// Models renders Radix Switch, which needs ResizeObserver (AI-376).
stubResizeObserver();

/** AI-477: model versions on Settings → Models and prices to confirm, against the in-process API. */

async function modelsPage(moved: boolean) {
  const h = renderApp("/settings/models");
  if (moved) {
    const { catalog } = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], new Date());
    await h.modelCatalogStore.put(catalog, null);
  }
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await h.queryClient.invalidateQueries();
  const panel = await screen.findByRole("region", { name: "Model versions" }, PAGE_LOAD);
  return { h, panel };
}

afterEach(() => window.localStorage.clear());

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
});
