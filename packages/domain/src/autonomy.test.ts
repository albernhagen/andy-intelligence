import {
  InMemoryConfigChangeStore,
  InMemoryWorkTracker,
  buildProject,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AUTONOMY_ALWAYS_YOURS,
  AUTONOMY_LEVELS,
  AUTONOMY_SWITCHES,
  AUTONOMY_TEXT,
  autoBuildOnBuildsOn,
  autonomyLabel,
  autonomyOf,
  autonomyPatch,
} from "./autonomy";
import { revertPatch } from "./config-changes";
import { ProjectService } from "./projects";

const ANDY = { actor: "user:andy", email: "andy@example.com" } as const;

/** A stored project on `level`, Builds on unless said otherwise. */
const on = (level: keyof typeof AUTONOMY_SWITCHES, extra: Partial<Project> = {}): Project => ({
  ...buildProject({ name: "Trail", key: "TRL" }),
  buildEnabled: true,
  ...AUTONOMY_SWITCHES[level],
  ...extra,
});

describe("autonomyOf (AI-776)", () => {
  it.each(AUTONOMY_LEVELS)("GivenEverySwitchOn%s_WhenRead_ThenThatLevel", (level) => {
    expect(autonomyOf(on(level))).toEqual({ level, basedOn: level, differs: [] });
  });

  it("GivenAutopilotWithAutoBumpOff_WhenRead_ThenCustomBasedOnAutopilotNamingTheSwitch", () => {
    const state = autonomyOf(on("autopilot", { autoBump: false }));
    expect(state).toEqual({ level: "custom", basedOn: "autopilot", differs: ["autoBump"] });
    expect(autonomyLabel(state)).toBe("Custom, based on Autopilot");
  });

  it("GivenATie_WhenRead_ThenTheLessHandsOffLevelIsTheBase", () => {
    // Manual with auto-build and Merge when green: two switches from Manual and from Automatic.
    const state = autonomyOf(on("manual", { autoBuild: true, mergeMode: "all-clean" }));
    expect(state.basedOn).toBe("manual");
    expect(state.level).toBe("custom");
  });

  it("GivenNoMergeModeSaved_WhenRead_ThenItCountsAsManual", () => {
    expect(autonomyOf(on("manual", { mergeMode: null })).level).toBe("manual");
  });

  it("GivenBuildsOff_WhenRead_ThenAutoBuildIsNotCompared", () => {
    expect(autonomyOf(on("autopilot", { buildEnabled: false, autoBuild: false })).level).toBe(
      "autopilot",
    );
  });

  it("GivenANewProject_WhenRead_ThenItStartsOnAutopilot", () => {
    expect(autonomyOf(buildProject({ name: "New", key: "NEW" })).level).toBe("autopilot");
  });

  it("GivenEveryLevel_WhenItsWordsAreRead_ThenEachSaysWhatRunsAndWhatIsLeft", () => {
    for (const level of AUTONOMY_LEVELS) {
      expect(AUTONOMY_TEXT[level].label).not.toBe("");
      expect(AUTONOMY_TEXT[level].runs).not.toBe("");
      expect(AUTONOMY_TEXT[level].yours).not.toBe("");
    }
    // The act/ask rule's fixed asks (ADR-0247) hold at every level.
    for (const ask of ["goal", "money", "secrets", "owner-merge files", "no recommendation"]) {
      expect(AUTONOMY_ALWAYS_YOURS).toContain(ask);
    }
  });
});

describe("autonomyPatch and Builds (AI-776)", () => {
  it("GivenBuildsOff_WhenALevelIsPatched_ThenAutoBuildIsLeftOut", () => {
    expect(autonomyPatch("autopilot", { buildEnabled: false })).not.toHaveProperty("autoBuild");
    expect(autonomyPatch("autopilot", { buildEnabled: true })).toMatchObject({ autoBuild: true });
  });

  it("GivenALevelThatBuilds_WhenBuildsTurnOn_ThenAutoBuildTurnsOnToo", () => {
    expect(autoBuildOnBuildsOn(on("automatic", { buildEnabled: false, autoBuild: false }))).toBe(
      true,
    );
    expect(autoBuildOnBuildsOn(on("manual", { buildEnabled: false }))).toBeNull();
    expect(
      autoBuildOnBuildsOn(
        on("autopilot", { buildEnabled: false, autoBuild: false, autoBump: false }),
      ),
    ).toBeNull();
  });
});

describe("ProjectService.setAutonomy (AI-776)", () => {
  let tracker: InMemoryWorkTracker;
  let changes: InMemoryConfigChangeStore;
  let service: ProjectService;
  let n = 0;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    changes = new InMemoryConfigChangeStore();
    service = new ProjectService(
      tracker,
      null,
      null,
      () => new Date(),
      changes,
      () => `c${++n}`,
    );
    await tracker.createProject({ name: "Trail", key: "TRL" });
    await tracker.updateProject("trl", { ...AUTONOMY_SWITCHES.autopilot, autoBuild: false });
  });

  it("GivenAutopilot_WhenAndyPicksManual_ThenEverySwitchMovesInOneChangeThatRevertsWhole", async () => {
    const updated = await service.setAutonomy("trl", "manual", ANDY, { onlyTighten: true });
    expect(autonomyOf(updated).level).toBe("manual");
    const [change, ...rest] = await changes.listForProject("trl");
    expect(rest).toEqual([]);
    expect(change!.reason).toBe("Autonomy: Manual");
    expect(Object.keys(change!.diff).sort()).toEqual(
      ["autoBump", "autoCatchUp", "autopilot", "mergeMode"].sort(),
    );
    const reverted = await service.update("trl", revertPatch(change!), ANDY);
    expect(autonomyOf(reverted).level).toBe("autopilot");
  });

  it("GivenManual_WhenMcpAsksForAutopilot_ThenRefusedForLooseningMergeModeAndNothingChanges", async () => {
    await service.setAutonomy("trl", "manual", ANDY, { onlyTighten: false });
    await expect(
      service.setAutonomy("trl", "autopilot", ANDY, { onlyTighten: true }),
    ).rejects.toMatchObject({ code: "invalid_field" });
    expect(autonomyOf((await tracker.getProject("trl"))!).level).toBe("manual");
    // The settings page may loosen.
    const loosened = await service.setAutonomy("trl", "autopilot", ANDY, { onlyTighten: false });
    expect(autonomyOf(loosened).level).toBe("autopilot");
  });

  it("GivenAnAgent_WhenItSetsALevel_ThenForbidden", async () => {
    await expect(
      service.setAutonomy("trl", "manual", { actor: "agent:r1", email: "" }, { onlyTighten: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("GivenAutopilotWithBuildsOff_WhenAndyTurnsBuildsOn_ThenAutoBuildTurnsOnAndTheLevelHolds", async () => {
    const updated = await service.update("trl", { buildEnabled: true }, ANDY);
    expect(updated.autoBuild).toBe(true);
    expect(autonomyOf(updated).level).toBe("autopilot");
  });
});
