import { STEP_GROUPS, stepsOf } from "@andy/domain";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HarnessKey, ProviderKey, TierKey } from "@andy/contracts";
import { renderApp } from "@/test/harness";
import {
  PROVIDER_LABELS,
  STEP_GROUP_LABELS,
  STEP_LABELS,
  TIER_LABELS,
} from "@/lib/settings-labels";
import { stubResizeObserver } from "@/test/resize-observer";

// Models renders Radix Switch, which needs ResizeObserver (AI-376).
stubResizeObserver();

/**
 * AI-243: M9.8, rebuilt by AI-376: Models: Settings → Default models against the in-process API and
 * routing store. Every change collects in one save bar; Save writes them as one change. Since
 * AI-435 it edits only the global defaults; a project's routing is in its settings.
 */

beforeAll(() => {
  // jsdom lacks the pointer-capture and scroll APIs Radix Select calls.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

async function modelsPage() {
  const h = renderApp("/settings/models");
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await h.queryClient.invalidateQueries();
  const form = await screen.findByRole("form", { name: "Global routing" });
  return { h, form };
}

const tier = (name: string) => screen.getByRole("region", { name: `Tier ${name}` });

/** Each route's model as the card shows it, from its Edit button. */
const routeNames = (name: string) =>
  within(tier(name))
    .getAllByRole("listitem")
    .map((li) => li.querySelector("[data-model]")?.textContent);

const bar = () => screen.queryByRole("region", { name: "Unsaved changes" });

/** Adds a fallback route to a tier; its sheet opens. */
async function addRoute(h: Awaited<ReturnType<typeof modelsPage>>["h"], name: string) {
  await h.user.click(within(tier(name)).getByRole("button", { name: "Add a fallback route" }));
  return screen.findByRole("dialog");
}

describe("Models settings page", () => {
  it("GivenTheDefaults_WhenOpened_ThenEveryTierStepAndProviderShowsAPlainNameAndDescription", async () => {
    const { form } = await modelsPage();
    for (const key of TierKey.options) {
      const card = within(form).getByRole("region", { name: `Tier ${TIER_LABELS[key].name}` });
      expect(within(card).getByText(TIER_LABELS[key].description)).toBeTruthy();
    }
    // AI-777, AI-1046: five step groups, each with what it covers, one tier toggle and its steps.
    const steps = within(form).getByRole("region", { name: "Steps" });
    expect(
      within(steps)
        .getAllByRole("listitem")
        .filter((li) => li.getAttribute("aria-label"))
        .map((li) => li.getAttribute("aria-label")),
    ).toEqual(["Chat", "Planning", "Building", "Reviewing", "Weekly reviews"]);
    for (const group of STEP_GROUPS) {
      const row = within(steps).getByRole("listitem", { name: STEP_GROUP_LABELS[group].name });
      expect(within(row).getByText(STEP_GROUP_LABELS[group].description)).toBeTruthy();
      expect(
        within(row).getByRole("group", { name: `${STEP_GROUP_LABELS[group].name} tier` }),
      ).toBeTruthy();
      for (const step of stepsOf(group)) {
        expect(within(row).getByText(STEP_LABELS[step].name)).toBeTruthy();
      }
    }
    expect(
      within(within(steps).getByRole("listitem", { name: "Building" }))
        .getByRole("button", { name: "By size" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    // AI-777: the inline-or-agent choice is gone.
    expect(within(form).queryByRole("region", { name: "Inline or agent" })).toBeNull();
    for (const key of ProviderKey.options) {
      const row = within(form).getByRole("listitem", { name: PROVIDER_LABELS[key].name });
      expect(
        within(row).getByRole("switch", { name: `${PROVIDER_LABELS[key].name} on` }),
      ).toBeTruthy();
    }
    expect(
      within(form)
        .getByRole("switch", { name: "Claude subscription on" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(form).getByRole("switch", { name: "Claude API on" }).getAttribute("aria-checked"),
    ).toBe("false");
    // Plain names, never the raw ids.
    for (const id of [...ProviderKey.options, ...HarnessKey.options]) {
      expect(form.textContent).not.toContain(id);
    }
    expect(routeNames("Frontier")).toEqual(["Fable"]);
    expect(within(tier("Frontier")).getByText("Runs now")).toBeTruthy();
    expect(bar()).toBeNull();
  });

  it("GivenARouteSheet_WhenOpened_ThenItSaysClaudeCodeAndEveryProviderShowsItsDescription", async () => {
    const { h } = await modelsPage();
    await h.user.click(within(tier("Fast")).getByRole("button", { name: "Edit Fast route 1" }));
    const sheet = await screen.findByRole("dialog");
    // ADR-0273: one agent tool, so no picker for it.
    expect(within(sheet).queryByRole("radiogroup", { name: "Fast route 1 agent tool" })).toBeNull();
    expect(within(sheet).getByText(/Runs on Claude Code/)).toBeTruthy();
    const provider = within(sheet).getByRole("radiogroup", { name: "Fast route 1 provider" });
    for (const key of ProviderKey.options) {
      expect(within(provider).getByText(PROVIDER_LABELS[key].description)).toBeTruthy();
    }
  });

  it("GivenAFallbackOnAProviderThatIsOff_WhenAdded_ThenItSaysSkippedAndTheFirstRunsNow", async () => {
    const { h } = await modelsPage();
    const sheet = await addRoute(h, "Fast");
    await h.user.click(within(sheet).getByRole("radio", { name: /Claude API/ }));
    await h.user.click(within(sheet).getByRole("button", { name: "Done" }));

    const second = within(tier("Fast")).getByRole("listitem", { name: "Fast route 2" });
    expect(within(second).getByText("Skipped: provider off")).toBeTruthy();
    const first = within(tier("Fast")).getByRole("listitem", { name: "Fast route 1" });
    expect(within(first).getByText("Runs now")).toBeTruthy();
    expect(within(tier("Fast")).getByText("Edited")).toBeTruthy();
  });

  it("GivenAnEdit_WhenMade_ThenTheBarCountsAndNamesItAndNothingIsSavedYet", async () => {
    const { h } = await modelsPage();
    await addRoute(h, "Fast");
    await h.user.keyboard("{Escape}");

    const region = bar()!;
    expect(within(region).getByText("1 unsaved change")).toBeTruthy();
    expect(within(region).getByText("Fast: added route 2")).toBeTruthy();
    expect((await h.routing.getGlobal()).updatedAt).toBeNull();
  });

  it("GivenEditsInThreeParts_WhenSaved_ThenOneSaveStoresAllAndEachPartSaysSaved", async () => {
    const { h, form } = await modelsPage();
    await addRoute(h, "Cheap");
    await h.user.keyboard("{Escape}");
    const refine = within(form).getByRole("listitem", { name: "Planning" });
    await h.user.click(within(refine).getByRole("button", { name: "Cheap" }));
    await h.user.click(within(form).getByRole("switch", { name: "Claude API on" }));
    expect(within(bar()!).getByText("3 unsaved changes")).toBeTruthy();
    expect(within(bar()!).getByText(/Planning: Strong → Cheap/)).toBeTruthy();
    // Nothing applies until Save, the switch included.
    expect((await h.routing.getGlobal()).providers["claude-api"].enabled).toBe(false);

    await h.user.type(
      within(bar()!).getByRole("textbox", { name: "Reason for the change" }),
      "try it",
    );
    await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));

    await waitFor(() => expect(bar()).toBeNull());
    const saved = await h.routing.getGlobal();
    expect(saved.tiers.cheap).toHaveLength(2);
    expect(saved.groups.planning).toBe("cheap");
    expect(saved.providers["claude-api"].enabled).toBe(true);
    // Confirmed where each change was made.
    expect(within(tier("Cheap")).getByText("Saved")).toBeTruthy();
    expect(within(refine).getByText("Saved")).toBeTruthy();
    expect(
      within(within(form).getByRole("listitem", { name: "Claude API" })).getByText("Saved"),
    ).toBeTruthy();
    const changes = await screen.findByRole("region", { name: "Global changes" });
    expect(await within(changes).findByText(/try it/)).toBeTruthy();
    expect(within(changes).getAllByText(/try it/)).toHaveLength(1);
  });

  it("GivenTheProviders_WhenShown_ThenOnlyTheSubscriptionHasLevelsAndTheApiSaysSpendCaps", async () => {
    const { h, form } = await modelsPage();
    const sub = within(form).getByRole("listitem", { name: "Claude subscription" });
    expect(
      within(sub).getByRole("button", { name: "Edit Claude subscription levels" }),
    ).toBeTruthy();
    const api = within(form).getByRole("listitem", { name: "Claude API" });
    expect(within(api).queryByRole("button", { name: /levels/ })).toBeNull();
    expect(within(api).getByText("Off · paid per use")).toBeTruthy();
    await h.user.click(within(api).getByRole("switch", { name: "Claude API on" }));
    expect(within(api).getByText("Paid per use, held by spend caps")).toBeTruthy();
    // No subscription chat switch any more (ADR-0273).
    expect(within(form).queryByRole("switch", { name: /interactive chat/ })).toBeNull();
  });

  it("GivenAnEdit_WhenCmdSIsPressed_ThenItSaves", async () => {
    const { h, form } = await modelsPage();
    const review = within(form).getByRole("listitem", { name: "Reviewing" });
    await h.user.click(within(review).getByRole("button", { name: "Fast" }));
    fireEvent.keyDown(window, { key: "s", metaKey: true });
    await waitFor(async () => expect((await h.routing.getGlobal()).groups.reviewing).toBe("fast"));
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("GivenUnsavedEdits_WhenDiscarded_ThenTheDraftReturnsToTheSavedRouting", async () => {
    const { h } = await modelsPage();
    await addRoute(h, "Cheap");
    await h.user.keyboard("{Escape}");
    expect(routeNames("Cheap")).toHaveLength(2);
    await h.user.click(within(bar()!).getByRole("button", { name: "Discard" }));
    expect(routeNames("Cheap")).toEqual(["Haiku"]);
    expect(bar()).toBeNull();
    expect((await h.routing.getGlobal()).updatedAt).toBeNull();
  });

  it("GivenAnIncompatibleRoute_WhenSaved_ThenTheApiReasonSitsByThatRouteAndTheDraftStays", async () => {
    const { h } = await modelsPage();
    const sheet = await addRoute(h, "Fast");
    const model = within(sheet).getByRole("textbox", { name: "Fast route 2 model" });
    await h.user.clear(model);
    await h.user.type(model, "gpt-5");
    expect(
      within(sheet).getByText(/agent tool claude-code takes only Claude models, not gpt-5/),
    ).toBeTruthy();
    await h.user.click(within(sheet).getByRole("button", { name: "Done" }));

    await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));

    const row = within(tier("Fast")).getByRole("listitem", { name: "Fast route 2" });
    const refused = await within(row).findByRole("alert");
    expect(refused.textContent).toContain("Refused");
    expect(refused.textContent).toContain("agent tool claude-code takes only Claude models");
    expect(routeNames("Fast")).toHaveLength(2);
    expect(bar()).not.toBeNull();
    expect((await h.routing.getGlobal()).updatedAt).toBeNull();

    // Any edit clears the old refusal: its route numbers may no longer match.
    await h.user.click(within(row).getByRole("button", { name: "Edit Fast route 2" }));
    await h.user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Remove Fast route 2",
      }),
    );
    expect(within(tier("Fast")).queryByText(/Refused/)).toBeNull();
  });

  it("GivenAClaudeRoute_WhenTheFablePickIsClickedAndSaved_ThenTheTierStoresFable", async () => {
    const { h } = await modelsPage();
    const sheet = await addRoute(h, "Strong");
    const picks = within(sheet).getByRole("group", { name: "Strong route 2 Claude models" });
    expect(
      within(picks)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Opus", "Sonnet", "Haiku", "Fable"]);
    await h.user.click(within(picks).getByRole("button", { name: "Fable" }));
    expect(within(picks).getByRole("button", { name: "Fable" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(sheet).getByText(/Fable 5\.2: the most capable/)).toBeTruthy();
    await h.user.click(within(sheet).getByRole("button", { name: "Done" }));

    await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));
    await waitFor(async () =>
      expect((await h.routing.getGlobal()).tiers.strong.map((r) => r.model)).toEqual([
        "opus",
        "fable",
      ]),
    );
  });

  it("GivenAClaudeRoute_WhenAnEffortIsPickedAndSaved_ThenTheRouteStoresIt", async () => {
    const { h } = await modelsPage();
    const sheet = await addRoute(h, "Strong");
    const efforts = within(sheet).getByRole("group", { name: "Strong route 2 effort" });
    expect(
      within(efforts)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Default", "low", "medium", "high", "xhigh", "max"]);
    await h.user.click(within(efforts).getByRole("button", { name: "low" }));
    await h.user.click(within(sheet).getByRole("button", { name: "Done" }));
    expect(screen.getByText(/· low effort/)).toBeTruthy();

    await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));
    await waitFor(async () =>
      expect((await h.routing.getGlobal()).tiers.strong.map((r) => r.effort)).toEqual([
        undefined,
        "low",
      ]),
    );
  });

  it("GivenTwoRoutes_WhenReorderedAndSaved_ThenAReloadShowsTheNewOrder", async () => {
    const { h, form } = await modelsPage();
    const sheet = await addRoute(h, "Cheap");
    const model = within(sheet).getByRole("textbox", { name: "Cheap route 2 model" });
    await h.user.clear(model);
    await h.user.type(model, "sonnet");
    await h.user.click(within(sheet).getByRole("button", { name: "Move Cheap route 2 up" }));
    await h.user.click(within(sheet).getByRole("button", { name: "Done" }));
    expect(routeNames("Cheap")).toEqual(["Sonnet", "Haiku"]);

    await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));
    await waitFor(async () =>
      expect((await h.routing.getGlobal()).tiers.cheap.map((r) => r.model)).toEqual([
        "sonnet",
        "haiku",
      ]),
    );
    await h.queryClient.resetQueries();
    await screen.findByRole("form", { name: "Global routing" });
    await waitFor(() => expect(routeNames("Cheap")).toEqual(["Sonnet", "Haiku"]));
    expect(form).toBeTruthy();
  });

  it("GivenTheModelsPage_WhenOpened_ThenItEditsOnlyTheGlobalDefaults", async () => {
    await modelsPage();
    expect(
      screen.getByText(/Default routing for projects that haven't set their own/),
    ).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Routing for" })).toBeNull();
  });

  it("GivenRoutingChangedElsewhere_WhenItArrives_ThenTheDraftStaysAndReloadIsOffered", async () => {
    const { h, form } = await modelsPage();
    await addRoute(h, "Cheap");
    await h.user.keyboard("{Escape}");
    const current = await h.routing.getGlobal();
    await h.routing.put(
      {
        ...current,
        scope: "global",
        projectId: null,
        groups: { ...current.groups, reviewing: "cheap" },
      },
      null,
    );
    await h.queryClient.invalidateQueries();

    expect(await within(form).findByText(/Routing changed since you opened it/)).toBeTruthy();
    expect(routeNames("Cheap")).toHaveLength(2);
    await h.user.click(within(form).getByRole("button", { name: "Reload" }));
    expect(routeNames("Cheap")).toEqual(["Haiku"]);
    expect(within(form).queryByText(/Routing changed since/)).toBeNull();
  });

  it("GivenAnOutOfRangePercentage_WhenTyped_ThenSaveIsBlockedAndTheFieldIsNamed", async () => {
    const { h, form } = await modelsPage();
    await h.user.click(
      within(form).getByRole("button", { name: "Edit Claude subscription levels" }),
    );
    const reserve = within(form).getByRole("spinbutton", { name: "Claude subscription reserve" });
    await h.user.clear(reserve);
    expect((reserve as HTMLInputElement).value).toBe("");
    await h.user.type(reserve, "150");
    expect(
      within(bar()!).getByText(/Claude subscription reserve must be a whole number from 0 to 100/),
    ).toBeTruthy();
    expect(
      (within(bar()!).getByRole("button", { name: /^Save/ }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await h.user.clear(reserve);
    await h.user.type(reserve, "25");
    await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));
    await waitFor(async () =>
      expect((await h.routing.getGlobal()).providers["claude-sub"].reservePct).toBe(25),
    );
  });

  it("GivenAGlobalSave_WhenRevertedFromTheChangesList_ThenTheEditorShowsTheRevertedRouting", async () => {
    const { h, form } = await modelsPage();
    const review = within(form).getByRole("listitem", { name: "Reviewing" });
    await h.user.click(within(review).getByRole("button", { name: "Cheap" }));
    await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));
    const changes = await screen.findByRole("region", { name: "Global changes" });
    const row = await within(changes).findByText("Routing: step groups changed");
    await h.user.click(within(row.closest("li")!).getByRole("button", { name: "Revert" }));

    await waitFor(async () =>
      expect((await h.routing.getGlobal()).groups.reviewing).toBe("strong"),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("listitem", { name: "Reviewing" }))
          .getByRole("button", { name: "Strong" })
          .getAttribute("aria-pressed"),
      ).toBe("true"),
    );
    expect(await within(changes).findByText("Reverted")).toBeTruthy();
  });

  describe("unsaved changes are never dropped silently", () => {
    afterEach(() => vi.restoreAllMocks());

    it("GivenUnsavedChanges_WhenLeavingThePageAndKept_ThenItStays", async () => {
      const { h, form } = await modelsPage();
      await h.user.click(within(form).getByRole("switch", { name: "Claude API on" }));
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      await h.user.click(
        within(screen.getByRole("navigation", { name: "Settings pages" })).getByRole("link", {
          name: "Phone and email",
        }),
      );

      expect(confirm).toHaveBeenCalled();
      expect(h.router.state.location.pathname).toBe("/settings/models");
      expect(within(bar()!).getByText("1 unsaved change")).toBeTruthy();
    });

    it("GivenUnsavedChanges_WhenAChangeIsRevertedFromTheLog_ThenTheDraftStaysAndReloadIsOffered", async () => {
      const { h, form } = await modelsPage();
      const review = within(form).getByRole("listitem", { name: "Reviewing" });
      await h.user.click(within(review).getByRole("button", { name: "Cheap" }));
      await h.user.click(within(bar()!).getByRole("button", { name: /^Save/ }));
      await waitFor(() => expect(bar()).toBeNull());
      await h.user.click(within(form).getByRole("switch", { name: "Claude API on" }));

      const changes = await screen.findByRole("region", { name: "Global changes" });
      const row = await within(changes).findByText("Routing: step groups changed");
      await h.user.click(within(row.closest("li")!).getByRole("button", { name: "Revert" }));

      expect(await within(form).findByText(/Routing changed since you opened it/)).toBeTruthy();
      expect(within(bar()!).getByText("Claude API: on")).toBeTruthy();
    });
  });
});
