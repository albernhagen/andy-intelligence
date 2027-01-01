import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { BASELINE_FILES, BRIEF_PATH } from "@andy/domain";
import { AGENT_TOKEN_SECRET_PATHS, DEFAULT_ROUTING, type InMemoryChatModel } from "@andy/contracts";
import { PAGE_LOAD, readyStory, renderApp } from "@/test/harness";
import { optionsOf, pick } from "@/test/pick";

/** AI-373: a new project's setup path, against the in-process API with the GitHub fake. */

const REPO = "albernhagen/andy-intelligence";

/**
 * AI-381: the GitHub and terminal steps done, as the App reads them (platform files, ruleset,
 * main-only environment) plus Andy's marks for the steps it can't read.
 */
async function onboard(h: ReturnType<typeof renderApp>, routingConfirmed = true) {
  for (const path of [...BASELINE_FILES, "pnpm-lock.yaml", ".nvmrc"])
    h.codeHost.files.set(path, "x");
  const key = REPO.toLowerCase();
  h.codeHost.settings.set(`${key}#rulesets`, {
    status: 200,
    data: [{ name: "protect-main", enforcement: "active" }],
  });
  h.codeHost.settings.set(`${key}#environments/agent`, {
    status: 200,
    data: { deployment_branch_policy: { custom_branch_policies: true } },
  });
  h.codeHost.settings.set(`${key}#environments/agent/deployment-branch-policies`, {
    status: 200,
    data: { branch_policies: [{ name: "main", type: "branch" }] },
  });
  // AI-565: both token secrets set (their names read back; never a value).
  for (const path of Object.values(AGENT_TOKEN_SECRET_PATHS)) {
    h.codeHost.settings.set(`${key}#${path}`, { status: 200, data: {} });
  }
  const mark = { by: "andy@example.com", at: "2026-11-25T12:00:00.000Z" };
  await h.tracker.updateProject("trl", {
    setupMarks: { reusable_workflows: mark, reviewer_token: mark, agent_environment: mark },
  });
  if (routingConfirmed) await projectRouting(h, false);
}

/** AI-439: the project's own routing, as the Model routing step saves it; the Claude API on or off. */
async function projectRouting(h: ReturnType<typeof renderApp>, claudeApi: boolean) {
  const stored = await h.routing.getProject("trl");
  await h.routing.put(
    {
      ...DEFAULT_ROUTING,
      scope: "project",
      projectId: "trl",
      providers: {
        ...DEFAULT_ROUTING.providers,
        "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: claudeApi },
      },
    },
    stored?.updatedAt ?? null,
  );
}

async function project(
  path: string,
  opts: {
    brief?: boolean;
    chatModel?: InMemoryChatModel;
    /** False: the project still runs on the global defaults (AI-439). */
    routingConfirmed?: boolean;
  } = {},
) {
  const h = renderApp(path, { githubConnected: true, chatModel: opts.chatModel });
  await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await onboard(h, opts.routingConfirmed);
  if (opts.brief) h.codeHost.files.set(BRIEF_PATH, "# Project brief");
  await h.queryClient.invalidateQueries();
  return h;
}

describe("setup path", () => {
  it("GivenAddProject_WhenItOpens_ThenTheFormLeadsWithNoTerminalCommand", async () => {
    renderApp("/projects/new", { githubConnected: true });
    expect(await screen.findByRole("heading", { name: "New project" })).toBeTruthy();
    expect(screen.queryByText(/gh repo create|onboard/)).toBeNull();
    expect(screen.queryByText("<owner>/<name>", { exact: false })).toBeNull();
    // A repo that doesn't exist yet: GitHub's new-repo page and the App's install page.
    expect(
      (await screen.findByRole("link", { name: "Create it on GitHub" })).getAttribute("href"),
    ).toBe("https://github.com/new?owner=albernhagen&visibility=public");
    expect(
      screen.getByRole("link", { name: "install the GitHub App on it" }).getAttribute("href"),
    ).toBe("https://github.com/apps/andy-intelligence/installations/new");
  });

  it("GivenAddProject_WhenAndyPicksARepo_ThenNameAndKeyFillAndStayEditable", async () => {
    const h = renderApp("/projects/new", { githubConnected: true });
    const picker = await screen.findByRole("combobox", { name: "GitHub repo" });
    await waitFor(() => expect(picker.hasAttribute("disabled")).toBe(false));
    await pick(h.user, picker, new RegExp(REPO));
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Andy Intelligence");
    expect(screen.getByLabelText<HTMLInputElement>(/^Key/).value).toBe("AI");
    expect(await screen.findByText("App installed")).toBeTruthy();
    expect(screen.getByText("✓ Public")).toBeTruthy();
    await h.user.clear(screen.getByLabelText(/^Key/));
    await h.user.type(screen.getByLabelText(/^Key/), "trl");
    expect(screen.getByLabelText<HTMLInputElement>(/^Key/).value).toBe("TRL");
  });

  it("GivenANewRepoOnGitHub_WhenAndyPressesRefresh_ThenThePickerListsIt", async () => {
    const h = renderApp("/projects/new", { githubConnected: true });
    const picker = await screen.findByRole("combobox", { name: "GitHub repo" });
    await waitFor(() => expect(picker.hasAttribute("disabled")).toBe(false));
    h.codeHost.install({
      fullName: "albernhagen/trail-log",
      defaultBranch: "main",
      private: false,
      url: "https://github.com/albernhagen/trail-log",
    });
    await h.user.click(screen.getByRole("button", { name: "Refresh repos" }));
    // The refetch finishes when the new repo is among the options.
    await waitFor(async () =>
      expect(await optionsOf(h.user, picker)).toContain("albernhagen/trail-log"),
    );
    await pick(h.user, picker, /albernhagen\/trail-log/);
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Trail Log");
    expect(screen.getByLabelText<HTMLInputElement>(/^Key/).value).toBe("TL");
  });

  it("GivenARepoTheAppCantSee_WhenAndyTypesIt_ThenTheFormSaysSoWithTheInstallLink", async () => {
    const h = renderApp("/projects/new", { githubConnected: true });
    const picker = await screen.findByRole("combobox", { name: "GitHub repo" });
    await waitFor(() => expect(picker.hasAttribute("disabled")).toBe(false));
    await pick(h.user, picker, /A repo not listed/);
    await h.user.type(screen.getByLabelText("Repo (owner/name)"), "albernhagen/new-thing");
    expect(await screen.findByText("The GitHub App can't see albernhagen/new-thing")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Install the GitHub App on it" }).getAttribute("href"),
    ).toBe("https://github.com/apps/andy-intelligence/installations/new");
    expect(screen.getByRole("link", { name: "Create it on GitHub" }).getAttribute("href")).toBe(
      "https://github.com/new?owner=albernhagen&name=new-thing&visibility=public",
    );
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("New Thing");
  });

  it("GivenTheRepoListFailsToLoad_WhenAddProjectOpens_ThenAndyCanStillTypeTheRepo", async () => {
    renderApp("/projects/new", {
      githubConnected: true,
      beforeFetch: async (request) => {
        if (new URL(request.url).pathname === "/api/github/repos")
          throw new Error("GitHub is down");
      },
    });
    expect(await screen.findByLabelText("Repo (owner/name)")).toBeTruthy();
  });

  it("GivenGitHubNotConnected_WhenAddProjectOpens_ThenItLinksToConnectAndAllowsNoRepo", async () => {
    renderApp("/projects/new");
    expect(await screen.findByRole("link", { name: "Connect GitHub" })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "GitHub repo" })).toBeNull();
    expect(screen.getByLabelText("Repo (owner/name)")).toBeTruthy();
  });

  it("GivenAddProject_WhenAndyCreatesAProject_ThenTheBriefStepOpensNotAnEmptyBoard", async () => {
    const h = renderApp("/projects/new", { githubConnected: true });
    const picker = await screen.findByRole("combobox", { name: "GitHub repo" });
    await waitFor(() => expect(picker.hasAttribute("disabled")).toBe(false));
    await pick(h.user, picker, new RegExp(REPO));
    await h.user.clear(screen.getByLabelText("Name"));
    await h.user.type(screen.getByLabelText("Name"), "Trail log");
    await h.user.clear(screen.getByLabelText(/^Key/));
    await h.user.type(screen.getByLabelText(/^Key/), "TRL");
    await h.user.click(screen.getByRole("button", { name: "Create project" }));
    // AI-381: the repo and App steps came before Add project; the platform files PR is next.
    expect(
      await screen.findByRole("heading", { name: "Merge the platform files PR" }),
    ).toBeTruthy();
    expect(h.router.state.location.pathname).toBe("/p/trl/setup");
    // AI-566: numbered among Andy's steps; the App's are progress lines below the card.
    expect(screen.getAllByText(/Step 1 of \d+/).length).toBeGreaterThan(0);
    const progress = within(screen.getByRole("region", { name: "What the system does" }));
    expect(progress.getByRole("listitem", { name: /^Repo and GitHub App: Done/ })).toBeTruthy();
    expect(progress.queryByRole("button")).toBeNull();
  });

  it("GivenAProjectWithoutItsOwnRouting_WhenSetupOpens_ThenTheDefaultsAreSavedAndTheBriefStepIsNext", async () => {
    // AI-541: the setup read saves the global defaults as the project's own; no click.
    await project("/p/trl/setup", { routingConfirmed: false });

    expect(
      await screen.findByRole("heading", { name: "Write the brief on the Product page" }),
    ).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Model routing" })).toBeNull();
  });

  it("GivenATerraformEnvironmentThatDiffers_WhenOpened_ThenItsCardSaysWhyAndLinksToGitHub", async () => {
    // AI-1483: the App never changes an environment that exists, so the fix is Andy's.
    const h = renderApp("/p/trl/setup", { githubConnected: true });
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h);
    h.codeHost.files.set(
      ".github/workflows/plan.yml",
      "jobs:\n  wait:\n    environment: plan-approval\n",
    );
    const answers: [string, object][] = [
      ["", { owner: { id: 7, type: "User" } }],
      ["actions/secrets?per_page=100", {}],
      ["environments/plan-approval", { protection_rules: [] }],
      ["environments/plan-approval/secrets?per_page=100", {}],
    ];
    for (const [path, data] of answers)
      h.codeHost.settings.set(`${REPO.toLowerCase()}#${path}`, { status: 200, data });
    await h.queryClient.invalidateQueries();

    const card = within(await screen.findByRole("region", { name: "Terraform approvals" }));

    expect(
      card.getByText("plan-approval: the repository's owner isn't its only required reviewer"),
    ).toBeTruthy();
    expect(card.getByRole("link", { name: /Open environments/ }).getAttribute("href")).toBe(
      `https://github.com/${REPO}/settings/environments`,
    );
    expect(card.queryByRole("button", { name: /Copy/ })).toBeNull();
  });

  it("GivenTheAutomaticSaveFailed_WhenAndySavesTheRouting_ThenItIsSavedAndTheBriefStepIsNext", async () => {
    const h = renderApp("/p/trl/setup", { githubConnected: true });
    const put = h.routing.put.bind(h.routing);
    const failing = vi
      .spyOn(h.routing, "put")
      .mockImplementation(async (config, ifUpdatedAt) =>
        config.scope === "project"
          ? Promise.reject(new Error("deadline exceeded"))
          : put(config, ifUpdatedAt),
      );
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h, false);
    await h.queryClient.invalidateQueries();

    const card = within(await screen.findByRole("region", { name: "Model routing" }));
    expect(card.getByText("Step 5 of 8", { exact: false })).toBeTruthy();
    // AI-777: the groups, each with its tier and first route, then the steps it covers.
    const chat = within(await card.findByRole("group", { name: "Chat" }));
    expect(chat.getByText("Refine chat")).toBeTruthy();
    expect(chat.getByText(/chat is off until it is on/)).toBeTruthy();
    const building = within(card.getByRole("group", { name: /^Building/ }));
    expect(building.getByText("Build")).toBeTruthy();
    expect(building.getByText("By ticket size")).toBeTruthy();
    // AI-1046: the weekly reviews on Frontier (Fable).
    const weekly = within(card.getByRole("group", { name: /^Weekly reviews/ }));
    expect(weekly.getByText("Frontier: Fable, Claude subscription")).toBeTruthy();
    expect(card.getByRole("link", { name: "Change the routing" }).getAttribute("href")).toBe(
      "/p/trl/settings#models",
    );
    expect(await h.routing.getProject("trl")).toBeNull();
    failing.mockRestore();

    await h.user.click(card.getByRole("button", { name: /Save this routing/ }));

    await waitFor(async () => expect(await h.routing.getProject("trl")).not.toBeNull());
    // The step ticks itself off and the brief step, the first to use the routing, opens.
    expect(
      await screen.findByRole("heading", { name: "Write the brief on the Product page" }),
    ).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Model routing" })).toBeNull();
  });

  it("GivenAProjectWithStoryTickets_WhenItsBoardOpens_ThenNoWhatsNextCardShows", async () => {
    // AI-775: Inbox and the workflow strip already say what is next.
    const h = await project("/p/trl");
    await h.service.create("trl", readyStory, "user:andy");
    await h.queryClient.invalidateQueries();
    expect(await screen.findByText("Board", { selector: "h2", exact: false })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "What's next" })).toBeNull();
  });

  it("GivenTheBriefNotMerged_WhenSetupOpens_ThenTheStepLinksToTheProductPage", async () => {
    // AI-960: the Product page writes the brief; setup sends Andy there.
    await project("/p/trl/setup");
    const link = await screen.findByRole("link", { name: "Open the Product page" });
    expect(link.getAttribute("href")).toBe("/p/trl/product");
    expect(screen.queryByRole("button", { name: /Propose the brief/ })).toBeNull();
  });

  it("GivenTheBriefNotMerged_WhenSetupOpens_ThenThePlanStepCannotBeOpenedYet", async () => {
    await project("/p/trl/setup");
    expect(
      await screen.findByRole("heading", { name: "Write the brief on the Product page" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Plan the first change/ }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("GivenTheBriefMerged_WhenSetupOpens_ThenThePlanStepSendsAndyToPlanThisChange", async () => {
    // AI-961: the first plan is a plan change, started from the Product page.
    await project("/p/trl/setup", { brief: true });
    expect(await screen.findByRole("heading", { name: "Plan the first change" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the Product page" }).getAttribute("href")).toBe(
      "/p/trl/product",
    );
    expect(screen.getByRole("link", { name: "Open the plan change" }).getAttribute("href")).toBe(
      "/p/trl/plan",
    );
  });

  it("GivenAPlanChangeApprovingInTheBackground_WhenSetupOpens_ThenThePlanStepShowsItsProgress", async () => {
    // AI-896: a queued approval creates its records in the background; the step shows how far.
    const h = await project("/p/trl/setup", { brief: true });
    const at = new Date().toISOString();
    await h.tracker.updateProject("trl", {
      planChange: {
        status: "approving",
        proposal: {
          overview: { what: "Runs by week.", why: "Andy plans weekly.", how: "A chart." },
          summary: "Adds a milestone.",
          milestones: [
            {
              action: "add",
              milestoneId: null,
              name: "M1: Weekly runs",
              outcome: "Andy sees runs by week.",
              epics: [{ title: "Weekly chart", outcome: "A chart." }],
            },
          ],
          ticketsFor: null,
          tickets: [],
          questions: [],
        },
        sections: [],
        answers: {},
        reason: null,
        proposedBy: "system",
        proposedAt: at,
        decidedBy: "user:andy",
        decidedAt: at,
        created: null,
        approvalLeaseUntil: null,
        approvalQueuedAt: at,
        updatedAt: at,
      },
    });
    await h.queryClient.invalidateQueries();

    expect(
      await screen.findByRole("heading", { name: "Approving the plan change" }, PAGE_LOAD),
    ).toBeTruthy();
    expect(
      screen.getByText(/0 of 1 milestones, 0 of 1 epics, 0 of 0 tickets created/),
    ).toBeTruthy();
  });

  it("GivenAnApprovedMilestone_WhenSetupOpens_ThenThePlanStepIsDone", async () => {
    // AI-747, AI-961: an approved milestone (a plan change's, or one from before this path).
    const h = await project("/p/trl/setup", { brief: true });
    for (const [id, order, status] of [
      ["m1", 1, "approved"],
      ["m2", 2, "parked"],
    ] as const)
      await h.milestones.create({
        id,
        projectId: "trl",
        name: `M${order}: Part ${order}`,
        outcome: "It works",
        order,
        status,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    await h.queryClient.invalidateQueries();

    const nav = within(await screen.findByRole("navigation", { name: "Set up Trail log" }));
    await waitFor(() =>
      expect(nav.getByRole("button", { name: /Done:\s*Plan the first change/ })).toBeTruthy(),
    );
    await h.user.click(nav.getByRole("button", { name: /Plan the first change/ }));
    expect(await screen.findByRole("heading", { name: "Milestones are approved" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Plan" }).getAttribute("href")).toBe(
      "/p/trl/milestones",
    );
    expect(screen.getByText("1 of 2 milestones on the roadmap are approved.")).toBeTruthy();
  });

  it("GivenAProjectThatDeploysWithDeployKindNone_WhenItsNoticeShows_ThenItLinksToTheSetting", async () => {
    // AI-1517: the fix is the Own workflow setting, so its page is the card's main button.
    const h = renderApp("/p/trl/setup", { githubConnected: true });
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h);
    h.codeHost.files.set(
      ".github/workflows/deploy-prod.yml",
      "on: push\njobs:\n  ship:\n    steps:\n      - run: ./ship.sh\n",
    );
    await h.queryClient.invalidateQueries();
    const card = await screen.findByRole("region", { name: "Deploy environments" });
    expect(within(card).getByText(/Set the deploy kind to Own workflow/)).toBeTruthy();
    const setting = within(card).getByRole("link", { name: "Open the setting" });
    expect(setting.getAttribute("href")).toBe("/p/trl/settings#defaults");
  });

  it("GivenAHandStepTheAppCantRead_WhenAndyMarksItDone_ThenItShowsMarkedByHandAndTheNextStepOpens", async () => {
    const h = await project("/p/trl/setup");
    await h.tracker.updateProject("trl", { setupMarks: {} });
    // The App may not read secrets yet (AI-565): the token step waits for a mark too.
    for (const path of Object.values(AGENT_TOKEN_SECRET_PATHS)) {
      h.codeHost.settings.set(`${REPO.toLowerCase()}#${path}`, { status: 403, data: null });
    }
    await h.queryClient.invalidateQueries();
    expect(await screen.findByRole("heading", { name: "Allow reusable workflows" })).toBeTruthy();
    const link = screen.getByRole("link", { name: /Open Actions settings/ });
    expect(link.getAttribute("href")).toBe(`https://github.com/${REPO}/settings/actions`);

    await h.user.click(screen.getByRole("button", { name: /^Mark done/ }));

    expect(await screen.findByRole("heading", { name: "Reviewer token" })).toBeTruthy();
    expect(
      screen.getByText(`npx -y github:albernhagen/andy-intelligence#v1.18.0 token ${REPO}`),
    ).toBeTruthy();
    const stored = (await h.tracker.getProject("trl"))?.setupMarks.reusable_workflows;
    expect(stored?.by).toBe("andy@example.com");
    await h.user.click(screen.getByRole("button", { name: /Allow reusable workflows/ }));
    expect(await screen.findByText("Marked by hand")).toBeTruthy();
  });

  it("GivenARulesetTheAppMayNotRead_WhenSetupOpens_ThenTheStepSaysCantTellAndOffersMarkDone", async () => {
    const h = renderApp("/p/trl/setup", { githubConnected: true });
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h);
    h.codeHost.settings.set(`${REPO.toLowerCase()}#rulesets`, { status: 403, data: null });
    await h.queryClient.invalidateQueries();
    const card = await screen.findByRole("region", { name: "Apply the repo settings" });
    expect(within(card).getAllByText("Can't tell").length).toBeGreaterThan(0);
    // AI-564: no command; the step links where the App's Administration permission is granted.
    expect(
      within(card)
        .getByRole("link", { name: /Grant the App Administration/ })
        .getAttribute("href"),
    ).toContain("github-app.md#8-");

    await h.user.click(within(card).getByRole("button", { name: /^Mark done/ }));

    expect(
      await screen.findByRole("heading", { name: "Write the brief on the Product page" }),
    ).toBeTruthy();
    expect((await h.tracker.getProject("trl"))?.setupMarks.repo_settings).toBeTruthy();
  });
});
