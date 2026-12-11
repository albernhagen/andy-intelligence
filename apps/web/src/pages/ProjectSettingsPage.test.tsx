import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import {
  ConfigChange,
  DeployKind,
  EnvironmentPolicy,
  ExecutorKind,
  MergeMode,
  PlanApproval,
  Worker,
} from "@andy/contracts";
import {
  AUTONOMY_ALWAYS_YOURS,
  AUTONOMY_LEVELS,
  AUTONOMY_TEXT,
  DEFAULT_ROUTE,
  MERGE_MODE_TEXT,
} from "@andy/domain";
import { renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";

/**
 * AI-46: one project's settings at /p/<project>/settings, against the in-process API. AI-372: one
 * section at a time beside section links, every picker's options shown with descriptions,
 * switches for on/off settings, and each save confirmed at its control.
 */

async function withProjects(path: string) {
  const h = renderApp(path);
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await h.tracker.createProject({ name: "Ops", key: "OPS" });
  await h.queryClient.invalidateQueries();
  return h;
}

type Harness = ReturnType<typeof renderApp>;

const pathname = (h: Harness) => h.router.state.location.pathname;

const settings = () => screen.findByRole("region", { name: "Settings" });

/** Opens a section by its link, as Andy would, and returns its settings. */
async function open(h: Harness, name: string) {
  const nav = await screen.findByRole("navigation", { name: "Settings sections" });
  await h.user.click(within(nav).getByRole("link", { name: new RegExp(`^${name}`) }));
  return within(await screen.findByRole("region", { name }));
}

const isOn = (el: HTMLElement) => el.getAttribute("aria-checked") === "true";

/** The picked option's name in a radio group, e.g. "Per epic". */
const picked = (group: HTMLElement) =>
  within(group)
    .getAllByRole("radio")
    .find(isOn)
    ?.querySelector(".font-medium")
    ?.textContent?.trim();

/** Every option name shown in a radio group, in order. */
const optionNames = (group: HTMLElement) =>
  within(group)
    .getAllByRole("radio")
    .map((r) => r.querySelector(".font-medium")?.textContent?.trim());

afterEach(() => window.localStorage.clear());

describe("project settings page", () => {
  it("GivenAProjectBoard_WhenAndyPicksAutomationInTheSidebarsSettings_ThenThatProjectsSettingsOpen", async () => {
    const h = await withProjects("/p/ops");
    const sidebar = await screen.findByRole("navigation", { name: "Settings" });
    await h.user.click(within(sidebar).getByRole("link", { name: "Automation" }));

    await waitFor(() => expect(pathname(h)).toBe("/p/ops/settings"));
    expect(await screen.findByText("OPS: Ops settings")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const current = within(nav).getByRole("link", { name: "Automation" });
    expect(current.getAttribute("aria-current")).toBe("page");
  });

  it("GivenAllProjects_WhenTheSidebarRenders_ThenSettingsHasOnlyTheGlobalPages", async () => {
    await withProjects("/all/inbox");
    const sidebar = await screen.findByRole("navigation", { name: "Settings" });
    expect(
      within(sidebar)
        .getAllByRole("link")
        .map((l) => l.textContent),
    ).toEqual(["GitHub", "Your computers", "Models", "Email"]);
  });

  it("GivenAProject_WhenItsSettingsOpen_ThenNineSectionLinksInOrderAndOneSectionShows", async () => {
    await withProjects("/p/ai/settings");
    const nav = await screen.findByRole("navigation", { name: "Settings sections" });

    const names = within(nav)
      .getAllByRole("link")
      .map((l) => l.textContent?.replace(/\d+ left$/, "").trim());
    expect(names).toEqual([
      "Setup",
      "Automation",
      "Models",
      "Limits",
      "Defaults",
      "Notifications",
      "Platform files",
      "Logo",
      "Changes",
    ]);
    const body = await settings();
    expect(within(body).getByRole("heading", { name: "Automation" })).toBeTruthy();
    expect(within(body).queryByRole("region", { name: "Limits" })).toBeNull();
  });

  it("GivenTheSectionLinks_WhenAndyPicksLimits_ThenTheHashNamesItAndOnlyLimitsShows", async () => {
    const h = await withProjects("/p/ai/settings");

    const limits = await open(h, "Limits");

    expect(h.router.state.location.hash).toBe("limits");
    expect(limits.getByLabelText("Agent tasks at once")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Automation" })).toBeNull();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getByRole("link", { name: "Limits" }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("GivenALinkToASection_WhenItOpens_ThenThatSectionShows", async () => {
    await withProjects("/p/ai/settings#changes");
    expect(await screen.findByText("No settings changes yet.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Automation" })).toBeNull();
  });

  it("GivenEachSection_WhenOpened_ThenItHoldsItsSettings", async () => {
    const h = await withProjects("/p/ai/settings");

    const automation = await open(h, "Automation");
    expect(automation.getByRole("radiogroup", { name: "Merge mode" })).toBeTruthy();
    expect(automation.getByRole("radiogroup", { name: "Plan approval" })).toBeTruthy();
    for (const name of ["Auto-refine", "Builds", "Auto-build"])
      expect(automation.getByRole("switch", { name })).toBeTruthy();

    const limits = await open(h, "Limits");
    expect(limits.getByLabelText("Agent tasks at once")).toBeTruthy();
    expect(limits.getByRole("switch", { name: "Paused" })).toBeTruthy();
    expect(limits.getByLabelText("Questions per day")).toBeTruthy();
    expect(await limits.findByRole("region", { name: "Spend caps" })).toBeTruthy();

    const defaults = await open(h, "Defaults");
    for (const name of ["Default worker", "Runs on", "Deploy kind", "Environments"])
      expect(defaults.getByRole("radiogroup", { name })).toBeTruthy();

    const notifications = await open(h, "Notifications");
    expect(notifications.getByRole("switch", { name: "Email notifications" })).toBeTruthy();

    await open(h, "Setup");
    expect(await screen.findByRole("region", { name: "Project plan" })).toBeTruthy();
  });

  it("GivenAnAutopilotAction_WhenAndyUndoesIt_ThenTheProposalIsPendingAgainAndTheRowSaysUndone", async () => {
    const h = await withProjects("/p/ai/settings");
    const change = {
      id: "c1",
      entity: "agent_config",
      entityId: "AGENTS.md",
      diff: { file: "AGENTS.md" },
      actor: "agent",
      reason: "repeated",
      status: "pending" as const,
      createdAt: "2026-12-10T10:00:00.000Z",
      appliedAt: null,
      projectId: "ai",
      dedupeKey: "k1",
    };
    await h.configChanges.createPending(ConfigChange.parse(change), 10);
    await h.configChanges.decide("c1", "rejected", "autopilot", "2026-12-10T10:05:00.000Z");
    await h.autopilotLog.update("ai", () => ({
      state: {
        actions: [
          {
            id: "a1",
            projectId: "ai",
            kind: "reject_config_change",
            subject: { type: "config_change", id: "c1", title: "Review lesson: edge-case" },
            reason: "Recommended reject: too generic.",
            at: "2026-12-10T10:05:00.000Z",
            pullRequest: null,
            undoneAt: null,
            undoneBy: null,
          },
        ],
      },
      result: null,
    }));

    const automation = await open(h, "Automation");
    expect(isOn(automation.getByRole("switch", { name: "Autopilot" }))).toBe(true);
    const row = await automation.findByRole("listitem", { name: "Autopilot action a1" });
    expect(row.textContent).toContain("Rejected config proposal: Review lesson: edge-case");
    await h.user.click(within(row).getByRole("button", { name: "Undo" }));

    await waitFor(() => expect(within(row).queryByText("Undone")).toBeTruthy());
    expect((await h.configChanges.get("c1"))?.status).toBe("pending");
  });

  it("GivenARestartedTask_WhenAutopilotActivityShows_ThenItsTicketKeyIsALink", async () => {
    const h = await withProjects("/p/ai/settings");
    await h.autopilotLog.update("ai", () => ({
      state: {
        actions: [
          {
            id: "a2",
            projectId: "ai",
            kind: "restart_task",
            subject: { type: "ticket", id: "t1", title: "AI-712: Fix main" },
            reason: "Started the build task again: the platform was deployed after it failed.",
            at: "2026-12-10T10:05:00.000Z",
            pullRequest: null,
            undoneAt: null,
            undoneBy: null,
            runId: "r2",
          },
        ],
      },
      result: null,
    }));

    const automation = await open(h, "Automation");
    const row = await automation.findByRole("listitem", { name: "Autopilot action a2" });
    expect(row.textContent).toContain("Started a failed task again: AI-712: Fix main");
    expect(
      within(row)
        .getByRole("link", { name: /AI-712/ })
        .getAttribute("href"),
    ).toBe("/p/ai/t/AI-712");
  });

  it("GivenStoredSettings_WhenThePageOpens_ThenEverySettingShowsItsValueByName", async () => {
    const h = renderApp("/p/ai/settings");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.tracker.updateProject("ai", {
      buildEnabled: true,
      buildEnabledBy: "andy@example.com",
      buildEnabledAt: "2026-11-08T12:00:00.000Z",
      autoBuild: true,
      planApproval: "m-and-l",
      autoRefine: false,
      dailyQuestionCap: 7,
      mergeMode: "epic",
      runsAtOnce: 3,
      paused: true,
      defaultWorker: "ask",
      executor: "local",
      environments: "dev-and-prod",
      deployKind: "cloud-run",
      lastDispatch: { decision: "paused", at: "2026-11-09T12:00:00.000Z" },
    });
    await h.queryClient.invalidateQueries();

    const automation = await open(h, "Automation");
    expect(isOn(automation.getByRole("switch", { name: "Builds" }))).toBe(true);
    expect(automation.getByText(/\(on since /)).toBeTruthy();
    expect(isOn(automation.getByRole("switch", { name: "Auto-build" }))).toBe(true);
    expect(isOn(automation.getByRole("switch", { name: "Auto-refine" }))).toBe(false);
    expect(picked(automation.getByRole("radiogroup", { name: "Plan approval" }))).toBe(
      "Medium and large",
    );
    expect(picked(automation.getByRole("radiogroup", { name: "Merge mode" }))).toBe("Per epic");
    expect(automation.getByText(/over MCP it can only be tightened/)).toBeTruthy();

    const limits = await open(h, "Limits");
    expect((limits.getByLabelText("Agent tasks at once") as HTMLInputElement).value).toBe("3");
    expect((limits.getByLabelText("Questions per day") as HTMLInputElement).value).toBe("7");
    expect(isOn(limits.getByRole("switch", { name: "Paused" }))).toBe(true);
    expect(limits.getByText("Nothing starts: you paused this project.")).toBeTruthy();

    const defaults = await open(h, "Defaults");
    expect(picked(defaults.getByRole("radiogroup", { name: "Default worker" }))).toBe(
      "Ask each ticket",
    );
    expect(picked(defaults.getByRole("radiogroup", { name: "Runs on" }))).toBe(
      "Your computer (local runner)",
    );
    expect(picked(defaults.getByRole("radiogroup", { name: "Deploy kind" }))).toBe("Cloud Run");
    expect(picked(defaults.getByRole("radiogroup", { name: "Environments" }))).toBe("Dev and prod");
    expect(defaults.queryByText(/^Not in use/)).toBeNull();
  });

  it("GivenNoDeploys_WhenDefaultsOpen_ThenEnvironmentsSaysNotInUseUntilCloudRunIsPicked", async () => {
    const h = await withProjects("/p/ai/settings");
    const defaults = await open(h, "Defaults");
    expect(picked(defaults.getByRole("radiogroup", { name: "Deploy kind" }))).toBe("No deploys");
    expect(defaults.getByText(/^Not in use: this project does not deploy/)).toBeTruthy();

    await h.user.click(defaults.getByRole("radio", { name: /^Cloud Run/ }));

    await waitFor(async () =>
      expect((await h.tracker.getProject("ai"))?.deployKind).toBe("cloud-run"),
    );
    await waitFor(() => expect(defaults.queryByText(/^Not in use/)).toBeNull());
    expect((await h.tracker.getProject("ops"))?.deployKind).toBe("none");
  });

  it("GivenMergeMode_WhenAndyOpensAutomation_ThenAllFourModesShowWithNameDescriptionAndWhatWaits", async () => {
    const h = await withProjects("/p/ai/settings");
    const group = (await open(h, "Automation")).getByRole("radiogroup", { name: "Merge mode" });

    expect(optionNames(group)).toEqual(["Manual", "Per epic", "Low risk", "Merge when green"]);
    const radios = within(group).getAllByRole("radio");
    const YOU_MERGE = [
      "You merge: every PR",
      "You merge: one PR per epic, and tickets with no epic",
      "You merge: high-risk PRs",
      "You merge: owner-merge files only",
    ];
    MergeMode.options.forEach((mode, i) => {
      expect(radios[i]!.textContent).toContain(MERGE_MODE_TEXT[mode]);
      expect(radios[i]!.textContent).toContain(YOU_MERGE[i]);
    });
    expect(within(group.parentElement!).getByText("← Strictest")).toBeTruthy();
    expect(within(group.parentElement!).getByText("Loosest →")).toBeTruthy();
  });

  it("GivenEveryPicker_WhenItsSectionOpens_ThenEachOptionHasAPlainNameAndADescription", async () => {
    const h = await withProjects("/p/ai/settings");
    const RAW = new Set<string>([
      ...MergeMode.options,
      ...PlanApproval.options,
      ...Worker.options,
      ...ExecutorKind.options,
      ...EnvironmentPolicy.options,
      ...DeployKind.options,
    ]);
    const groups = [...(await open(h, "Automation")).getAllByRole("radiogroup")].map((g) => ({
      name: g.getAttribute("aria-label"),
      names: optionNames(g),
      g,
    }));
    const check = (list: typeof groups) => {
      for (const { names, g } of list) {
        for (const name of names) expect(RAW.has(name ?? "")).toBe(false);
        for (const radio of within(g).getAllByRole("radio"))
          expect(
            radio.querySelector(".text-muted-foreground")?.textContent?.length,
          ).toBeGreaterThan(10);
      }
    };
    check(groups);
    expect(groups.find((x) => x.name === "Plan approval")?.names).toEqual([
      "Never",
      "Medium and large",
      "Every ticket",
    ]);

    const defaults = (await open(h, "Defaults"))
      .getAllByRole("radiogroup")
      .map((g) => ({ name: g.getAttribute("aria-label"), names: optionNames(g), g }));
    check(defaults);
    expect(defaults.map((x) => x.names)).toEqual([
      ["Agent", "Me", "Ask each ticket"],
      ["GitHub Actions", "Your computer (local runner)"],
      ["No deploys", "Cloud Run"],
      ["Prod only", "Dev and prod"],
    ]);
  });

  it("GivenASetting_WhenChanged_ThenItSavesAtOnceAndSaysSavedAtThatControl", async () => {
    const h = await withProjects("/p/ai/settings");
    const automation = await open(h, "Automation");
    const toggle = automation.getByRole("switch", { name: "Auto-refine" });

    await h.user.click(toggle);

    const row = toggle.closest("label")!;
    expect(await within(row).findByText("Saved")).toBeTruthy();
    expect((await h.tracker.getProject("ai"))?.autoRefine).toBe(false);
    // Only the changed setting confirms.
    const builds = automation.getByRole("switch", { name: "Builds" }).closest("label")!;
    expect(within(builds).queryByText("Saved")).toBeNull();
  });

  it("GivenARefusedValue_WhenItIsSaved_ThenTheApisMessageShowsAtThatControl", async () => {
    const h = await withProjects("/p/ai/settings");
    const limits = await open(h, "Limits");
    const box = limits.getByLabelText("Questions per day");

    await h.user.clear(box);
    await h.user.type(box, "99");
    await h.user.tab();

    const row = box.closest("div.border-b") as HTMLElement;
    const alert = await within(row).findByRole("alert");
    expect(alert.textContent).toMatch(/50/);
    expect(within(row).queryByText("Saved")).toBeNull();
    expect((await h.tracker.getProject("ai"))?.dailyQuestionCap).toBe(5);
  });

  it("GivenBuildsOff_WhenThePageOpens_ThenAutoBuildIsDisabledAndTurningBuildsOnSavesWhoAndWhen", async () => {
    const h = await withProjects("/p/ai/settings");
    const automation = await open(h, "Automation");
    const autoBuild = automation.getByRole("switch", { name: "Auto-build" }) as HTMLButtonElement;
    expect(autoBuild.disabled).toBe(true);

    await h.user.click(automation.getByRole("switch", { name: "Builds" }));

    await waitFor(() => expect(autoBuild.disabled).toBe(false));
    expect(await automation.findByText(/\(on since /)).toBeTruthy();
    expect(await h.tracker.getProject("ai")).toMatchObject({
      buildEnabled: true,
      buildEnabledBy: "andy@example.com",
    });
  });

  it("GivenAnyByDefault_WhenAndyPicksSmallOnlyThenAnySize_ThenTheLimitIsSavedThenCleared", async () => {
    const h = await withProjects("/p/ai/settings");
    const automation = await open(h, "Automation");
    const group = automation.getByRole("radiogroup", { name: "Largest auto-build size" });
    expect(picked(group)).toBe("Any size");
    expect(optionNames(group)).toEqual([
      "Any size",
      "Small only",
      "Small and medium",
      "Any sized ticket",
    ]);

    await h.user.click(within(group).getByRole("radio", { name: /^Small only/ }));
    await waitFor(async () =>
      expect((await h.tracker.getProject("ai"))?.autoBuildMaxSize).toBe("S"),
    );
    await waitFor(() => expect(picked(group)).toBe("Small only"));

    await h.user.click(within(group).getByRole("radio", { name: /^Any size(?!d)/ }));
    await waitFor(async () =>
      expect((await h.tracker.getProject("ai"))?.autoBuildMaxSize).toBeNull(),
    );
    // The setting never turns auto-build on.
    expect((await h.tracker.getProject("ai"))?.autoBuild).toBe(false);
  });

  it("GivenANewProject_WhenAutomationOpens_ThenAutonomyShowsThreeLevelsWithAutopilotPicked", async () => {
    const h = await withProjects("/p/ai/settings");
    const group = (await open(h, "Automation")).getByRole("radiogroup", { name: "Autonomy" });

    expect(optionNames(group)).toEqual(AUTONOMY_LEVELS.map((l) => AUTONOMY_TEXT[l].label));
    expect(picked(group)).toBe("Autopilot");
    within(group)
      .getAllByRole("radio")
      .forEach((radio, i) => {
        const text = AUTONOMY_TEXT[AUTONOMY_LEVELS[i]!];
        expect(radio.textContent).toContain(text.runs);
        expect(radio.textContent).toContain(text.yours);
      });
    expect(screen.getByText(new RegExp(`^${AUTONOMY_ALWAYS_YOURS}`))).toBeTruthy();
  });

  it("GivenAutopilot_WhenAndyPicksManual_ThenEverySwitchMovesAndASwitchChangedAloneShowsCustomWithReset", async () => {
    const h = await withProjects("/p/ai/settings");
    const automation = await open(h, "Automation");
    const group = automation.getByRole("radiogroup", { name: "Autonomy" });

    await h.user.click(within(group).getByRole("radio", { name: /^Manual/ }));
    await waitFor(async () =>
      expect(await h.tracker.getProject("ai")).toMatchObject({
        mergeMode: "manual",
        autoBump: false,
        autoCatchUp: false,
        autopilot: false,
      }),
    );
    await waitFor(() => expect(picked(group)).toBe("Manual"));

    await h.user.click(automation.getByRole("switch", { name: "Autopilot" }));
    await waitFor(() =>
      expect(
        screen.getByText(/^Custom, based on Manual\. Reset changes Autopilot: on → off\./),
      ).toBeTruthy(),
    );
    expect(picked(group)).toBeUndefined();

    await h.user.click(screen.getByRole("button", { name: "Reset to Manual" }));
    await waitFor(() => expect(picked(group)).toBe("Manual"));
    expect((await h.tracker.getProject("ai"))?.autopilot).toBe(false);
  });

  it("GivenAProject_WhenAndyChangesSettings_ThenEachSavesThroughThePatchAndShowsTheSavedValue", async () => {
    const h = await withProjects("/p/ai/settings");

    const automation = await open(h, "Automation");
    await h.user.click(automation.getByRole("radio", { name: /^Every ticket/ }));
    await waitFor(async () => expect((await h.tracker.getProject("ai"))?.planApproval).toBe("all"));
    await waitFor(() =>
      expect(picked(automation.getByRole("radiogroup", { name: "Plan approval" }))).toBe(
        "Every ticket",
      ),
    );

    const defaults = await open(h, "Defaults");
    await h.user.click(defaults.getByRole("radio", { name: /^Dev and prod/ }));
    await waitFor(async () =>
      expect((await h.tracker.getProject("ai"))?.environments).toBe("dev-and-prod"),
    );
    await h.user.click(defaults.getByRole("radio", { name: /^Me/ }));
    await waitFor(async () => expect((await h.tracker.getProject("ai"))?.defaultWorker).toBe("me"));

    const limits = await open(h, "Limits");
    await h.user.click(limits.getByRole("switch", { name: "Paused" }));
    await waitFor(async () => expect((await h.tracker.getProject("ai"))?.paused).toBe(true));

    const dial = limits.getByRole("spinbutton", { name: "Agent tasks at once" });
    await waitFor(() => expect((dial as HTMLInputElement).disabled).toBe(false));
    await h.user.clear(dial);
    await h.user.type(dial, "3");
    await h.user.tab();
    await waitFor(async () => expect((await h.tracker.getProject("ai"))?.runsAtOnce).toBe(3));

    // The other project is untouched.
    expect(await h.tracker.getProject("ops")).toMatchObject({
      planApproval: "none",
      paused: false,
      runsAtOnce: 2,
      environments: "prod-only",
    });
  });

  it("GivenAnIdleDecision_WhenLimitsOpen_ThenTheReasonIsShown", async () => {
    const h = renderApp("/p/ai/settings#limits");
    await h.tracker.createProject({ name: "AI", key: "AI" });
    await h.tracker.updateProject("ai", {
      autoBuild: true,
      buildEnabled: true,
      lastDispatch: { decision: "prs_waiting_cap", at: "2026-11-09T12:00:00.000Z" },
    });
    await h.queryClient.invalidateQueries();
    expect(await screen.findByText(/too many agent PRs wait for you/)).toBeTruthy();
  });

  it("GivenAnUnknownProject_WhenItsSettingsOpen_ThenNotFound", async () => {
    await withProjects("/p/nope/settings");
    expect(await screen.findByText("Project not found.")).toBeTruthy();
  });

  it("GivenAProjectStoredBeforeMergeModes_WhenAModeIsPicked_ThenItIsSavedAndTheSuggestionGoes", async () => {
    const h = renderApp("/p/ops/settings");
    await h.tracker.createProject({ name: "Ops", key: "OPS" });
    await h.tracker.updateProject("ops", { mergeMode: null, autoMerge: "none" });
    await h.queryClient.invalidateQueries();
    const automation = await open(h, "Automation");
    const group = automation.getByRole("radiogroup", { name: "Merge mode" });

    // ADR-0134: not set means the gate merges nothing; the old setting only suggests a mode.
    expect(picked(group)).toBeUndefined();
    expect(
      automation.getByText(/Not set: the merge check merges nothing\. Suggested: Manual/),
    ).toBeTruthy();
    const manual = within(group).getByRole("radio", { name: /^Manual/ });
    expect(within(manual).getByText("Suggested")).toBeTruthy();

    await h.user.click(within(group).getByRole("radio", { name: /^Low risk/ }));

    await waitFor(async () =>
      expect((await h.tracker.getProject("ops"))?.mergeMode).toBe("low-risk"),
    );
    await waitFor(() => expect(automation.queryByText(/Not set/)).toBeNull());
    expect(within(group).queryByText("Suggested")).toBeNull();
  });
});

describe("/projects", () => {
  it("GivenARememberedProject_WhenProjectsLoads_ThenItRedirectsToThatProjectsSettings", async () => {
    window.localStorage.setItem("andy.scope", "p:ops");
    const h = await withProjects("/projects");
    await waitFor(() => expect(pathname(h)).toBe("/p/ops/settings"));
    expect(await screen.findByText("OPS: Ops settings")).toBeTruthy();
  });

  it("GivenNoRememberedProject_WhenProjectsLoads_ThenItRedirectsToTheFirstProjectsSettings", async () => {
    const h = await withProjects("/projects");
    await waitFor(() => expect(pathname(h)).toBe("/p/ai/settings"));
  });

  it("GivenProjects_WhenAndyPicksAddProject_ThenTheNewProjectFormOpens", async () => {
    const h = await withProjects("/p/ai");
    await h.user.click(await screen.findByRole("button", { name: /AI Andy Intelligence/ }));
    await h.user.click(await screen.findByRole("menuitem", { name: /Add project/ }));
    await waitFor(() => expect(pathname(h)).toBe("/projects/new"));
    expect(screen.getByRole("button", { name: "Create project" })).toBeTruthy();
  });

  // AI-74: the clear sits beside the idle reason while a reading holds auto-build at the reserve.
  describe("clear quota idle", () => {
    const highReading = (takenAt = new Date().toISOString()) => ({
      provider: "claude-sub" as const,
      window: "5h" as const,
      usedPct: 92,
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
      source: "test",
      takenAt,
      confidence: "high" as const,
    });

    async function idleAtReserve() {
      const h = renderApp("/p/ai/settings#limits");
      await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
      await h.tracker.updateProject("ai", {
        autoBuild: true,
        buildEnabled: true,
        lastDispatch: { decision: "quota_reserve", at: "2026-11-09T12:00:00.000Z" },
      });
      const reading = highReading();
      await h.quota.save([reading]);
      await h.queryClient.invalidateQueries();
      const list = await settings();
      await within(list).findByText(/Nothing new starts: subscription quota is at its reserve/);
      return { h, list, reading };
    }

    it("GivenDispatchIdleAtTheReserve_WhenAndyClears_ThenTheButtonGoesAndTheReadingIsDiscarded", async () => {
      const { h, list } = await idleAtReserve();
      await h.user.click(within(list).getByRole("button", { name: "Clear quota idle" }));
      await waitFor(() =>
        expect(within(list).queryByRole("button", { name: "Clear quota idle" })).toBeNull(),
      );
      const [latest] = await h.quota.latest("claude-sub");
      expect(latest?.discarded?.by).toBe("andy@example.com");
    });

    it("GivenTheReadingWasAlreadyCleared_WhenAndyClearsAgain_ThenTheRefusalIsShown", async () => {
      const { h, list, reading } = await idleAtReserve();
      await h.quota.discard("claude-sub", [reading], {
        by: "andy@example.com",
        at: new Date().toISOString(),
      });
      await h.user.click(within(list).getByRole("button", { name: "Clear quota idle" }));
      expect(await within(list).findByText(/nothing to clear/)).toBeTruthy();
    });

    it("GivenQuotaBelowTheReserve_WhenThePageOpens_ThenNoClearIsOffered", async () => {
      const h = renderApp("/p/ai/settings#limits");
      await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
      await h.quota.save([{ ...highReading(), usedPct: 40 }]);
      await h.queryClient.invalidateQueries();
      const list = await settings();
      await within(list).findByRole("switch", { name: "Paused" });
      expect(within(list).queryByRole("button", { name: "Clear quota idle" })).toBeNull();
    });
  });

  it("GivenNoProjectPlan_WhenSetupOpens_ThenThePlanCardOffersATaskOrASession", async () => {
    await withProjects("/p/ai/settings#setup");

    const plan = await screen.findByRole("region", { name: "Project plan" });
    expect(plan.textContent).toContain(
      "No plan yet: start a plan-project agent task, or ask a Claude session to plan this project.",
    );
    expect(within(plan).getByRole("button", { name: "Start plan-project task" })).toBeTruthy();
    expect(plan.textContent).not.toContain("submit_project_plan");
  });

  // AI-320: the same start as MCP start_plan_project and POST …/plan/agent-task.
  it("GivenAConnectedProject_WhenAndyStartsAPlanProjectTask_ThenItStartsAndLinksToTheTask", async () => {
    const h = renderApp("/p/ai/settings#setup", { githubConnected: true });
    await h.tracker.createProject({
      name: "Andy Intelligence",
      key: "AI",
      repos: ["albernhagen/andy-intelligence"],
    });
    await h.queryClient.invalidateQueries();
    const plan = await screen.findByRole("region", { name: "Project plan" });
    await h.user.click(
      await within(plan).findByRole("button", { name: "Start plan-project task" }),
    );

    const link = await within(plan).findByRole("link", { name: "Agent task · plan-project" });
    const [run] = await h.runs.listActive("ai");
    expect(run).toMatchObject({ step: "plan-project", ticketId: null });
    expect(link.getAttribute("href")).toBe(`/p/ai/runs/${run!.id}`);
  });

  it("GivenAPlanProjectTaskInFlight_WhenAndyStartsAnother_ThenTheApisReasonShows", async () => {
    const h = renderApp("/p/ai/settings#setup", { githubConnected: true });
    await h.tracker.createProject({
      name: "Andy Intelligence",
      key: "AI",
      repos: ["albernhagen/andy-intelligence"],
    });
    await h.runs.create({
      projectId: "ai",
      ticketId: null,
      step: "plan-project",
      route: DEFAULT_ROUTE,
      tier: "strong",
      deadline: null,
      prompt: "plan",
      maxTurns: 50,
    });
    await h.queryClient.invalidateQueries();
    const plan = await screen.findByRole("region", { name: "Project plan" });
    await h.user.click(
      await within(plan).findByRole("button", { name: "Start plan-project task" }),
    );

    expect(await within(plan).findByText(/already has a plan-project task in flight/)).toBeTruthy();
    expect(await h.runs.listActive("ai")).toHaveLength(1);
  });
});

describe("project settings: Models (AI-435, AI-507)", () => {
  // The routing editor renders Radix Switch, which needs ResizeObserver.
  stubResizeObserver();
  afterEach(() => vi.restoreAllMocks());

  it("GivenAProjectWithoutItsOwnRouting_WhenAProviderIsTurnedOnAndSaved_ThenItHasItsOwnRouting", async () => {
    const h = await withProjects("/p/ops/settings#models");
    const section = within(await screen.findByRole("region", { name: "Models" }));
    expect(section.getByText(/uses the global defaults/)).toBeTruthy();
    const form = within(section.getByRole("form", { name: "Routing for ops" }));
    // Off globally, yet a project may turn it on: global is only the default.
    await h.user.click(form.getByRole("switch", { name: "Claude API on" }));
    await h.user.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(async () =>
      expect((await h.routing.getProject("ops"))?.providers["claude-api"].enabled).toBe(true),
    );
    expect((await h.routing.getGlobal()).providers["claude-api"].enabled).toBe(false);
  });

  it("GivenAProjectOnTheGlobalDefaults_WhenAndyKeepsThem_ThenTheyAreItsOwnRoutingAndTheButtonGoes", async () => {
    const h = await withProjects("/p/ops/settings#models");
    const section = within(await screen.findByRole("region", { name: "Models" }));
    expect(await h.routing.getProject("ops")).toBeNull();

    await h.user.click(
      await section.findByRole("button", { name: "Keep these as this project's routing" }),
    );

    await waitFor(async () => expect(await h.routing.getProject("ops")).not.toBeNull());
    expect(await section.findByText(/This project has its own routing/)).toBeTruthy();
    expect(
      section.queryByRole("button", { name: "Keep these as this project's routing" }),
    ).toBeNull();
  });

  it("GivenAnOldRoutingLink_WhenItOpens_ThenModelsShowsAndTheHashIsReplaced", async () => {
    const h = await withProjects("/p/ops/settings#routing");
    expect(await screen.findByRole("region", { name: "Models" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Models" })).toBeTruthy();
    await waitFor(() => expect(h.router.state.location.hash).toBe("models"));
  });

  it("GivenAnInheritedObjectKeyAsTheHash_WhenItOpens_ThenTheDefaultSectionShowsAndTheHashStays", async () => {
    const h = await withProjects("/p/ops/settings#constructor");
    expect(await screen.findByRole("heading", { name: "Automation" })).toBeTruthy();
    expect(h.router.state.location.hash).toBe("constructor");
  });

  it("GivenProjectAI_WhenRoutingOpens_ThenTheClaudeApiIsOnAndLocked", async () => {
    await withProjects("/p/ai/settings#models");
    const section = within(await screen.findByRole("region", { name: "Models" }));
    expect(section.getByText(/stays on for this project/)).toBeTruthy();
    const api = section.getByRole("switch", { name: "Claude API on" });
    expect(isOn(api)).toBe(true);
    expect(api.hasAttribute("disabled")).toBe(true);
  });

  it("GivenUnsavedRouting_WhenAnotherSectionIsPickedAndKept_ThenTheDraftStays", async () => {
    const h = await withProjects("/p/ops/settings#models");
    const section = within(await screen.findByRole("region", { name: "Models" }));
    await h.user.click(section.getByRole("switch", { name: "Claude subscription on" }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    await h.user.click(within(nav).getByRole("link", { name: "Limits" }));
    expect(confirm).toHaveBeenCalledWith("Discard 1 unsaved routing change?");
    expect(screen.getByRole("region", { name: "Models" })).toBeTruthy();
  });
});
