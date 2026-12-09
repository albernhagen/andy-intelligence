import { describe, expect, it } from "vitest";
import { DEFAULT_ROUTING } from "@andy/contracts";
import { frontierSizes, routingChanges, routingPartName, type RoutingFields } from "./routing-diff";

/** AI-376: Models: the save bar's list of unsaved changes, in words. */

const base = (): RoutingFields =>
  structuredClone({
    providers: DEFAULT_ROUTING.providers,
    tiers: DEFAULT_ROUTING.tiers,
    steps: DEFAULT_ROUTING.steps,
    modes: DEFAULT_ROUTING.modes,
    sizeTiers: DEFAULT_ROUTING.sizeTiers,
  });

describe("routingChanges", () => {
  it("GivenNoEdit_WhenCompared_ThenNoChanges", () => {
    expect(routingChanges(base(), base())).toEqual([]);
  });

  it("GivenAStepSetToAgent_WhenCompared_ThenItNamesTheStepAndBothModes", () => {
    const draft = base();
    draft.modes.brief = "agent";
    expect(routingChanges(base(), draft)).toEqual([
      { part: "mode:brief", summary: "Project brief: Inline → Agent" },
    ]);
  });

  it("GivenARouteAddedAtTheEnd_WhenCompared_ThenItNamesTheTierAndRoute", () => {
    const draft = base();
    draft.tiers.fast = [
      ...draft.tiers.fast,
      { harness: "opencode", provider: "openrouter", model: "x" },
    ];
    expect(routingChanges(base(), draft)).toEqual([
      { part: "tier:fast", summary: "Fast: added route 2" },
    ]);
  });

  it("GivenReorderedRemovedAndEditedRoutes_WhenCompared_ThenEachSaysWhatHappened", () => {
    const saved = base();
    saved.tiers.cheap = [
      { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      { harness: "claude-code", provider: "claude-sub", model: "haiku" },
    ];
    saved.tiers.strong = [...saved.tiers.cheap];
    const draft = structuredClone(saved);
    draft.tiers.cheap.reverse();
    draft.tiers.strong = [draft.tiers.strong[0]!];
    draft.tiers.frontier = [{ ...draft.tiers.frontier[0]!, model: "opus-4" }];
    expect(routingChanges(saved, draft).map((c) => c.summary)).toEqual([
      "Frontier: route 1 model → Opus 4",
      "Strong: removed a route",
      "Cheap: routes reordered",
    ]);
  });

  it("GivenAStepAndAProvider_WhenChanged_ThenTheyReadInPlainNames", () => {
    const draft = base();
    draft.steps.build = "frontier";
    draft.providers.openrouter = { ...draft.providers.openrouter, enabled: true };
    draft.providers["claude-sub"] = { ...draft.providers["claude-sub"], warnPct: 60 };
    expect(routingChanges(base(), draft)).toEqual([
      { part: "step:build", summary: "Build: By size → Frontier" },
      { part: "provider:claude-sub", summary: "Claude subscription: warn 60%" },
      { part: "provider:openrouter", summary: "OpenRouter: on" },
    ]);
  });

  it("GivenTheSubscriptionChatSwitch_WhenChanged_ThenItReadsOnOrOffAndUnsetIsOff", () => {
    const on = base();
    on.providers["claude-sub"] = { ...on.providers["claude-sub"], chat: true };
    expect(routingChanges(base(), on)).toEqual([
      { part: "provider:claude-sub", summary: "Claude subscription: interactive chat on" },
    ]);
    const off = base();
    off.providers["claude-sub"] = { ...off.providers["claude-sub"], chat: false };
    expect(routingChanges(on, off)).toEqual([
      { part: "provider:claude-sub", summary: "Claude subscription: interactive chat off" },
    ]);
    expect(routingChanges(base(), off)).toEqual([]);
  });

  it("GivenOnlyAHarnessOrProvider_WhenChanged_ThenTheSummaryNamesThatFieldNotTheModel", () => {
    const draft = base();
    draft.tiers.fast = [{ ...draft.tiers.fast[0]!, harness: "opencode" }];
    draft.tiers.cheap = [{ ...draft.tiers.cheap[0]!, provider: "openrouter" }];
    expect(routingChanges(base(), draft).map((c) => c.summary)).toEqual([
      "Fast: route 1 agent tool → OpenCode",
      "Cheap: route 1 provider → OpenRouter",
    ]);
  });

  it("GivenASizeMovedToFrontier_WhenCompared_ThenItNamesTheSizeAndBothTiers", () => {
    const draft = base();
    draft.sizeTiers.L = "frontier";
    expect(routingChanges(base(), draft)).toEqual([
      { part: "size:L", summary: "L tickets: Strong → Frontier" },
    ]);
  });
});

/** AI-634: the Frontier cost note under By size. */
describe("frontierSizes", () => {
  it("GivenNoSizeOnFrontier_WhenChecked_ThenNoNote", () => {
    expect(frontierSizes(base().sizeTiers, base().steps).sizes).toEqual([]);
  });

  it("GivenLOnFrontierAndBuildBySize_WhenChecked_ThenItNamesLAndTheBySizeSteps", () => {
    const f = base();
    f.sizeTiers.L = "frontier";
    const note = frontierSizes(f.sizeTiers, f.steps);
    expect(note.sizes).toEqual(["L"]);
    expect(note.steps.length).toBeGreaterThan(0);
  });

  it("GivenLOnFrontierButNoBackgroundStepBySize_WhenChecked_ThenNoNote", () => {
    const f = base();
    f.sizeTiers.L = "frontier";
    for (const k of Object.keys(f.steps) as (keyof typeof f.steps)[]) f.steps[k] = "fast";
    expect(frontierSizes(f.sizeTiers, f.steps).sizes).toEqual([]);
  });
});

describe("routingPartName", () => {
  it("GivenSizeTiers_WhenNamed_ThenItReadsTiersBySize", () => {
    expect(routingPartName("sizeTiers")).toBe("tiers by size");
    expect(routingPartName("steps")).toBe("steps");
  });
});
