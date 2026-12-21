import {
  DEFAULT_ROUTING,
  InMemoryConfigChangeStore,
  InMemoryRoutingConfigStore,
  InMemoryWorkTracker,
  type ConfigChangeLog,
  type Route,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKFILL_REASON,
  CONFIRM_REASON,
  ROUTING_VIEW_MAX_PROJECTS,
  RoutingSettings,
  type RoutingFields,
} from "./routing-settings";

const OWNER = "user:uid-1" as const;
const T0 = new Date("2026-11-21T10:00:00.000Z");
const fields = (): RoutingFields =>
  structuredClone({
    providers: DEFAULT_ROUTING.providers,
    tiers: DEFAULT_ROUTING.tiers,
    groups: DEFAULT_ROUTING.groups,
    sizeTiers: DEFAULT_ROUTING.sizeTiers,
  });
const apiHaiku: Route = { harness: "claude-code", provider: "claude-api", model: "haiku" };

async function setup(changes: ConfigChangeLog = new InMemoryConfigChangeStore()) {
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await tracker.createProject({ name: "Website", key: "WEB" });
  // A second per call, so each save and its change get their own time.
  let tick = 0;
  const now = () => new Date(T0.getTime() + 1000 * tick++);
  const store = new InMemoryRoutingConfigStore(now);
  let n = 0;
  const settings = new RoutingSettings(store, tracker, changes, now, () => `change-${++n}`);
  return { settings, store, changes };
}

describe("RoutingSettings", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenNothingStored_WhenRead_ThenTheDefaultsAndAProjectFollowsThem", async () => {
    const { settings } = await setup();
    expect((await settings.global()).tiers.fast).toEqual(DEFAULT_ROUTING.tiers.fast);
    expect(await settings.project("web")).toEqual({
      projectId: "web",
      config: null,
      effective: DEFAULT_ROUTING,
    });
  });

  it("GivenAProjectOnTheDefaults_WhenConfirmed_ThenTheyAreSavedAsItsOwnAndLoggedOnce", async () => {
    const { settings, store, changes } = await setup();

    const saved = await settings.confirmProject("web", OWNER);

    expect(saved).toMatchObject({ scope: "project", projectId: "web", ...fields() });
    expect((await store.getProject("web"))?.updatedAt).toBe(saved.updatedAt);
    // A later change to global no longer moves the project.
    const global = fields();
    global.groups.building = "cheap";
    await settings.putGlobal(global, null, OWNER);
    expect((await settings.project("web")).effective.groups.building).toBe(
      DEFAULT_ROUTING.groups.building,
    );
    // Confirming again saves and logs nothing.
    expect(await settings.confirmProject("web", OWNER)).toEqual(saved);
    const logged = await changes.listForProject("web");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ entity: "routing", reason: CONFIRM_REASON });
  });

  it("GivenAProjectWithoutRouting_WhenDefaultsSaved_ThenTheSystemSavesThemOnceAndLogsIt", async () => {
    const { settings, store, changes } = await setup();

    const saved = await settings.saveDefaults("web", "backfill");

    expect(saved).toMatchObject({ scope: "project", projectId: "web", ...fields() });
    expect(await store.getProject("web")).toEqual(saved);
    // Saving again (or a confirm) changes and logs nothing.
    expect(await settings.saveDefaults("web", "backfill")).toEqual(saved);
    expect(await settings.confirmProject("web", OWNER)).toEqual(saved);
    const logged = await changes.listForProject("web");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ entity: "routing", reason: BACKFILL_REASON });
  });

  it("GivenAConcurrentSaveGotThereFirst_WhenDefaultsSaved_ThenThatSaveIsReturned", async () => {
    const { settings, store } = await setup();
    const own = fields();
    own.groups.building = "cheap";
    // Another instance's save lands between this read and this write.
    const get = store.getProject.bind(store);
    let first = true;
    vi.spyOn(store, "getProject").mockImplementation(async (id) => {
      const read = await get(id);
      if (first) {
        first = false;
        await settings.putProject("web", own, null, OWNER);
      }
      return read;
    });

    const saved = await settings.saveDefaults("web", "backfill");

    expect(saved.groups.building).toBe("cheap");
  });

  it("GivenAnUnknownProject_WhenDefaultsSaved_ThenNotFound", async () => {
    const { settings } = await setup();
    await expect(settings.saveDefaults("nope", "backfill")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("GivenProjectAI_WhenConfirmed_ThenItsOwnRoutingKeepsTheClaudeApiOn", async () => {
    const { settings } = await setup();

    const saved = await settings.confirmProject("ai", OWNER);

    expect(saved.providers["claude-api"].enabled).toBe(true);
  });

  it("GivenAnAgent_WhenItConfirms_ThenRefusedAndNothingStored", async () => {
    const { settings, store } = await setup();

    await expect(settings.confirmProject("web", "agent:run-1")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await store.getProject("web")).toBeNull();
    await expect(settings.confirmProject("nope", OWNER)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("GivenANonClaudeModel_WhenSaved_ThenRefusedNamingTheRouteAndNothingStored", async () => {
    const { settings, store } = await setup();
    const bad = fields();
    bad.tiers.fast = [{ harness: "claude-code", provider: "claude-sub", model: "gpt-5" }];
    await expect(settings.putGlobal(bad, null, OWNER)).rejects.toMatchObject({
      code: "invalid_field",
      details: ["tier fast, route 1: agent tool claude-code takes only Claude models, not gpt-5"],
    });
    expect((await store.getGlobal()).updatedAt).toBeNull();
  });

  it.each([
    ["a direct chat route", { harness: "direct", provider: "claude-api", model: "opus" }],
    ["a removed agent tool", { harness: "jules", provider: "google-sub", model: "jules" }],
  ])("GivenATierRouteOn%s_WhenSaved_ThenRefusedNotDropped", async (_, route) => {
    // ADR-0273: reading drops such a route; a save names it so nothing is lost silently.
    const { settings, store } = await setup();
    const bad = fields();
    bad.tiers.fast = [route as Route];
    await expect(settings.putGlobal(bad, null, OWNER)).rejects.toMatchObject({
      code: "invalid_field",
      details: ["tier fast, route 1: a tier's routes run on agent tool claude-code only"],
    });
    expect((await store.getGlobal()).updatedAt).toBeNull();
  });

  it("GivenAnAcceptedGlobalSave_WhenSaved_ThenOneConfigChangeNamesWhoAndWhat", async () => {
    const { settings, changes } = await setup();
    const next = fields();
    next.providers["claude-api"].enabled = true;
    next.tiers.cheap = [apiHaiku];
    await settings.putGlobal(next, null, OWNER, "try the API on cheap");
    const logged = await (changes as InMemoryConfigChangeStore).get("change-1");
    expect(logged).toMatchObject({
      entity: "routing",
      entityId: "global",
      projectId: null,
      actor: "andy",
      reason: "try the API on cheap",
      status: "applied",
    });
    expect(Object.keys(logged!.diff).sort()).toEqual(["providers", "tiers"]);
  });

  it("GivenAProjectSave_WhenAccepted_ThenItShowsInThatProjectsChangeLog", async () => {
    const { settings, changes } = await setup();
    const narrower = fields();
    narrower.providers["claude-sub"].pausePct = 60;
    narrower.providers["claude-sub"].warnPct = 50;
    await settings.putProject("web", narrower, null, OWNER);
    const log = await changes.listForProject("web");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ entity: "routing", entityId: "web", projectId: "web" });
    expect((await settings.project("web")).effective.providers["claude-sub"].pausePct).toBe(60);
  });

  it("GivenAProjectEnablingAProviderGlobalDisables_WhenSaved_ThenStored", async () => {
    const { settings } = await setup();
    const own = fields();
    own.providers["claude-api"].enabled = true;
    own.providers["claude-sub"].reservePct = 5;
    const saved = await settings.putProject("web", own, null, OWNER);
    expect(saved.providers["claude-api"].enabled).toBe(true);
    expect((await settings.project("web")).effective.providers["claude-sub"].reservePct).toBe(5);
  });

  // AI-868: a save may clear why a task couldn't start; Autopilot's pass runs after it.
  it("GivenAHookAfterProjectSaves_WhenAProjectIsSaved_ThenItRunsAndItsFailureNeverFailsTheSave", async () => {
    const { settings } = await setup();
    const hook = vi.fn(async (_projectId: string) => {
      throw new Error("pass failed");
    });
    settings.onProjectSaved(hook);
    const saved = await settings.putProject("web", fields(), null, OWNER);
    expect(saved.projectId).toBe("web");
    expect(hook).toHaveBeenCalledWith("web");
  });

  it("GivenProjectAITurningClaudeApiOff_WhenSaved_ThenRefusedAndNothingStored", async () => {
    const { settings, store } = await setup();
    const off = fields();
    off.providers["claude-api"].enabled = false;
    await expect(settings.putProject("ai", off, null, OWNER)).rejects.toMatchObject({
      code: "invalid_field",
      details: ["provider claude-api stays on for this project"],
    });
    expect(await store.getProject("ai")).toBeNull();
  });

  it("GivenProjectAIWithNoConfig_WhenRead_ThenClaudeApiReadsOn", async () => {
    const { settings } = await setup();
    const ai = await settings.project("ai");
    expect(ai.config).toBeNull();
    expect(ai.effective.providers["claude-api"].enabled).toBe(true);
    expect(
      (await settings.overview(["ai", "web"])).projects.map(
        (p) => p.effective.providers["claude-api"].enabled,
      ),
    ).toEqual([true, false]);
  });

  it("GivenProjectAIWithNoConfig_WhenATierIsSet_ThenItSavesWithClaudeApiOn", async () => {
    const { settings } = await setup();
    const saved = await settings.setGroupTier("ai", "planning", "cheap", OWNER);
    expect(saved.providers["claude-api"].enabled).toBe(true);
  });

  it("GivenAnUnchangedSave_WhenSaved_ThenNoConfigChange", async () => {
    const { settings, changes } = await setup();
    const saved = await settings.putGlobal(fields(), null, OWNER);
    await settings.putGlobal(fields(), saved.updatedAt, OWNER);
    // The first save changed nothing either: the stored global equals the defaults.
    expect(await (changes as InMemoryConfigChangeStore).get("change-1")).toBeNull();
  });

  it.each(["agent:run-1", "system"] as const)(
    "GivenTheCaller%s_WhenSaving_ThenForbidden",
    async (actor) => {
      const { settings } = await setup();
      await expect(settings.putGlobal(fields(), null, actor)).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(settings.setTierRoutes("web", "fast", [], actor)).rejects.toMatchObject({
        code: "forbidden",
      });
    },
  );

  it("GivenAStaleRead_WhenSaved_ThenConflict", async () => {
    const { settings } = await setup();
    const next = fields();
    next.groups.planning = "cheap";
    await settings.putGlobal(next, null, OWNER);
    await expect(settings.putGlobal(fields(), null, OWNER)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("GivenATierEdit_WhenSetForAProjectWithoutAConfig_ThenItStartsFromGlobal", async () => {
    const { settings } = await setup();
    const saved = await settings.setTierRoutes(
      "web",
      "fast",
      [{ harness: "claude-code", provider: "claude-sub", model: "sonnet" }],
      OWNER,
    );
    expect(saved.scope).toBe("project");
    expect(saved.groups).toEqual(DEFAULT_ROUTING.groups);
  });

  it("GivenAProjectRouteGlobalDoesntList_WhenSet_ThenStored", async () => {
    const { settings } = await setup();
    const routes = [{ harness: "claude-code", provider: "claude-sub", model: "opus" }] as Route[];
    const saved = await settings.setTierRoutes("web", "fast", routes, OWNER);
    expect(saved.tiers.fast).toEqual(routes);
  });

  it("GivenTheChangeLogFails_WhenSaved_ThenTheSaveStandsAndAnErrorIsLogged", async () => {
    const failing = new InMemoryConfigChangeStore();
    vi.spyOn(failing, "append").mockRejectedValue(new Error("down"));
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { settings, store } = await setup(failing);
    const next = fields();
    next.groups.planning = "cheap";
    await settings.putGlobal(next, null, OWNER);
    expect((await store.getGlobal()).groups.planning).toBe("cheap");
    expect(
      logs.mock.calls.some(([line]) => String(line).includes("config change not recorded")),
    ).toBe(true);
  });

  it("GivenAnUnknownProject_WhenReadOrSaved_ThenNotFound", async () => {
    const { settings } = await setup();
    await expect(settings.project("ops")).rejects.toMatchObject({ code: "not_found" });
    await expect(settings.putProject("ops", fields(), null, OWNER)).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("RoutingSettings edits and overview", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenMoreProjectsThanTheCap_WhenOverviewed_ThenGlobalOnceAndCappedAndSaysSo", async () => {
    const { settings, store } = await setup();
    const getGlobal = vi.spyOn(store, "getGlobal");
    const ids = Array.from({ length: ROUTING_VIEW_MAX_PROJECTS + 3 }, (_, i) => `p${i}`);
    const view = await settings.overview(ids);
    expect(view.projects).toHaveLength(ROUTING_VIEW_MAX_PROJECTS);
    expect(view.truncated).toBe(true);
    expect(getGlobal).toHaveBeenCalledTimes(1);
  });

  it("GivenAProviderAndAGroupTier_WhenSetGlobally_ThenBothSavedAndEachLogged", async () => {
    const { settings, changes } = await setup();
    await settings.setProvider(
      null,
      "claude-api",
      { ...DEFAULT_ROUTING.providers["claude-api"], enabled: true },
      OWNER,
    );
    const saved = await settings.setGroupTier(null, "reviewing", "cheap", OWNER);
    expect(saved.providers["claude-api"]).toMatchObject({ enabled: true });
    expect(saved.groups.reviewing).toBe("cheap");
    expect(await (changes as InMemoryConfigChangeStore).get("change-2")).toMatchObject({
      entityId: "global",
      diff: { groups: expect.anything() },
    });
  });

  it("GivenLSetToFrontier_WhenSavedAgainWithoutSizeTiers_ThenItStaysAndIsLoggedAndRevertible", async () => {
    const { settings, changes } = await setup();
    const set = await settings.setSizeTier("web", "L", "frontier", OWNER, "hard tickets");
    expect(set.sizeTiers).toEqual({ S: "fast", M: "strong", L: "frontier" });
    const { sizeTiers: _dropped, ...without } = fields();
    const next = await settings.putProject("web", without, set.updatedAt, OWNER);
    expect(next.sizeTiers.L).toBe("frontier");
    const logged = await changes.listForProject("web");
    const change = logged.find((c) => "sizeTiers" in c.diff && c.reason === "hard tickets");
    expect(change).toBeDefined();
    // The project's first save logged every part; revert the size change made on top of it.
    const again = await settings.setSizeTier("web", "M", "fast", OWNER);
    expect(again.sizeTiers.M).toBe("fast");
    const latest = (await changes.listForProject("web")).find(
      (c) => "sizeTiers" in c.diff && c.reason === "",
    )!;
    const { config } = await settings.revert(latest.id, OWNER);
    expect(config.sizeTiers).toEqual({ S: "fast", M: "strong", L: "frontier" });
  });

  it("GivenProjectAITurningClaudeApiOffOverMcp_WhenSet_ThenRefused", async () => {
    const { settings } = await setup();
    await expect(
      settings.setProvider(
        "ai",
        "claude-api",
        { ...DEFAULT_ROUTING.providers["claude-api"], enabled: false },
        OWNER,
      ),
    ).rejects.toMatchObject({ code: "invalid_field" });
  });
});

describe("RoutingSettings revert and global log (AI-275)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const cheaperRefine = () => {
    const next = fields();
    next.groups.planning = "cheap";
    return next;
  };

  it("GivenAGlobalChange_WhenReverted_ThenTheConfigIsBackTheRevertIsLoggedAndTheOriginalMarked", async () => {
    const { settings, store, changes } = await setup();
    await settings.putGlobal(cheaperRefine(), null, OWNER);
    const [change] = await settings.globalChanges(OWNER);
    const { config, reverted } = await settings.revert(change!.id, OWNER);
    expect(config.groups.planning).toBe("strong");
    expect((await store.getGlobal()).groups.planning).toBe("strong");
    expect(reverted.status).toBe("reverted");
    const log = await settings.globalChanges(OWNER);
    expect(log.map((c) => c.reason)).toEqual([`Revert of ${change!.id}`, ""]);
    expect(await (changes as InMemoryConfigChangeStore).get(change!.id)).toMatchObject({
      status: "reverted",
    });
  });

  it("GivenALaterChangeToTheSamePart_WhenTheOlderIsReverted_ThenRefusedNamingIt", async () => {
    const { settings } = await setup();
    const first = await settings.putGlobal(cheaperRefine(), null, OWNER);
    const again = cheaperRefine();
    again.groups.reviewing = "cheap";
    await settings.putGlobal(again, first.updatedAt, OWNER);
    const [newer, older] = await settings.globalChanges(OWNER);
    await expect(settings.revert(older!.id, OWNER)).rejects.toMatchObject({
      code: "not_revertible",
      message: expect.stringContaining(`groups changed since, by config change ${newer!.id}`),
    });
  });

  it("GivenAChangeLoggedBeforeStepGroups_WhenReverted_ThenRefusedAsMadeBeforeStepGroups", async () => {
    const { settings, changes } = await setup();
    await settings.putGlobal(cheaperRefine(), null, OWNER);
    const [change] = await settings.globalChanges(OWNER);
    // An entry written before AI-777: its diff names the old per-step `steps` field.
    const legacy = await changes.append({
      ...change!,
      id: "legacy-steps",
      diff: { steps: { from: { review: "strong" }, to: { review: "fast" } } },
    });
    await expect(settings.revert(legacy.id, OWNER)).rejects.toMatchObject({
      code: "not_revertible",
      message: "config change legacy-steps changed steps, made before step groups",
    });
  });

  it("GivenAProjectsFirstSave_WhenReverted_ThenRefusedAsThereWasNothingBefore", async () => {
    const { settings, changes } = await setup();
    const narrower = fields();
    narrower.providers["claude-sub"].warnPct = 60;
    await settings.putProject("web", narrower, null, OWNER);
    const [change] = await changes.listForProject("web");
    await expect(settings.revert(change!.id, OWNER)).rejects.toMatchObject({
      code: "not_revertible",
      message: expect.stringContaining("was the first save"),
    });
  });

  it("GivenAProjectsSecondSave_WhenReverted_ThenItsBeforeValuesAreBack", async () => {
    const { settings, changes, store } = await setup();
    const first = fields();
    first.providers["claude-sub"].warnPct = 60;
    const saved = await settings.putProject("web", first, null, OWNER);
    const second = structuredClone(first);
    second.providers["claude-sub"].warnPct = 50;
    await settings.putProject("web", second, saved.updatedAt, OWNER);
    const [latest] = await changes.listForProject("web");
    await settings.revert(latest!.id, OWNER);
    expect((await store.getProject("web"))?.providers["claude-sub"].warnPct).toBe(60);
  });

  it("GivenAProjectAIChangeWhoseBeforeValuesTurnClaudeApiOff_WhenReverted_ThenRefusedAndTheConfigStands", async () => {
    // A config stored before the always-on rule (written past the save check).
    const { settings, changes, store } = await setup();
    const off = fields();
    off.providers["claude-api"].enabled = false;
    const stored = await store.put({ scope: "project", projectId: "ai", ...off }, null);
    const on = fields();
    on.providers["claude-api"].enabled = true;
    await settings.putProject("ai", on, stored.updatedAt, OWNER);
    const [change] = await changes.listForProject("ai");
    await expect(settings.revert(change!.id, OWNER)).rejects.toMatchObject({
      code: "invalid_field",
      details: ["provider claude-api stays on for this project"],
    });
    expect((await store.getProject("ai"))?.providers["claude-api"].enabled).toBe(true);
  });

  it("GivenMarkingFailedOnce_WhenTheRevertIsRetried_ThenTheMarkCompletesWithoutSavingAgain", async () => {
    const { settings, store, changes } = await setup();
    await settings.putGlobal(cheaperRefine(), null, OWNER);
    const [change] = await settings.globalChanges(OWNER);
    const log = changes as InMemoryConfigChangeStore;
    vi.spyOn(log, "markReverted").mockRejectedValueOnce(new Error("unavailable"));
    await expect(settings.revert(change!.id, OWNER)).rejects.toThrow("unavailable");
    expect((await store.getGlobal()).groups.planning).toBe("strong");
    const saves = (await settings.globalChanges(OWNER)).length;

    const { reverted } = await settings.revert(change!.id, OWNER);
    expect(reverted.status).toBe("reverted");
    expect(await settings.globalChanges(OWNER)).toHaveLength(saves);
  });

  it("GivenAProjectChangeTheCallerCantRead_WhenReverted_ThenNotFoundAndNothingSaved", async () => {
    const { settings, changes, store } = await setup();
    const first = fields();
    first.providers["claude-sub"].warnPct = 60;
    const saved = await settings.putProject("web", first, null, OWNER);
    const second = structuredClone(first);
    second.providers["claude-sub"].warnPct = 50;
    await settings.putProject("web", second, saved.updatedAt, OWNER);
    const [latest] = await changes.listForProject("web");
    await expect(settings.revert(latest!.id, OWNER, async () => false)).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await store.getProject("web"))?.providers["claude-sub"].warnPct).toBe(50);
  });

  it.each(["agent:run-1", "system"] as const)(
    "GivenTheCaller%s_WhenListingGlobalChanges_ThenForbidden",
    async (actor) => {
      const { settings } = await setup();
      await expect(settings.globalChanges(actor)).rejects.toMatchObject({ code: "forbidden" });
    },
  );

  it("GivenAPartChangedOutsideTheLog_WhenReverted_ThenRefused", async () => {
    const { settings, store } = await setup();
    await settings.putGlobal(cheaperRefine(), null, OWNER);
    const [change] = await settings.globalChanges(OWNER);
    const current = await store.getGlobal();
    await store.put(
      {
        ...current,
        scope: "global",
        projectId: null,
        groups: { ...current.groups, planning: "fast" },
      },
      current.updatedAt,
    );
    await expect(settings.revert(change!.id, OWNER)).rejects.toMatchObject({
      code: "not_revertible",
      message: expect.stringContaining("outside the change log"),
    });
  });

  it.each(["agent:run-1", "system"] as const)(
    "GivenTheCaller%s_WhenReverting_ThenForbidden",
    async (actor) => {
      const { settings } = await setup();
      await settings.putGlobal(cheaperRefine(), null, OWNER);
      const [change] = await settings.globalChanges(OWNER);
      await expect(settings.revert(change!.id, actor)).rejects.toMatchObject({ code: "forbidden" });
    },
  );

  it("GivenAProjectChangeAndASettingsChange_WhenListingGlobal_ThenOnlyGlobalRouting", async () => {
    const { settings, changes } = await setup();
    await settings.putGlobal(cheaperRefine(), null, OWNER);
    const narrower = fields();
    narrower.providers["claude-sub"].warnPct = 60;
    await settings.putProject("web", narrower, null, OWNER);
    expect((await settings.globalChanges(OWNER)).map((c) => c.entityId)).toEqual(["global"]);
    expect(await changes.listForProject("web")).toHaveLength(1);
  });
});
