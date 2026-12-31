import { InMemoryWorkTracker, type AutoMerge, type MergeMode, type Project } from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { DomainError } from "./errors";
import {
  MERGE_MODE_ORDER,
  MERGE_MODE_RISK,
  MERGE_MODE_TEXT,
  effectiveMergeMode,
  effectiveTicketMergeMode,
  isLooser,
  suggestedMergeMode,
  requireOverrideNotLooser,
  requireTightening,
} from "./merge-mode";
import { ProjectService } from "./projects";
import { TicketService } from "./tickets";

const project = (over: Partial<Project> = {}) =>
  ({ id: "ops", key: "OPS", mergeMode: null, autoMerge: "none", ...over }) as Project;

describe("suggestedMergeMode and effectiveMergeMode", () => {
  it.each<[AutoMerge, MergeMode]>([
    ["none", "manual"],
    ["s", "low-risk"],
    ["s-and-m", "low-risk"],
    ["all", "all-clean"],
  ])("GivenNoModeAndAutoMerge %s_WhenSuggested_ThenItIs %s", (autoMerge, mode) => {
    expect(suggestedMergeMode(project({ autoMerge }))).toBe(mode);
  });

  it("GivenProjectAiWithNoMode_WhenSuggested_ThenItIsAllClean", () => {
    expect(suggestedMergeMode(project({ id: "ai", key: "AI", autoMerge: "none" }))).toBe(
      "all-clean",
    );
  });

  it("GivenNoModeSaved_WhenInForce_ThenItIsManualWhateverTheSuggestion", () => {
    // ADR-0134: turning merging on is Andy saving a mode, never the mapping.
    expect(effectiveMergeMode(project({ id: "ai", key: "AI", autoMerge: "all" }))).toBe("manual");
  });

  it("GivenAStoredMode_WhenInForce_ThenItIsThatMode", () => {
    expect(effectiveMergeMode(project({ mergeMode: "low-risk", autoMerge: "all" }))).toBe(
      "low-risk",
    );
  });

  it("GivenEveryMode_WhenListed_ThenEachHasItsLineAndManualIsStrictest", () => {
    expect(MERGE_MODE_ORDER[0]).toBe("manual");
    for (const m of MERGE_MODE_ORDER) {
      expect(MERGE_MODE_TEXT[m].length).toBeGreaterThan(10);
      // AI-1466: a mode that merges without Andy says its risk is accepted; Manual's stays open.
      expect(MERGE_MODE_RISK[m]).toContain(m === "manual" ? "open as a finding" : "as accepted");
      // Every mode leaves this open: no setting stops a session merging with Andy's sign-in.
      expect(MERGE_MODE_RISK[m]).toContain("GitHub sign-in");
    }
    expect(isLooser("all-clean", "low-risk")).toBe(true);
    expect(isLooser("manual", "low-risk")).toBe(false);
    expect(isLooser("manual", "manual")).toBe(false);
  });
});

describe("effectiveTicketMergeMode", () => {
  it("GivenAStricterOverride_WhenRead_ThenTheOverrideApplies", () => {
    expect(effectiveTicketMergeMode(project({ mergeMode: "all-clean" }), "low-risk")).toBe(
      "low-risk",
    );
  });

  it("GivenAProjectTightenedAfterALooserOverride_WhenRead_ThenTheProjectWins", () => {
    // Allowed when written (equal), then the project went to manual: the override no longer counts.
    expect(effectiveTicketMergeMode(project({ mergeMode: "manual" }), "all-clean")).toBe("manual");
  });

  it("GivenNoOverride_WhenRead_ThenItIsTheProjectsMode", () => {
    expect(effectiveTicketMergeMode(project({ mergeMode: "low-risk" }), undefined)).toBe(
      "low-risk",
    );
  });
});

describe("requireOverrideNotLooser and requireTightening", () => {
  it("GivenALowRiskProject_WhenAnOverrideIsStricterOrEqual_ThenItIsAllowed", () => {
    for (const m of ["manual", "low-risk"] as const)
      expect(() => requireOverrideNotLooser(m, project({ mergeMode: "low-risk" }))).not.toThrow();
  });

  it("GivenALowRiskProject_WhenAnOverrideIsLooser_ThenItIsRefused", () => {
    expect(() => requireOverrideNotLooser("all-clean", project({ mergeMode: "low-risk" }))).toThrow(
      DomainError,
    );
  });

  it("GivenManual_WhenLoosening_ThenRefusedAndTighteningAllowed", () => {
    expect(() => requireTightening("low-risk", project({ mergeMode: "manual" }))).toThrow(/looser/);
    expect(() => requireTightening("manual", project({ mergeMode: "all-clean" }))).not.toThrow();
  });
});

describe("merge mode in the services", () => {
  let tracker: InMemoryWorkTracker;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Ops", key: "OPS" });
  });

  it("GivenANewProject_WhenCreated_ThenItStartsOnMergeWhenGreen", async () => {
    // ADR-0277: new projects start on Autopilot.
    expect((await tracker.getProject("ops"))?.mergeMode).toBe("all-clean");
    await tracker.updateProject("ops", { mergeMode: "low-risk" });
  });

  it("GivenALowRiskProject_WhenATicketOverrideIsLooser_ThenCreateAndEditAreRefused", async () => {
    await tracker.updateProject("ops", { mergeMode: "low-risk" });
    const tickets = new TicketService(tracker);
    await expect(
      tickets.create("ops", { title: "Loose", overrides: { mergeMode: "all-clean" } }, "user:andy"),
    ).rejects.toThrow(/looser/);
    const ok = await tickets.create(
      "ops",
      { title: "Strict", overrides: { mergeMode: "manual" } },
      "user:andy",
    );
    expect(ok.overrides.mergeMode).toBe("manual");
    await expect(
      tickets.update("ops", ok.id, { overrides: { mergeMode: "all-clean" } }, "user:andy"),
    ).rejects.toThrow(/looser/);
  });

  it("GivenLowRisk_WhenTightenedThenLoosenedOverTheMcpPath_ThenOnlyTheTighteningSaves", async () => {
    await tracker.updateProject("ops", { mergeMode: "low-risk" });
    const projects = new ProjectService(tracker, null);
    const by = { actor: "user:andy" as const, email: "andy@example.com" };
    expect((await projects.tightenMergeMode("ops", "manual", by)).mergeMode).toBe("manual");
    await expect(projects.tightenMergeMode("ops", "all-clean", by)).rejects.toMatchObject({
      message: expect.stringContaining("looser"),
      details: [expect.stringContaining("project settings page")],
    });
    expect((await tracker.getProject("ops"))?.mergeMode).toBe("manual");
  });
});
