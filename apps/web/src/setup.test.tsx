import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Toaster, resetToasts } from "@/components/ui/toast";
import { SHOWN_CHECK_MS } from "@/lib/query-client";
import { BASELINE_FILES, BRIEF_PATH, DISCOVERY_PATH, renderBrief } from "@andy/domain";
import {
  AGENT_TOKEN_SECRET_PATHS,
  DEFAULT_ROUTING,
  InMemoryChatModel,
  type BriefAnswers,
  type BriefDraftOutput,
  type ProjectPlan,
} from "@andy/contracts";
import { readyStory, renderApp } from "@/test/harness";
import { optionsOf, pick } from "@/test/pick";

/** AI-373: a new project's setup path, against the in-process API with the GitHub fake. */

const REPO = "albernhagen/andy-intelligence";

const plan: ProjectPlan = {
  status: "proposed",
  proposal: {
    summary: "Smallest slice first.",
    milestones: [
      {
        title: "Sign-in and one run",
        goal: "You sign in and see one run.",
        doneWhen: ["One run shows"],
        slices: ["Sign-in", "Import"],
        case: { serves: "Andy", expectedReturn: "No copying.", cheapestTest: "Import once." },
      },
      { title: "Weekly summary", goal: "Monday totals.", doneWhen: ["Totals"], slices: ["Totals"] },
      { title: "Share", goal: "Friends see runs.", doneWhen: ["Invite"], slices: ["Invites"] },
    ],
    questions: [],
  },
  proposedBy: "user:andy",
  proposedAt: "2026-11-12T10:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  reason: null,
  epicIds: [],
  answers: [],
  settled: [],
};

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
    plan?: ProjectPlan;
    chatModel?: InMemoryChatModel;
    /** False: the project still runs on the global defaults (AI-439). */
    routingConfirmed?: boolean;
  } = {},
) {
  const h = renderApp(path, { githubConnected: true, chatModel: opts.chatModel });
  await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await onboard(h, opts.routingConfirmed);
  if (opts.brief) h.codeHost.files.set(BRIEF_PATH, "# Project brief");
  if (opts.plan) await h.tracker.updateProject("trl", { projectPlan: opts.plan });
  await h.queryClient.invalidateQueries();
  return h;
}

/** Types into the labelled field on the current brief page. */
async function fill(h: Awaited<ReturnType<typeof project>>, label: string, text: string) {
  const field = await screen.findByLabelText(label);
  await h.user.clear(field);
  await h.user.type(field, text);
}

/** Leaves the brief's notes page (AI-412) for the form. */
async function skipNotes(h: Awaited<ReturnType<typeof project>>) {
  await h.user.click(await screen.findByRole("button", { name: "Skip, fill in by hand" }));
}

/** An optional draft question (AI-502) whose recommendation is GCP. */
const question = (line: string) => ({
  question: line,
  required: false,
  context: "The notes don't say.",
  options: [
    { label: "GCP", consequence: "Cloud Run." },
    { label: "AWS", consequence: "Lambda." },
  ],
  recommendation: { answer: "GCP", reason: "Your other projects run there." },
});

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

  it("GivenTheBriefForm_WhenAndySubmitsIt_ThenTheProposedBriefIsWhatSubmitBriefStores", async () => {
    const h = await project("/p/trl/setup");
    await skipNotes(h);
    await fill(h, "The idea", "A log of trail runs.");
    await fill(h, "The problem it solves", "Runs hide in a watch app.");
    await fill(h, "Who uses it", "Andy.");
    await fill(h, "Business", "None.");
    await h.user.click(screen.getByRole("button", { name: /^Next/ }));
    await fill(h, "Vision", "Monday totals without typing.");
    await fill(h, "Goals, most important first", "Weekly totals{Enter}Zero typing");
    await h.user.click(screen.getByRole("button", { name: /^Next/ }));
    await fill(h, "Stack", "TypeScript.");
    await fill(h, "Cloud", "GCP.");
    await fill(h, "Environments", "Dev and prod.");
    await fill(h, "Quality bar", "Tests pass.");
    await h.user.click(screen.getByRole("button", { name: /^Next/ }));
    await fill(h, "Constraints", "Free tier only.");
    await h.user.click(screen.getByRole("button", { name: /^Propose the brief/ }));

    expect(await screen.findByText("Merge the brief to go on")).toBeTruthy();
    const expected: BriefAnswers = {
      projectName: "Trail log",
      idea: "A log of trail runs.",
      problem: "Runs hide in a watch app.",
      users: "Andy.",
      business: "None.",
      vision: "Monday totals without typing.",
      goals: ["Weekly totals", "Zero typing"],
      nonGoals: [],
      stack: "TypeScript.",
      cloud: "GCP.",
      environments: "Dev and prod.",
      constraints: "Free tier only.",
      qualityBar: "Tests pass.",
      openQuestions: [],
    };
    const rendered = renderBrief(expected);
    const proposal = h.codeHost.proposals.find((p) => p.proposal.path === BRIEF_PATH);
    expect(proposal?.proposal.content).toBe(rendered.ok ? rendered.markdown : "");
  });

  it("GivenAnAgentDraft_WhenAndyAnswersAQuestionAndUsesIt_ThenTheAnswerIsStoredAndTheFormHoldsTheDraft", async () => {
    const h = await project("/p/trl/setup");
    await h.tracker.updateProject("trl", {
      briefDraft: {
        runId: "run-1",
        draftedAt: "2026-11-30T12:00:00.000Z",
        output: {
          answers: {
            idea: "A log of trail runs.",
            problem: "",
            users: "",
            business: "",
            vision: "",
            goals: ["Weekly totals", "Zero typing"],
            nonGoals: [],
            stack: "",
            cloud: "",
            environments: "",
            constraints: "",
            qualityBar: "",
            design: "",
            openQuestions: [],
          },
          research: "## Ideas",
          sources: [],
          questions: [question("Which cloud?"), question("Which quality bar?")],
        },
        answers: [],
        settled: [],
      },
    });
    await h.queryClient.invalidateQueries();
    expect(await screen.findByText("Which cloud?")).toBeTruthy();
    const redraft = screen.getByRole("button", { name: "Redraft" });
    expect(redraft.hasAttribute("disabled")).toBe(true);
    await fill(h, "Your notes", "A trail log.");
    expect(redraft.hasAttribute("disabled")).toBe(false);
    // AI-502: one click on an option answers; one optional question left, so no redraft yet.
    const cloud = within(screen.getByRole("listitem", { name: "Question: Which cloud?" }));
    await h.user.click(cloud.getByRole("button", { name: /^GCP/ }));
    expect(await cloud.findByLabelText("Your answer")).toBeTruthy();
    const stored = (await h.tracker.getProject("trl"))?.briefDraft;
    expect(stored?.answers.map((a) => [a.question, a.answer])).toEqual([[0, "GCP"]]);
    await h.user.click(screen.getByRole("button", { name: /^Use this draft/ }));
    expect(await screen.findByDisplayValue("A log of trail runs.")).toBeTruthy();
  });

  it("GivenNotesWithALink_WhenTyped_ThenTheStepNamesTheOnlySiteTheAgentMayOpen", async () => {
    const h = await project("/p/trl/setup");
    await fill(h, "Your notes", "See https://docs.example.com/api");
    const link = await screen.findByRole("link", { name: "docs.example.com" });
    expect(link.getAttribute("href")).toBe("https://docs.example.com");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
  });

  it("GivenAProjectWithoutItsOwnRouting_WhenSetupOpens_ThenTheDefaultsAreSavedAndTheBriefStepIsNext", async () => {
    // AI-541: the setup read saves the global defaults as the project's own; no click.
    await project("/p/trl/setup", { routingConfirmed: false });

    expect(await screen.findByRole("button", { name: "Skip, fill in by hand" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Model routing" })).toBeNull();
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
    expect(card.getByText("Step 5 of 9", { exact: false })).toBeTruthy();
    // AI-777: the four groups, each with its tier and first route, then the steps it covers.
    const chat = within(await card.findByRole("group", { name: "Chat" }));
    expect(chat.getByText("Refine chat")).toBeTruthy();
    expect(chat.getByText(/chat is off until it is on/)).toBeTruthy();
    const building = within(card.getByRole("group", { name: /^Building/ }));
    expect(building.getByText("Build")).toBeTruthy();
    expect(building.getByText("By ticket size")).toBeTruthy();
    expect(card.getByRole("link", { name: "Change the routing" }).getAttribute("href")).toBe(
      "/p/trl/settings#models",
    );
    expect(await h.routing.getProject("trl")).toBeNull();
    failing.mockRestore();

    await h.user.click(card.getByRole("button", { name: /Save this routing/ }));

    await waitFor(async () => expect(await h.routing.getProject("trl")).not.toBeNull());
    // The step ticks itself off and the brief step, the first to use the routing, opens.
    expect(await screen.findByRole("button", { name: "Skip, fill in by hand" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Model routing" })).toBeNull();
  });

  it("GivenAPageWithAnUnansweredQuestion_WhenShown_ThenNextIsDisabled", async () => {
    await skipNotes(await project("/p/trl/setup"));
    expect(await screen.findByText("What are you building, and for whom?")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Next/ }).hasAttribute("disabled")).toBe(true);
  });

  it("GivenADiscoveryDoc_WhenTheBriefStepOpens_ThenItsAnswersPreFillTheForm", async () => {
    const h = renderApp("/p/trl/setup", { githubConnected: true });
    h.codeHost.files.set(
      DISCOVERY_PATH,
      "## Brief answers\n\n| Id | Answer |\n|---|---|\n| `idea` | Trail runs from the watch. |\n",
    );
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h);
    await h.queryClient.invalidateQueries();
    await skipNotes(h);
    expect(await screen.findByDisplayValue("Trail runs from the watch.")).toBeTruthy();
  });

  it("GivenANewProjectWithNoTickets_WhenItsBoardOpens_ThenTheNextStepShowsWithOneButtonThatOpensIt", async () => {
    const h = await project("/p/trl");
    const bar = await screen.findByRole("region", { name: "What's next" });
    expect(within(bar).getByText(/Setup step 5 of 8: Write the brief/)).toBeTruthy();
    expect(within(bar).getByText(/5 steps left/)).toBeTruthy();
    const buttons = within(bar).getAllByRole("link");
    expect(buttons.map((b) => b.textContent)).toEqual(["Open setup"]);
    await h.user.click(buttons[0]!);
    expect(await screen.findByText("Start from your notes")).toBeTruthy();
  });

  it("GivenAProjectWithStoryTickets_WhenItsBoardOpens_ThenWhatsNextSaysNothingOutsideTheInbox", async () => {
    const h = await project("/p/trl");
    await h.service.create("trl", readyStory, "user:andy");
    await h.queryClient.invalidateQueries();
    expect(await screen.findByText("Board", { selector: "h2", exact: false })).toBeTruthy();
    await screen.findAllByText("Board");
    const card = await screen.findByRole("region", { name: "What's next" });
    await within(card).findByText(/nothing outside the inbox/);
    expect(within(card).queryByRole("link")).toBeNull();
  });

  it("GivenTheBriefNotMerged_WhenSetupOpens_ThenThePlanStepCannotBeOpenedYet", async () => {
    await project("/p/trl/setup");
    expect(await screen.findByText("Start from your notes")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Plan milestones/ }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("GivenTheBriefMerged_WhenSetupOpens_ThenThePlanStepIsCurrentWithItsOneButton", async () => {
    await project("/p/trl/setup", { brief: true });
    expect(await screen.findByRole("heading", { name: "Plan milestones" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Start the plan agent/ })).toBeTruthy();
  });

  it("GivenMilestonesOnTheRoadmapAndNoPlan_WhenSetupOpens_ThenPlanAndApproveAreDone", async () => {
    // AI-747: a project planned before this path has milestones and no stored plan.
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
      expect(nav.getByRole("button", { name: /Done:\s*Plan milestones/ })).toBeTruthy(),
    );
    expect(nav.getByRole("button", { name: /Done:\s*Approve the plan/ })).toBeTruthy();
    await h.user.click(nav.getByRole("button", { name: /Plan milestones/ }));
    expect(
      await screen.findByRole("heading", { name: "Milestones are on the roadmap" }),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the roadmap" }).getAttribute("href")).toBe(
      "/p/trl/roadmap",
    );
    await h.user.click(nav.getByRole("button", { name: /Approve the plan/ }));
    expect(await screen.findByText("1 of 2 milestones on the roadmap are approved.")).toBeTruthy();
  });

  it("GivenAProposedPlan_WhenAndyParksOneAndApproves_ThenTwoAreApprovedAndOneParked", async () => {
    const h = await project("/p/trl/setup", { brief: true, plan });
    await screen.findByRole("heading", { name: "Approve the plan" });
    expect(screen.getByText(/Serves: Andy\. Expected return: No copying\./)).toBeTruthy();
    await h.user.click(
      within(await screen.findByRole("group", { name: "M3: Share" })).getByRole("button", {
        name: "Park",
      }),
    );
    await h.user.click(screen.getByRole("button", { name: /^Approve 2, park 1/ }));
    await waitFor(async () =>
      expect((await h.milestones.list("trl")).map((m) => [m.name, m.status])).toEqual([
        ["M1: Sign-in and one run", "approved"],
        ["M2: Weekly summary", "approved"],
        ["M3: Share", "parked"],
      ]),
    );
  });

  it("GivenAParkThatFails_WhenAndyApproves_ThenAToastNamesTheMilestoneAfterTheStepMovesOn", async () => {
    resetToasts();
    render(<Toaster />);
    const h = renderApp("/p/trl/setup", {
      githubConnected: true,
      beforeFetch: async (request) => {
        if (request.method === "PATCH" && request.url.includes("/milestones/"))
          throw new Error("network down");
      },
    });
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h);
    h.codeHost.files.set(BRIEF_PATH, "# Project brief");
    await h.tracker.updateProject("trl", { projectPlan: plan });
    await h.queryClient.invalidateQueries();
    await screen.findByRole("heading", { name: "Approve the plan" });
    await h.user.click(
      within(await screen.findByRole("group", { name: "M3: Share" })).getByRole("button", {
        name: "Park",
      }),
    );
    await h.user.click(screen.getByRole("button", { name: /^Approve 2, park 1/ }));
    // Within the toast list: Radix also puts a hidden copy of a new toast at the body's end for
    // about a second, for screen readers, so a page-wide query found two once it rendered.
    const toasts = within(screen.getByRole("region", { name: /Notifications/ }));
    expect(await toasts.findByText("A milestone wasn't parked")).toBeTruthy();
    // AI-566: auto-refine starts the first refine; Turn builds on waits for it.
    expect(
      await screen.findByRole("heading", { name: "Waiting on: Prove one refine" }),
    ).toBeTruthy();
    // Past the net's check (query-client.ts): the hook's toast is the only one that says it.
    await new Promise((r) => setTimeout(r, SHOWN_CHECK_MS + 50));
    expect(toasts.getAllByText(/couldn't park M3: Share/)).toHaveLength(1);
  });

  it("GivenMilestonesThatFailToLoadAfterApproval_WhenAndyParksOne_ThenOneToastSaysIt", async () => {
    resetToasts();
    render(<Toaster />);
    let decided = false;
    const h = renderApp("/p/trl/setup", {
      githubConnected: true,
      beforeFetch: async (request) => {
        if (request.method === "POST" && request.url.includes("/plan/decision")) decided = true;
        else if (decided && request.method === "GET" && request.url.endsWith("/milestones"))
          throw new Error("network down");
      },
    });
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h);
    h.codeHost.files.set(BRIEF_PATH, "# Project brief");
    await h.tracker.updateProject("trl", { projectPlan: plan });
    await h.queryClient.invalidateQueries();
    await screen.findByRole("heading", { name: "Approve the plan" });
    await h.user.click(
      within(await screen.findByRole("group", { name: "M3: Share" })).getByRole("button", {
        name: "Park",
      }),
    );
    await h.user.click(screen.getByRole("button", { name: /^Approve 2, park 1/ }));
    const toasts = within(screen.getByRole("region", { name: /Notifications/ }));
    expect(await toasts.findByText("A milestone wasn't parked")).toBeTruthy();
    await new Promise((r) => setTimeout(r, SHOWN_CHECK_MS + 50));
    expect(toasts.getAllByText(/couldn't load milestones to park/)).toHaveLength(1);
  });

  it("GivenAnApprovalThatFails_WhenAndyApproves_ThenTheStepSaysItOnceAndNoParkToast", async () => {
    resetToasts();
    render(<Toaster />);
    const h = renderApp("/p/trl/setup", {
      githubConnected: true,
      beforeFetch: async (request) => {
        if (request.method === "POST" && request.url.includes("/plan/decision"))
          throw new Error("network down");
      },
    });
    await h.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    await onboard(h);
    h.codeHost.files.set(BRIEF_PATH, "# Project brief");
    await h.tracker.updateProject("trl", { projectPlan: plan });
    await h.queryClient.invalidateQueries();
    await screen.findByRole("heading", { name: "Approve the plan" });
    await h.user.click(screen.getByRole("button", { name: /^Approve 3/ }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "network down");
    await new Promise((r) => setTimeout(r, SHOWN_CHECK_MS + 50));
    expect(screen.getByRole("heading", { name: "Approve the plan" })).toBeTruthy();
    const toasts = within(screen.getByRole("region", { name: /Notifications/ }));
    expect(toasts.queryByText(/network down/)).toBeNull();
  });

  it("GivenASubmittedBrief_WhenAndyReloadsAndEditsIt_ThenEveryAnswerIsStillThere", async () => {
    const draft = { idea: "Trail runs.", vision: "Monday totals." };
    localStorage.setItem("brief-draft:trl", JSON.stringify(draft));
    localStorage.setItem(
      "brief-pr:trl",
      JSON.stringify({ number: 7, url: "https://github.com/albernhagen/andy-intelligence/pull/7" }),
    );
    const h = await project("/p/trl/setup");
    await h.user.click(await screen.findByRole("button", { name: "Edit the brief" }));
    expect(await screen.findByDisplayValue("Trail runs.")).toBeTruthy();
  });

  it("GivenTheBriefMerged_WhenSetupOpens_ThenTheDraftInThisBrowserIsCleared", async () => {
    localStorage.setItem("brief-draft:trl", JSON.stringify({ idea: "Old." }));
    await project("/p/trl/setup", { brief: true });
    await screen.findByRole("heading", { name: "Plan milestones" });
    await waitFor(() => expect(localStorage.getItem("brief-draft:trl")).toBeNull());
  });

  it("GivenAProposedPlan_WhenAndyPressesCmdEnter_ThenTheMainButtonsActionRuns", async () => {
    const h = await project("/p/trl/setup", { brief: true, plan });
    const heading = await screen.findByRole("heading", { name: "Approve the plan" });
    fireEvent.keyDown(heading, { key: "Enter", metaKey: true });
    await waitFor(async () => expect(await h.milestones.list("trl")).toHaveLength(3));
  });

  it("GivenAProposedPlan_WhenSentBackWithANote_ThenThePlanIsRejectedWithThatNote", async () => {
    const h = await project("/p/trl/setup", { brief: true, plan });
    await screen.findByRole("heading", { name: "Approve the plan" });
    await h.user.click(screen.getByRole("button", { name: "Send back with a note" }));
    await h.user.type(screen.getByLabelText("What should the next plan change?"), "Fewer steps.");
    await h.user.click(screen.getByRole("button", { name: "Send back" }));
    await waitFor(async () =>
      expect((await h.tracker.getProject("trl"))?.projectPlan).toMatchObject({
        status: "rejected",
        reason: "Fewer steps.",
      }),
    );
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
      screen.getByText(`npx -y github:albernhagen/andy-intelligence#v1.3.0 token ${REPO}`),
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

    expect(await screen.findByText("Start from your notes")).toBeTruthy();
    expect((await h.tracker.getProject("trl"))?.setupMarks.repo_settings).toBeTruthy();
  });

  describe("brief chat (AI-421)", () => {
    const answers: BriefDraftOutput["answers"] = {
      idea: "A log of trail runs.",
      problem: "",
      users: "",
      business: "",
      vision: "",
      goals: ["Weekly totals"],
      nonGoals: [],
      stack: "",
      cloud: "",
      environments: "",
      constraints: "",
      qualityBar: "",
      design: "",
      openQuestions: [],
    };
    const usage = {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      fetches: 0,
    };

    async function chatOn(h: Awaited<ReturnType<typeof project>>) {
      await projectRouting(h, true);
      await h.queryClient.invalidateQueries();
    }

    it("GivenChatOn_WhenAndySendsNotesAndAnswersTheRequiredQuestion_ThenClaudeRedraftsInPlace", async () => {
      const model = new InMemoryChatModel({
        chunks: ["I drafted ", "the idea."],
        usage,
        fetched: ["https://trails.example.com/"],
        toolInput: {
          answers,
          questions: [{ ...question("Which cloud?"), required: true }],
          research: "## Ideas",
        },
      });
      const h = await project("/p/trl/setup", { chatModel: model });
      await chatOn(h);
      const draftIt = await screen.findByRole("button", { name: /^Draft it with Claude/ });
      await fill(h, "Your notes", "A trail log. https://trails.example.com");
      await h.user.click(draftIt);
      expect(await screen.findByText("I drafted the idea.")).toBeTruthy();
      expect(await screen.findByText("1 required question before the brief is right")).toBeTruthy();
      expect(model.calls[0]).toMatchObject({ fetchHosts: ["trails.example.com"] });

      // AI-502: answering the last required question redrafts at once, with the answer.
      model.answer = {
        chunks: ["Cloud settled."],
        usage,
        toolInput: {
          answers: { ...answers, cloud: "GCP" },
          questions: [question("Who uses it?")],
        },
      };
      const cloud = within(screen.getByRole("listitem", { name: "Question: Which cloud?" }));
      await h.user.click(cloud.getByRole("button", { name: /^GCP/ }));
      expect(await screen.findByText("Claude redrafted the brief with your answers.")).toBeTruthy();
      expect(await screen.findByText("Who uses it?")).toBeTruthy();
      expect(model.calls[1]!.messages.at(-1)!.content).toContain('"answer":"GCP"');

      await h.user.click(screen.getByRole("button", { name: /^Use this draft/ }));
      expect(await screen.findByDisplayValue("A log of trail runs.")).toBeTruthy();
    });

    it("GivenAFailedTurn_WhenShown_ThenItSaysWhyAndOffersTheAgentDraft", async () => {
      const model = new InMemoryChatModel({ status: 529 });
      const h = await project("/p/trl/setup", { chatModel: model });
      await chatOn(h);
      const draftIt = await screen.findByRole("button", { name: /^Draft it with Claude/ });
      await fill(h, "Your notes", "A trail log.");
      await h.user.click(draftIt);
      expect(await screen.findByText(/Claude couldn.t answer: .*529/)).toBeTruthy();
      await h.user.click(screen.getByRole("button", { name: "Use the agent draft instead" }));
      expect(await screen.findByRole("button", { name: /^Draft it for me/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Back to the chat with Claude" })).toBeTruthy();
    });

    it("GivenChatOff_WhenTheNotesPageOpens_ThenItSaysWhyAndLinksToTheProjectsRouting", async () => {
      await project("/p/trl/setup", { chatModel: new InMemoryChatModel() });
      expect(
        await screen.findByText(/Chat with Claude is off: the Claude API provider is off/),
      ).toBeTruthy();
      expect(
        screen.getByRole("link", { name: "this project's model settings" }).getAttribute("href"),
      ).toBe("/p/trl/settings#models");
    });
  });
  describe("plan chat (AI-432)", () => {
    const usage = {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      fetches: 0,
    };
    const milestone = (title: string) => ({
      title,
      goal: "You sign in and see one run.",
      doneWhen: ["One run shows"],
      slices: ["Sign-in"],
      case: { serves: "Andy", expectedReturn: "No copying.", cheapestTest: "Import once." },
    });
    const proposed = (...titles: string[]) => ({
      summary: "Smallest slice first.",
      milestones: titles.map(milestone),
    });

    async function chatOn(h: Awaited<ReturnType<typeof project>>) {
      await projectRouting(h, true);
      await h.queryClient.invalidateQueries();
    }

    it("GivenChatOn_WhenAndyPlansAndAsksForAChange_ThenThePlanUpdatesInPlaceAndIsApprovable", async () => {
      const model = new InMemoryChatModel({
        chunks: ["Two milestones, skeleton first."],
        usage,
        toolInput: proposed("Walking skeleton", "Log a run"),
      });
      const h = await project("/p/trl/setup", { brief: true, chatModel: model });
      await chatOn(h);
      await h.user.type(
        await screen.findByLabelText("Anything Claude should know first?"),
        "Keep it small",
      );
      await h.user.click(screen.getByRole("button", { name: /^Plan with Claude/ }));
      // The plan arrives and the path moves to the approve step by itself.
      expect(await screen.findByRole("heading", { name: "Approve the plan" })).toBeTruthy();
      expect(await screen.findByText("M2: Log a run")).toBeTruthy();
      expect(screen.getByText("Two milestones, skeleton first.")).toBeTruthy();
      expect(screen.getByText(/Claude proposed 2 milestones/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Send back with a note" })).toBeNull();
      expect(model.calls[0]!.messages[0]!.content).toContain("Andy:\nKeep it small");

      // Round two: a parked choice belongs to the old plan; the new one starts from Approve.
      await h.user.click(
        within(await screen.findByRole("group", { name: "M2: Log a run" })).getByRole("button", {
          name: "Park",
        }),
      );
      expect(screen.getByRole("button", { name: /^Approve 1, park 1/ })).toBeTruthy();
      model.answer = {
        chunks: ["Folded logging in."],
        usage,
        toolInput: proposed("Walking skeleton with logging"),
      };
      await h.user.type(screen.getByLabelText("Ask Claude for changes"), "Fold M2 into M1");
      await h.user.click(screen.getByRole("button", { name: "Send to Claude" }));
      expect(await screen.findByText("M1: Walking skeleton with logging")).toBeTruthy();
      expect(screen.getByText("Folded logging in.")).toBeTruthy();
      expect(screen.queryByText("M2: Log a run")).toBeNull();
      expect((screen.getByLabelText("Ask Claude for changes") as HTMLTextAreaElement).value).toBe(
        "",
      );

      await h.user.click(screen.getByRole("button", { name: /^Approve 1/ }));
      await waitFor(async () =>
        expect((await h.milestones.list("trl")).map((m) => m.name)).toEqual([
          "M1: Walking skeleton with logging",
        ]),
      );
    });

    it("GivenAFailedTurn_WhenShown_ThenItSaysWhyAndOffersThePlanAgent", async () => {
      const model = new InMemoryChatModel({ status: 529 });
      const h = await project("/p/trl/setup", { brief: true, chatModel: model });
      await chatOn(h);
      await h.user.click(await screen.findByRole("button", { name: /^Plan with Claude/ }));
      expect(await screen.findByText(/Claude couldn.t answer: .*529/)).toBeTruthy();
      await h.user.click(screen.getByRole("button", { name: "Use the plan agent instead" }));
      expect(await screen.findByRole("button", { name: /Start the plan agent/ })).toBeTruthy();
      await h.user.click(screen.getByRole("button", { name: "Back to planning with Claude" }));
      expect(await screen.findByRole("button", { name: /^Plan with Claude/ })).toBeTruthy();
    });

    it("GivenATurnWithoutAPlan_WhenItEnds_ThenTheReplyAndWhyShowAndAndyCanSendAgain", async () => {
      const model = new InMemoryChatModel({ chunks: ["The brief has no goals."], usage });
      const h = await project("/p/trl/setup", { brief: true, chatModel: model });
      await chatOn(h);
      await h.user.click(await screen.findByRole("button", { name: /^Plan with Claude/ }));
      expect(
        await screen.findByText(/The brief has no goals\. \(Claude didn.t hand back a plan/),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: /^Plan with Claude/ }).hasAttribute("disabled"),
      ).toBe(false);
    });

    it("GivenChatOff_WhenThePlanStepOpens_ThenTheAgentStepSaysWhyAndLinksToRouting", async () => {
      await project("/p/trl/setup", { brief: true, chatModel: new InMemoryChatModel() });
      expect(await screen.findByRole("button", { name: /Start the plan agent/ })).toBeTruthy();
      expect(screen.getByText(/Chat with Claude is off: .*provider is off/)).toBeTruthy();
      expect(
        screen.getByRole("link", { name: "this project's model settings" }).getAttribute("href"),
      ).toBe("/p/trl/settings#models");
    });

    it("GivenAPlanTheOwnerSubmittedWithNoChat_WhenApproveOpens_ThenItIsNotCalledClaudes", async () => {
      const h = await project("/p/trl/setup", {
        brief: true,
        chatModel: new InMemoryChatModel(),
        plan,
      });
      await chatOn(h);
      await screen.findByRole("heading", { name: "Approve the plan" });
      await screen.findByLabelText("Ask Claude for changes");
      expect(screen.getByText(/3 milestones proposed from your brief/)).toBeTruthy();
      expect(screen.queryByText(/Claude proposed/)).toBeNull();
    });

    it("GivenAnAgentsPlanAndChatOn_WhenATurnFails_ThenSendBackIsOfferedAgain", async () => {
      const model = new InMemoryChatModel({ status: 529 });
      const h = await project("/p/trl/setup", {
        brief: true,
        chatModel: model,
        plan: { ...plan, proposedBy: "agent:run-1" },
      });
      await chatOn(h);
      await screen.findByRole("heading", { name: "Approve the plan" });
      expect(screen.getByText(/the plan agent proposed 3 milestones/)).toBeTruthy();
      await h.user.type(await screen.findByLabelText("Ask Claude for changes"), "Fewer");
      await h.user.click(screen.getByRole("button", { name: "Send to Claude" }));
      expect(await screen.findByText(/Claude couldn.t answer: .*529/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Send back with a note" })).toBeTruthy();
      // A failed billed turn stores a conversation with no messages: the plan is still the agent's.
      expect(screen.getByText(/the plan agent proposed 3 milestones/)).toBeTruthy();
      expect((screen.getByLabelText("Ask Claude for changes") as HTMLTextAreaElement).value).toBe(
        "Fewer",
      );
    });
  });
});
