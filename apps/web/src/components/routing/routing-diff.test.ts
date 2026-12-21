import { describe, expect, it } from "vitest";
import { DEFAULT_ROUTING } from "@andy/contracts";
import { frontierSizes, routingChanges, routingPartName, type RoutingFields } from "./routing-diff";

/** AI-376: Models: the save bar's list of unsaved changes, in words. */

const base = (): RoutingFields =>
  structuredClone({
    providers: DEFAULT_ROUTING.providers,
    tiers: DEFAULT_ROUTING.tiers,
    groups: DEFAULT_ROUTING.groups,
    sizeTiers: DEFAULT_ROUTING.sizeTiers,
  });

describe("routingChanges", () => {
  it("GivenNoEdit_WhenCompared_ThenNoChanges", () => {
    expect(routingChanges(base(), base())).toEqual([]);
  });

  it("GivenARouteAddedAtTheEnd_WhenCompared_ThenItNamesTheTierAndRoute", () => {
    const draft = base();
    draft.tiers.fast = [
      ...draft.tiers.fast,
      { harness: "claude-code", provider: "claude-api", model: "haiku" },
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

  it("GivenAGroupAndAProvider_WhenChanged_ThenTheyReadInPlainNames", () => {
    const draft = base();
    draft.groups.building = "frontier";
    draft.providers["claude-api"] = { ...draft.providers["claude-api"], enabled: true };
    draft.providers["claude-sub"] = { ...draft.providers["claude-sub"], warnPct: 60 };
    expect(routingChanges(base(), draft)).toEqual([
      { part: "group:building", summary: "Building: By size → Frontier" },
      { part: "provider:claude-sub", summary: "Claude subscription: warn 60%" },
      { part: "provider:claude-api", summary: "Claude API: on" },
    ]);
  });

  it("GivenOnlyAProvider_WhenChanged_ThenTheSummaryNamesThatFieldNotTheModel", () => {
    const draft = base();
    draft.tiers.cheap = [{ ...draft.tiers.cheap[0]!, provider: "claude-api" }];
    expect(routingChanges(base(), draft).map((c) => c.summary)).toEqual([
      "Cheap: route 1 provider → Claude API",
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
    expect(frontierSizes(base().sizeTiers, base().groups).sizes).toEqual([]);
  });

  it("GivenLOnFrontierAndBuildingBySize_WhenChecked_ThenItNamesLAndTheBySizeGroups", () => {
    const f = base();
    f.sizeTiers.L = "frontier";
    const note = frontierSizes(f.sizeTiers, f.groups);
    expect(note).toEqual({ sizes: ["L"], groups: ["Building"] });
  });

  it("GivenLOnFrontierButOnlyChatBySize_WhenChecked_ThenNoNote", () => {
    const f = base();
    f.sizeTiers.L = "frontier";
    f.groups = {
      chat: "by_size",
      planning: "fast",
      building: "fast",
      reviewing: "fast",
      "weekly-reviews": "fast",
    };
    expect(frontierSizes(f.sizeTiers, f.groups).sizes).toEqual([]);
  });
});

describe("routingPartName", () => {
  it("GivenSizeTiers_WhenNamed_ThenItReadsTiersBySize", () => {
    expect(routingPartName("sizeTiers")).toBe("tiers by size");
    expect(routingPartName("groups")).toBe("step groups");
    expect(routingPartName("tiers")).toBe("tiers");
  });
});
