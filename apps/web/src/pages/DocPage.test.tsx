import { describe, expect, it } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { SECTION_MAP_PATH, TIER_ROUTES } from "@andy/domain";
import { renderApp } from "@/test/harness";
import { PAGE_LOAD } from "@/test/timeouts";

/**
 * AI-739: the Product and Architecture pages against the in-process API and the fake GitHub
 * host: sections read from the repo (AI-738), the brief first, files linked, empty sections
 * saying what fills them, folders as rows.
 */

const REPO = "albernhagen/andy-intelligence";

async function open(path: string, files: Record<string, string>, repos = [REPO]) {
  const h = renderApp("/", { githubConnected: true });
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos });
  for (const [file, text] of Object.entries(files)) h.codeHost.files.set(file, text);
  await h.router.navigate({ href: path });
  return h;
}

const brief = [
  "# Brief",
  "## Vision",
  "Steer every project from one place.",
  "## Users",
  "Andy, a staff engineer.",
  "## Goals",
  "Ship while Andy sleeps.",
].join("\n");
const map = JSON.stringify({
  sections: {
    "product.overview": "docs/product/brief.md#vision",
    "product.users": "docs/product/brief.md#users",
    "product.goals": "docs/product/brief.md#goals",
  },
});

describe("product page", () => {
  it("GivenABrief_WhenTheProductPageOpens_ThenTheBriefLeadsWithItsFilesLinked", async () => {
    await open("/p/ai/product", { [SECTION_MAP_PATH]: map, "docs/product/brief.md": brief });
    const users = await screen.findByRole("region", { name: "Users" }, PAGE_LOAD);
    expect(within(users).getByText("Andy, a staff engineer.")).toBeTruthy();
    expect(
      within(users).getByRole("link", { name: "docs/product/brief.md#users" }).getAttribute("href"),
    ).toBe(`https://github.com/${REPO}/blob/main/docs/product/brief.md#users`);
    expect(within(users).getByText(/not confirmed yet/)).toBeTruthy();
    // The brief's sections come first, under their own outline heading.
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings.slice(0, 3)).toEqual(["Overview and vision", "Users", "Goals and non-goals"]);
    const outline = screen.getByRole("navigation", { name: "Sections" });
    expect(within(outline).getByText("Brief · agents read this")).toBeTruthy();
    expect(within(outline).getByRole("link", { name: "Users" }).getAttribute("href")).toBe(
      "#users",
    );
    // AI-740: each file or heading section is edited in place.
    expect(within(users).getByRole("button", { name: "Edit" })).toBeTruthy();
  });

  it("GivenASectionEdit_WhenSavedAndSent_ThenItShowsPendingAndOnePrHoldsIt", async () => {
    const h = await open("/p/ai/product", {
      [SECTION_MAP_PATH]: map,
      "docs/product/brief.md": brief,
    });
    const users = await screen.findByRole("region", { name: "Users" }, PAGE_LOAD);
    fireEvent.click(within(users).getByRole("button", { name: "Edit" }));
    fireEvent.change(within(users).getByRole("textbox", { name: "Users markdown" }), {
      target: { value: "Andy and his agents." },
    });
    fireEvent.click(within(users).getByRole("button", { name: "Save" }));
    expect(await within(users).findByText("Pending", {}, PAGE_LOAD)).toBeTruthy();
    // AI-1289: shown as a line diff against the current text; the full text is one press away.
    const diff = within(users).getByLabelText("Users changes");
    expect(diff.textContent).toContain("-Removed: Andy, a staff engineer.");
    expect(diff.textContent).toContain("+Added: Andy and his agents.");
    fireEvent.click(within(users).getByRole("button", { name: "Show full text" }));
    expect(within(users).getByText("Andy and his agents.")).toBeTruthy();
    const bar = screen.getByRole("status", { name: "Pending changes" });
    expect(within(bar).getByText("1 pending change, not sent yet.")).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Send as one PR" }));
    const link = await within(bar).findByRole("link", { name: /^PR #\d+$/ }, PAGE_LOAD);
    expect(link.getAttribute("href")).toContain(`${REPO}/pull/`);
    expect(within(bar).getByText(/merges by the project's merge mode/)).toBeTruthy();
    expect(h.codeHost.proposals).toHaveLength(1);
    expect(h.codeHost.proposals[0]?.proposal.content).toContain("## Users\n\nAndy and his agents.");
  });

  it("GivenAReviewFixAndAStaleOwnerEdit_WhenThePageOpens_ThenTheReasonShowsAndTheEditIsMarkedOutOfDate", async () => {
    const h = renderApp("/", { githubConnected: true });
    const project = await h.tracker.createProject({
      name: "Andy Intelligence",
      key: "AI",
      repos: [REPO],
    });
    h.codeHost.files.set(SECTION_MAP_PATH, map);
    h.codeHost.files.set("docs/product/brief.md", brief);
    const at = new Date(Date.now() - 60_000).toISOString();
    await h.tracker.updateProject(project.id, {
      pendingSectionChanges: [
        {
          sectionId: "product.users",
          path: "docs/product/brief.md#users",
          markdown: "Andy and his agents.",
          source: "review",
          at,
          base: "Andy, a staff engineer.",
          reason: "Users leaves out the agents",
        },
        {
          sectionId: "product.goals",
          path: "docs/product/brief.md#goals",
          markdown: "Ship every week.",
          source: "owner",
          at,
          base: "Ship on Fridays.",
          reason: null,
        },
      ],
    });
    await h.router.navigate({ href: "/p/ai/product" });
    const users = await screen.findByRole("region", { name: "Users" }, PAGE_LOAD);
    expect(within(users).getByText("Users leaves out the agents")).toBeTruthy();
    expect(within(users).queryByText("Out of date")).toBeNull();
    const goals = screen.getByRole("region", { name: "Goals and non-goals" });
    expect(within(goals).getByText("Out of date")).toBeTruthy();
    expect(within(goals).getByText(/Send would replace the newer text/)).toBeTruthy();
  });

  it("GivenADocsPrAutopilotSent_WhenThePageOpens_ThenTheBarSaysAndyMergesIt", async () => {
    const h = await open("/p/ai/product", { "docs/product/brief.md": brief });
    await h.tracker.updateProject("ai", {
      docsPullRequest: {
        number: 7,
        url: `https://github.com/${REPO}/pull/7`,
        branch: "docs/ai-autopilot-20261230120000-abc123",
        keptFiles: [],
        openedAt: "2026-12-30T12:00:00.000Z",
      },
    });
    await h.router.navigate({ href: "/p/ai/architecture" });
    const bar = await screen.findByRole("status", { name: "Pending changes" }, PAGE_LOAD);
    expect(bar.textContent).toContain("Autopilot sent it, so Andy merges it.");
    expect(bar.textContent).not.toContain("merge mode");
  });

  it("GivenAnOverCapPendingSection_WhenThePageOpens_ThenItNamesTheBriefSectionThatWillBeCut", async () => {
    const h = await open("/p/ai/product", {
      "docs/product/goals.md": "Ship.",
    });
    const goals = await screen.findByRole("region", { name: "Goals and non-goals" }, PAGE_LOAD);
    fireEvent.click(within(goals).getByRole("button", { name: "Edit" }));
    const long = Array.from({ length: 400 }, (_, i) => `w${i}`).join(" ");
    fireEvent.change(within(goals).getByRole("textbox", { name: /markdown/ }), {
      target: { value: long },
    });
    fireEvent.click(within(goals).getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(/Goals and non-goals will be cut in the brief/, {}, PAGE_LOAD),
    ).toBeTruthy();
    expect(h.codeHost.proposals).toHaveLength(0);
  });

  it("GivenAnEmptySection_WhenThePageOpens_ThenItSaysWhatFillsItAndWhereItGoes", async () => {
    await open("/p/ai/product", { [SECTION_MAP_PATH]: map, "docs/product/brief.md": brief });
    const questions = await screen.findByRole("region", { name: "Open questions" }, PAGE_LOAD);
    expect(within(questions).getByText("What is still undecided about the product?")).toBeTruthy();
    expect(within(questions).getByText(/not on main yet/)).toBeTruthy();
    const outline = screen.getByRole("navigation", { name: "Sections" });
    expect(within(outline).getByRole("link", { name: "Open questions, Empty" })).toBeTruthy();
  });

  it("GivenNoRepo_WhenThePageOpens_ThenItSaysWhyNothingShows", async () => {
    await open("/p/ai/product", {}, []);
    expect(await screen.findByText("Couldn't read the Product page.", {}, PAGE_LOAD)).toBeTruthy();
  });
});

describe("architecture page", () => {
  it("GivenDecisionsAndConstraints_WhenThePageOpens_ThenWhatAgentsReadLeadsAndDecisionsAreRowsNewestFirst", async () => {
    await open("/p/ai/architecture", {
      [SECTION_MAP_PATH]: JSON.stringify({
        sections: {
          "architecture.constraints": "docs/architecture/rules.md",
          "architecture.decisions": "docs/architecture/adr/",
        },
      }),
      "docs/architecture/rules.md": "Public repo: no secrets.",
      "docs/architecture/adr/0001-use-firestore.md": "# Use Firestore",
      "docs/architecture/adr/0002-cloud-run.md": "# Cloud Run",
    });
    const constraints = await screen.findByRole(
      "region",
      { name: "Constraints and quality bar" },
      PAGE_LOAD,
    );
    expect(within(constraints).getByText("Public repo: no secrets.")).toBeTruthy();
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings.slice(0, 2)).toEqual(["Overview", "Constraints and quality bar"]);
    const decisions = screen.getByRole("list", { name: "Decisions" });
    expect(
      within(decisions)
        .getAllByRole("link")
        .map((l) => l.textContent),
    ).toEqual(["0002 cloud run", "0001 use firestore"]);
    expect(screen.queryByRole("link", { name: "Edit brief" })).toBeNull();
  });

  it("GivenMoreDecisionsThanTheReadKeeps_WhenThePageOpens_ThenOldestFirstAndItSaysTheRestIsOnGitHub", async () => {
    const files: Record<string, string> = {
      [SECTION_MAP_PATH]: JSON.stringify({
        sections: { "architecture.decisions": "docs/architecture/adr/" },
      }),
    };
    for (let i = 1; i <= 501; i++)
      files[`docs/architecture/adr/${String(i).padStart(4, "0")}-d.md`] = "# D";
    await open("/p/ai/architecture", files);
    const decisions = await screen.findByRole("list", { name: "Decisions" }, PAGE_LOAD);
    expect(within(decisions).getAllByRole("link")[0]?.textContent).toBe("0001 d");
    expect(screen.getByText(/Shows the first 500 files by name/)).toBeTruthy();
  });
});

describe("first fill (AI-741)", () => {
  it("GivenEmptySections_WhenDraftIsPressed_ThenTheBarSaysTheTaskIsDrafting", async () => {
    await open("/p/ai/product", { [SECTION_MAP_PATH]: map, "docs/product/brief.md": brief });
    const bar = await screen.findByRole("status", { name: "First fill" }, PAGE_LOAD);
    expect(within(bar).getByText(/sections have no text/)).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Draft empty sections" }));
    expect(
      await within(bar).findByText(/An agent task is drafting the empty sections/, {}, PAGE_LOAD),
    ).toBeTruthy();
  });

  it("GivenAFailedFirstFill_WhenThePageOpens_ThenItSaysWhyAndOffersToStartAgain", async () => {
    const h = await open("/p/ai/architecture", {});
    const run = await h.runs.create({
      projectId: "ai",
      ticketId: null,
      step: "first-fill",
      route: TIER_ROUTES.strong,
      tier: "strong",
    });
    await h.runs.update(run.id, { status: "failed", error: "The task timed out." }, ["queued"]);
    await h.tracker.updateProject("ai", { firstFill: { runId: run.id, at: run.createdAt! } });
    const bar = await screen.findByRole("status", { name: "First fill" }, PAGE_LOAD);
    expect(
      await within(bar).findByText("The first fill failed: The task timed out.", {}, PAGE_LOAD),
    ).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Start again" })).toBeTruthy();
  });
});
