import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import { expectShellLoaded } from "./shell";
import type { ProjectRoadmap, RoadmapCounts, RoadmapEpic } from "@andy/domain";
import { expectPageFits } from "./phone";
import { cancelDrag, holdMidDrag } from "./drag";
import { expectTextContrast } from "./contrast";

/**
 * AI-202: M4.26: Roadmap screen. No write path sets an epic's milestone before AI-304, so the
 * screenshot serves this fixed roadmap; the shell and header count come from the seeded fake API.
 */

const counts = (over: Partial<RoadmapCounts> = {}): RoadmapCounts => ({
  needsYou: 0,
  inReview: 0,
  inProgress: 0,
  blocked: 0,
  notStarted: 0,
  ...over,
});

const NO_ROADMAP_COST = {
  paidCostUsd: 0,
  subscriptionCostUsd: 0,
  tokensIn: 0,
  tokensOut: 0,
  completedRuns: 0,
  unknownRuns: 0,
  partial: false,
};

/** AI-456: what M4's tickets have cost so far: some paid, most on the subscription. */
const M4_COST = {
  paidCostUsd: 4.2,
  subscriptionCostUsd: 61.35,
  tokensIn: 48_200_000,
  tokensOut: 1_310_000,
  completedRuns: 57,
  unknownRuns: 2,
  partial: false,
};

const NO_ESTIMATE = {
  remainingLowUsd: 0,
  remainingHighUsd: 0,
  estimatedTickets: 0,
  unestimatedTickets: 0,
};
/** AI-457: what M4's nine unfinished tickets are likely to cost still. */
const M4_ESTIMATE = {
  remainingLowUsd: 6.4,
  remainingHighUsd: 14.9,
  estimatedTickets: 7,
  unestimatedTickets: 2,
};

const epic = (
  key: string,
  title: string,
  state: RoadmapEpic["state"],
  done: number,
  total: number,
  over: Partial<RoadmapCounts> = {},
): RoadmapEpic => ({
  key,
  title,
  outcome: null,
  doneWhen: [],
  stage: state === "done" ? "done" : "backlog",
  state,
  progress: { done, total },
  counts: counts(over),
  cost: NO_ROADMAP_COST,
  estimate: NO_ESTIMATE,
  attention: null,
  tickets: [],
  workflow: null,
  children: [],
});

const ticket = (
  key: string,
  title: string,
  stage: RoadmapEpic["stage"],
  stepKey: string,
  label: string,
  actor: "andy" | "system" | "nobody",
  headline: string,
): RoadmapEpic["tickets"][number] => ({
  key,
  title,
  stage,
  size: "S",
  step: { key: stepKey, label },
  actor,
  headline,
  needsYou: actor === "andy",
});

const effort = (tickets = 0, S = 0, M = 0, L = 0, unsized = 0) => ({
  tickets,
  sizes: { S, M, L, unsized },
});

const ROADMAP: ProjectRoadmap = {
  projectId: "ai",
  projectKey: "AI",
  projectName: "Andy Intelligence",
  milestones: [
    {
      id: "m1",
      name: "M1: First end-to-end flow",
      outcome: "A ticket from Claude is refined, built and merged",
      order: 1,
      status: "approved",
      done: true,
      progress: { done: 9, total: 9 },
      counts: counts(),
      epicKeys: ["AI-21"],
      case: null,
      spec: null,
      workflow: null,
      cost: NO_ROADMAP_COST,
      estimate: NO_ESTIMATE,
      attention: null,
      effort: effort(9, 3, 5, 1),
    },
    {
      id: "m4",
      name: "M4: Epics + story board",
      outcome: "Epics, the roadmap and work views",
      order: 4,
      status: "approved",
      done: false,
      progress: { done: 23, total: 32 },
      counts: counts({ needsYou: 2, inReview: 3, inProgress: 1, blocked: 4, notStarted: 1 }),
      epicKeys: ["AI-84", "AI-285"],
      case: null,
      spec: null,
      // AI-536: one epic drafts while another's draft waits on Andy's answers.
      workflow: {
        steps: [
          { key: "approve", label: "Approve", state: "done" },
          { key: "plan", label: "Plan epics", state: "done" },
          { key: "breakdown", label: "Draft tickets", state: "current" },
          { key: "build", label: "Build", state: "todo" },
          { key: "done", label: "Done", state: "todo" },
        ],
        current: "breakdown",
        actor: "andy",
        headline: "AI-285's draft waits on 2 required and 1 optional questions.",
        action: {
          label: "Answer 2 required questions on AI-285",
          href: "/p/ai/t/AI-285#breakdown",
        },
        next: "Claude is drafting tickets for AI-84. When it finishes, its questions and draft show on the epic.",
        running: {
          label: "Claude is drafting tickets for AI-84",
          since: null,
          href: "/p/ai/runs/run-draft-1",
        },
        questions: { required: 2, optional: 1 },
      },
      cost: M4_COST,
      estimate: M4_ESTIMATE,
      // AI-1050: the highest Attention among its epics' tickets.
      attention: "high",
      effort: effort(32, 10, 18, 2, 2),
    },
    {
      id: "m6",
      name: "M6: Dev → prod releases",
      outcome: "Per-project dev and prod deploys with one-click promote",
      order: 6,
      status: "parked",
      done: false,
      progress: { done: 5, total: 20 },
      counts: counts({ inReview: 1, blocked: 13 }),
      epicKeys: ["AI-153"],
      case: null,
      spec: null,
      workflow: null,
      cost: NO_ROADMAP_COST,
      estimate: NO_ESTIMATE,
      attention: null,
      effort: effort(20, 4, 12, 4),
    },
    {
      id: "m11",
      name: "M11: Members",
      outcome: "Other people on a project, with roles",
      order: 11,
      status: "not_reviewed",
      done: false,
      progress: { done: 0, total: 6 },
      counts: counts({ notStarted: 6 }),
      epicKeys: ["AI-290"],
      spec: null,
      workflow: null,
      case: {
        serves: "People Andy brings onto a project",
        expectedReturn: "A second person reviews PRs; Andy's review queue halves.",
        cheapestTest: "Share one project read-only with one person for a week.",
      },
      cost: NO_ROADMAP_COST,
      estimate: NO_ESTIMATE,
      attention: null,
      effort: effort(6, 2, 3, 0, 1),
    },
  ],
  noMilestone: ["AI-140"],
  epics: [
    epic("AI-21", "M1: First end-to-end flow", "done", 9, 9),
    // AI-403: a child epic is listed under its parent.
    {
      ...epic("AI-84", "M4: Epics + story board", "in_progress", 23, 32, {
        needsYou: 2,
        inReview: 3,
        inProgress: 1,
        blocked: 4,
        notStarted: 1,
      }),
      cost: M4_COST,
      estimate: M4_ESTIMATE,
      // AI-621: its strip and its own tickets, each at its step.
      workflow: {
        steps: [
          { key: "draft", label: "Draft tickets", state: "done" },
          { key: "answer", label: "Answer questions", state: "done" },
          { key: "approve", label: "Approve", state: "done" },
          { key: "build", label: "Build", state: "current" },
          { key: "done", label: "Done", state: "todo" },
        ],
        current: "build",
        actor: "system",
        headline: "23 of 32 done; 1 in progress.",
        action: null,
        next: null,
        running: null,
        questions: null,
      },
      tickets: [
        ticket(
          "AI-310",
          "Plan tree on the roadmap",
          "in_progress",
          "build",
          "Build",
          "system",
          "Building now.",
        ),
        ticket(
          "AI-311",
          "Status menu per milestone",
          "ready_for_review",
          "review",
          "Review",
          "andy",
          "Waits for your merge.",
        ),
        ticket(
          "AI-312",
          "Decision pane",
          "backlog",
          "refine",
          "Refine",
          "andy",
          "Waits on 1 question.",
        ),
      ],
      children: [
        { ...epic("AI-302", "Board polish", "in_progress", 2, 5, { inProgress: 1 }), children: [] },
      ],
    },
    epic("AI-285", "Web UI and MCP parity", "not_started", 0, 0),
    epic("AI-153", "M6: Dev → prod releases", "in_progress", 5, 20, { inReview: 1, blocked: 13 }),
    epic("AI-290", "Project members", "not_started", 0, 6, { notStarted: 6 }),
    epic("AI-140", "Parallel development without merge conflicts", "in_progress", 12, 16, {
      inReview: 2,
    }),
  ],
  estimates: {
    S: { lowUsd: 0.4, highUsd: 1.1, samples: 9, from: "project" },
    M: { lowUsd: 1.2, highUsd: 3.4, samples: 12, from: "project" },
    L: null,
  },
  truncated: false,
};

async function open(page: Page) {
  await page.route("**/api/projects/ai/roadmap", (route) => route.fulfill({ json: ROADMAP }));
  await page.goto("/p/ai/milestones");
  await expect(page.getByRole("button", { name: /^M4: Epics \+ story board/ })).toBeVisible();
  await expectShellLoaded(page);
  // AI-621: the current milestone (M4) opens on its own.
  await expect(page.getByRole("link", { name: /^AI-285 / })).toBeVisible();
}

/** AI-621: an epic expands to its tickets, each at its step, every key a link. */
test("roadmap: Plan tree expands an epic to its tickets", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Expand AI-84" }).click();
  const row = page.locator('[data-tree-ticket="AI-311"]');
  await expect(
    row.getByRole("link", { name: "AI-311: Status menu per milestone" }),
  ).toHaveAttribute("href", "/p/ai/t/AI-311");
  await expect(row.locator('[data-tree-step="Review"]')).toHaveAttribute("data-tree-actor", "andy");
  await expect(page.locator('[data-epic="AI-302"]')).toBeVisible();
  await expect(page).toShowScreen("roadmap-tree.png", { fullPage: true });
});

/** AI-621: one compact status menu per milestone row, not three buttons. */
test("roadmap: milestone status is one menu", async ({ page }) => {
  await open(page);
  const row = page.locator('[data-milestone="m4"]');
  await expect(row.getByRole("button", { name: "Approved", exact: true })).toHaveCount(0);
  await row.getByRole("button", { name: "Status of M4: Epics + story board: Approved" }).click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["Not reviewed", "Approved", "Parked"]);
  await page.keyboard.press("Escape");
});

test("roadmap: milestones with one expanded, a parked one, no milestone last", async ({ page }) => {
  await open(page);
  await expect(page).toShowScreen("roadmap.png", { fullPage: true });
  await expectTextContrast(page);
});

/** AI-536: the milestone being worked shows what runs, the open questions and Andy's one move. */
test("roadmap: the current milestone's workflow strip", async ({ page }) => {
  await open(page);
  const row = page.locator('[data-milestone="m4"]');
  await expect(row).toHaveAttribute("data-current", "true");
  const strip = row.getByRole("region", { name: "Workflow" });
  await expect(strip.getByRole("status")).toContainText("Claude is drafting tickets for AI-84");
  await expect(strip.getByRole("link", { name: "Watch it" })).toHaveAttribute(
    "href",
    "/p/ai/runs/run-draft-1",
  );
  await expect(strip.getByText("2 required", { exact: true })).toBeVisible();
  await expect(strip.getByText("1 optional", { exact: true })).toBeVisible();
  await expect(
    strip.getByRole("link", { name: "Answer 2 required questions on AI-285" }),
  ).toHaveAttribute("href", "/p/ai/t/AI-285#breakdown");
});

test("roadmap: a not-reviewed milestone's case and effort beside its status", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /^M11: Members/ }).click();
  await expect(page.getByRole("region", { name: "Case for M11: Members" })).toBeVisible();
  await expect(page).toShowScreen("roadmap-case.png", { fullPage: true });
});

/** AI-396: the dragged row is drawn under the pointer, its slot a placeholder, the list lit. */
test("roadmap: a milestone mid-drag", async ({ page }) => {
  await open(page);
  await holdMidDrag(
    page,
    page.getByRole("button", { name: "Drag M4: Epics + story board to reorder" }),
    0,
    -60,
  );
  await expect(page.locator("[data-drag-overlay]")).toBeVisible();
  await expect(page).toShowScreen("roadmap-drag.png");
  await cancelDrag(page);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("phone roadmap: rows stack", async ({ page }) => {
    await open(page);
    await expectPageFits(page);
    await expect(page).toShowScreen("phone-roadmap.png", { fullPage: true });
  });
});

/** AI-622: a milestone's next decision in a pane beside the tree, opened by link or by a pick. */
test("roadmap: decision pane beside the tree", async ({ page }) => {
  await page.route("**/api/projects/ai/roadmap", (route) => route.fulfill({ json: ROADMAP }));
  await page.goto("/p/ai/milestones?sel=m:m4");
  await expectShellLoaded(page);
  const pane = page.getByRole("complementary", { name: "Next decision: M4: Epics + story board" });
  await expect(
    pane.getByRole("link", { name: "Answer 2 required questions on AI-285" }),
  ).toHaveAttribute("href", "/p/ai/t/AI-285#breakdown");
  await expect(page).toShowScreen("roadmap-pane.png", { fullPage: true });

  await page.getByRole("button", { name: "Details for AI-84" }).click();
  await expect(page).toHaveURL(/sel=AI-84/);
  await expect(
    page.getByRole("complementary", { name: "Next decision: AI-84: M4: Epics + story board" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close the decision pane" }).click();
  await expect(page.getByRole("complementary", { name: /^Next decision/ })).toHaveCount(0);
});
