import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  IdeateChatView,
  MilestoneInterviewView,
  RefineChatView,
  Ticket,
} from "@andy/contracts";
import { cancelDrag, holdMidDrag } from "./drag";
import { expectShellLoaded } from "./shell";
import { expectPageFits, expectTouchTargets } from "./phone";

/**
 * AI-26: screenshot checks for the shell, board, story panel (AI-29), inbox (AI-30), agent task page (AI-101) and project settings (M4.12). Assertions gate; a
 * visual diff never fails CI, which shows it in the PR instead (ADR-0176, README: "Browser checks").
 */

/** The seed's clock (e2e/fake-api.ts), so "Building · 12 min" on a card or the panel never changes. */
const SEED_NOW = new Date("2026-11-04T15:00:00.000Z");

async function open(page: Page, path: string, ready: string) {
  await page.goto(path);
  await expect(page.getByText(ready).first()).toBeVisible();
  await expectShellLoaded(page);
}

test("shell: inbox under All projects", async ({ page }) => {
  await open(page, "/all/inbox", "Keep backups for 7 or 30 days?");
  await expect(page).toHaveScreenshot("shell-all-projects-inbox.png");
});

test("shell: command palette finds a ticket", async ({ page }) => {
  // The board behind the palette shows "Refining · N days": pin the clock or the image ages daily.
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai", "Story side panel");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Search tickets and commands" }).fill("story");
  await expect(page.getByRole("group", { name: "Tickets" })).toBeVisible();
  await expect(page).toHaveScreenshot("shell-command-palette.png");
});

test("inbox: busy project with a stale ticket", async ({ page }) => {
  await open(page, "/p/ops/inbox", "Delete the old bucket too?");
  await expect(page).toHaveScreenshot("inbox-busy.png", { fullPage: true });
});

test("shell: project picker open", async ({ page }) => {
  await open(page, "/p/ai/inbox", "Should Esc close the panel?");
  await page.getByRole("button", { name: /Andy Intelligence/ }).click();
  await expect(page.getByRole("menuitem", { name: /Add project/ })).toBeVisible();
  await expect(page).toHaveScreenshot("shell-picker-open.png");
});

test("board: every card marker, Done as a strip", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai", "Building · 12 min");
  await expect(page).toHaveScreenshot("board.png", { fullPage: true });
});

/** AI-396: the dragged card is drawn under the pointer, its slot a placeholder, Ready lit. */
test("board: a card mid-drag over Ready", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai", "Building · 12 min");
  const card = page.locator('[data-ticket="AI-3"]');
  const ready = (await page.locator("section[data-stage=ready]").boundingBox())!;
  const from = (await card.boundingBox())!;
  await holdMidDrag(page, card, ready.x + ready.width / 2 - (from.x + from.width / 2), 40);
  await expect(page.locator("[data-drag-overlay]")).toBeVisible();
  await expect(page.locator("section[data-stage=ready][data-drop-over]")).toBeVisible();
  await expect(page).toHaveScreenshot("board-drag.png");
  await cancelDrag(page);
});

/**
 * AI-181: a project that deploys shows the Verifying lane before Done. The seed's projects don't
 * deploy, so this page's reads say AI does and its PR in review merged into Verifying (the shared
 * fake server is left as it is).
 */
test("board: Verifying lane for a project that deploys", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await page.route("**/api/projects", async (route) => {
    const projects = (await (await route.fetch()).json()) as { id: string }[];
    await route.fulfill({
      json: projects.map((p) => (p.id === "ai" ? { ...p, deployKind: "cloud-run" } : p)),
    });
  });
  await page.route("**/api/projects/ai/board", async (route) => {
    const tickets = (await (await route.fetch()).json()) as { stage: string }[];
    await route.fulfill({
      json: tickets.map((t) => (t.stage === "ready_for_review" ? { ...t, stage: "verifying" } : t)),
    });
  });
  await open(page, "/p/ai", "Building · 12 min");
  await expect(page.getByRole("region", { name: "Verifying" })).toBeVisible();
  await expect(page).toHaveScreenshot("board-verifying.png", { fullPage: true });
});

test("board: Done expanded", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai", "Building · 12 min");
  await page.getByRole("button", { name: /^Show Done/ }).click();
  await expect(page.getByText("Ticket core")).toBeVisible();
  await expect(page).toHaveScreenshot("board-expanded.png", { fullPage: true });
});

test("board: work view chips, Needs you picked", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai?view=needs-me", "Sort by score");
  await expect(page.getByRole("button", { name: /^Needs you ·/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page).toHaveScreenshot("board-work-view.png", { fullPage: true });
});

test("work under All projects, Needs you", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/all/work", "Story side panel");
  await expect(page).toHaveScreenshot("work-all-projects.png", { fullPage: true });
});

/** AI-299: the board's Ideate form, open with an idea typed. */
test("board: Ideate form open", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai", "Building · 12 min");
  await page.getByRole("button", { name: "Ideate" }).click();
  await page.getByRole("textbox", { name: "Idea" }).fill("A weekly summary email of what shipped");
  await expect(page.getByRole("button", { name: "Start ideate" })).toBeEnabled();
  await expect(page).toHaveScreenshot("board-ideate.png");
});

/** AI-433: the same form with chat on, one round done: the conversation and the proposal to record. */
for (const phone of [false, true]) {
  test(`board: Ideate with Claude, a proposal ready${phone ? " on a phone" : ""}`, async ({
    page,
  }) => {
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(SEED_NOW);
    await page.route("**/api/projects/ai/ideate/chat", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: IDEATE_ROUND }) : route.fallback(),
    );
    await open(page, "/p/ai", phone ? "Story side panel" : "Building · 12 min");
    if (phone) await page.getByRole("button", { name: "Options" }).click();
    await page.getByRole("button", { name: "Ideate" }).click();
    await page.getByLabel("Ask Claude for changes").fill("Send it on Monday morning");
    await expect(page.getByRole("button", { name: "Record epic" })).toBeEnabled();
    if (phone) {
      await expectPageFits(page);
      await expectTouchTargets(page.getByRole("form", { name: "Ideate with Claude" }));
    }
    await expect(page).toHaveScreenshot(`${phone ? "phone-" : ""}board-ideate-chat.png`, {
      fullPage: phone,
    });
  });
}

/** AI-434, AI-485: an approved milestone's interview, one round done: a required question open, an optional one answered, and the proposal so far. */
for (const phone of [false, true]) {
  test(`milestone: Interview with Claude, a round done${phone ? " on a phone" : ""}`, async ({
    page,
  }) => {
    // A tall desktop window, not a full-page capture: that remounts the page and empties the form.
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 1700 });
    await page.clock.setFixedTime(SEED_NOW);
    await page.route("**/api/projects/ops/milestones/m1/interview", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: INTERVIEW_ROUND })
        : route.fallback(),
    );
    await open(page, "/p/ops/m/m1", "Every service has a timed, rehearsed restore");
    const form = page.getByRole("form", { name: "Interview with Claude" });
    // AI-485: each question with Required or Optional, its options and Claude's pick.
    const asked = form.getByRole("region", { name: "Claude's questions" });
    await expect(
      asked.getByText("1 required question waits for you", { exact: false }),
    ).toBeVisible();
    await expect(asked.getByText("Answered: Every quarter")).toBeVisible();
    await asked
      .getByLabel("Your own answer to question 1")
      .fill("The API, its database and the file store");
    await expect(asked.getByRole("button", { name: "Answer" }).first()).toBeEnabled();
    await form.getByText("2 stories, 2 done-when").first().click();
    if (phone) {
      await expectPageFits(page);
      await expectTouchTargets(form);
    }
    await expect(page).toHaveScreenshot(`${phone ? "phone-" : ""}milestone-interview.png`, {
      fullPage: phone,
    });
  });
}

/** AI-436: a ticket's refine chat, one round done: a gap to answer and the proposal so far. */
for (const phone of [false, true]) {
  test(`ticket: Refine with Claude, a round done${phone ? " on a phone" : ""}`, async ({
    page,
  }) => {
    // A tall desktop window, so the whole section is in the panel without scrolling.
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 1700 });
    await page.clock.setFixedTime(SEED_NOW);
    await page.route("**/api/projects/ai/tickets/*/refine-chat", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: REFINE_ROUND }) : route.fallback(),
    );
    await open(page, "/p/ai/t/AI-4", "Command palette");
    const form = page.getByRole("form", { name: "Refine chat" });
    await form
      .getByLabel("1. Should the palette search ticket bodies or only titles?")
      .fill("Titles");
    await expect(form.getByRole("button", { name: "Send answers" })).toBeEnabled();
    await form.getByRole("button", { name: "Apply to the ticket" }).scrollIntoViewIfNeeded();
    if (phone) {
      await expectPageFits(page);
      await expectTouchTargets(form);
    }
    await expect(page).toHaveScreenshot(`${phone ? "phone-" : ""}ticket-refine-chat.png`, {
      fullPage: phone,
    });
  });
}

/** One round of a ticket's refine chat: Claude's reply, one gap and a first proposal. */
const REFINE_ROUND: RefineChatView = {
  status: { on: true },
  problem: null,
  busyWith: null,
  chat: {
    messages: [
      {
        role: "user",
        text: "Refine this ticket.",
        at: "2026-11-04T14:55:00.000Z",
        runId: null,
        fetched: [],
      },
      {
        role: "assistant",
        text: "A palette on Cmd+K that jumps to a project or a ticket. I sized it M: one component and a search route. One answer would change the scope.",
        at: "2026-11-04T14:55:20.000Z",
        runId: "run-refine-chat-1",
        fetched: [],
      },
    ],
    spentMicroUsd: 41_000,
    startedAt: "2026-11-04T14:55:00.000Z",
    updatedAt: "2026-11-04T14:55:20.000Z",
    rev: "rev-1",
  },
  draft: {
    runId: "run-refine-chat-1",
    draftedAt: "2026-11-04T14:55:20.000Z",
    ticketUpdatedAt: null,
    proposal: {
      summary:
        "Ask: open a palette with Cmd+K and jump to a project or ticket. Missing: acceptance criteria and a size. Files: the shell and one new component.",
      type: "feature",
      size: "M",
      sizeReason: "One new component in apps/web and a search route in apps/api.",
      risk: "low",
      riskReason: "One area (the shell); a revert undoes it.",
      confidence: "medium",
      confidenceReason: "Whether search covers bodies changes the API work.",
      outOfScope: ["Running actions from the palette"],
      touches: ["apps/web/src/components/shell/**", "apps/api/src/tickets.ts"],
      body: null,
      acceptanceCriteria: [
        "WHEN Andy presses Cmd+K the system shall open the palette with the search box focused",
        "WHEN he picks a result the system shall open that project or ticket",
        "IF nothing matches THEN the system shall say so and keep the palette open",
      ],
      gaps: [
        {
          question: "Should the palette search ticket bodies or only titles?",
          assumption: "Titles and keys only.",
          context:
            "The command palette finds tickets by typing. Today there is no search at all. Bodies would need a new index, which changes the size.",
          options: [
            { label: "Titles", consequence: "Fits the M size; no new index." },
            { label: "Bodies too", consequence: "Needs a search index; closer to L." },
          ],
          recommendation: { answer: "Titles", reason: "Enough to jump to a ticket you know." },
          cost: "scope",
          confidence: "sure",
          urgency: "normal",
        },
      ],
    },
  },
};

const drillStory = (title: string, body: string, blockedBy: number[] = []) => ({
  title,
  type: "chore" as const,
  size: "S" as const,
  sizeReason: "One runbook and one timed run.",
  body,
  acceptanceCriteria: ["WHEN the drill runs the system shall record how long the restore took"],
  touches: [],
  blockedBy,
});

/** One round of a milestone's interview: Claude's reply, two open questions and a first proposal. */
const INTERVIEW_ROUND: MilestoneInterviewView = {
  status: { on: true },
  busyWith: null,
  accepting: null,
  chat: {
    messages: [
      {
        role: "user",
        text: "Start the interview.",
        at: "2026-11-04T14:55:00.000Z",
        runId: null,
        fetched: [],
      },
      {
        role: "assistant",
        text: "I read this as: every service can be restored from backup by following a runbook, and each restore has been timed once. I drafted two epics on that reading. Two answers would change them.",
        at: "2026-11-04T14:55:30.000Z",
        runId: "run-milestone-chat-1",
        fetched: [],
      },
    ],
    spentMicroUsd: 62_000,
    startedAt: "2026-11-04T14:55:00.000Z",
    updatedAt: "2026-11-04T14:55:30.000Z",
    rev: "rev-1",
  },
  draft: {
    runId: "run-milestone-chat-1",
    draftedAt: "2026-11-04T14:55:30.000Z",
    answers: [
      {
        question: "How often should a drill repeat?",
        answer: "Every quarter",
        answeredAt: "2026-11-04T14:56:00.000Z",
        answeredVia: "ui",
      },
    ],
    proposal: {
      summary:
        "Two epics: write and rehearse a restore per service, then keep the timings visible. Open: which services, and how often drills repeat.",
      spec: "## Goal\n\nEvery service has a timed, rehearsed restore.\n\n## In scope\n\nA runbook and one timed drill per service.\n\n## Out of scope\n\nNew backup tooling (M2: Backups).",
      questions: [
        {
          question: "Which services are in scope?",
          required: true,
          context:
            "Each service in scope gets a runbook and a timed drill. More services mean more stories in the first epic.",
          options: [
            { label: "The API and its database", consequence: "Two runbooks; the rest later." },
            { label: "Every service", consequence: "Five runbooks; the milestone takes longer." },
          ],
          recommendation: {
            answer: "The API and its database",
            reason: "They hold the data; the rest restart from images.",
          },
        },
        {
          question: "How often should a drill repeat?",
          required: false,
          context: "A repeat keeps the timings honest; each drill takes about an hour.",
          options: [
            { label: "Every quarter", consequence: "Four drills a year per service." },
            { label: "Every month", consequence: "Twelve drills a year per service." },
          ],
          recommendation: { answer: "Every quarter", reason: "Enough to catch drift." },
        },
      ],
      epics: [
        {
          title: "Restore any service from its runbook",
          outcome: "Anyone on call can restore each service by following its runbook.",
          body: "Restores live in people's heads. Write one runbook per service and rehearse it once.",
          acceptanceCriteria: [
            "WHEN a service's runbook is followed the system shall be restored from last night's backup",
            "IF a step fails THEN the runbook shall say how to roll back",
          ],
          stories: [
            drillStory("Restore runbook for the API", "Write the steps and rehearse them once."),
            drillStory(
              "Restore runbook for the database",
              "Point-in-time restore, rehearsed.",
              [0],
            ),
          ],
        },
        {
          title: "See how long each restore takes",
          outcome: "Each service shows its last drill's date and restore time.",
          body: "A restore nobody timed is a guess. Record each drill and show the latest.",
          acceptanceCriteria: ["WHEN a drill ends the system shall store its date and duration"],
          stories: [drillStory("Record a drill's timing", "Store date, service and minutes.")],
        },
      ],
    },
  },
};

/** One round of the ideate chat: Andy's idea, Claude's reply and the proposal it handed back. */
const IDEATE_ROUND: IdeateChatView = {
  status: { on: true },
  chat: {
    messages: [
      {
        role: "user",
        text: "A weekly summary email of what shipped",
        at: "2026-11-04T14:58:00.000Z",
        runId: null,
        fetched: [],
      },
      {
        role: "assistant",
        text: "This fits the brief's goal of knowing what changed without opening the app. I kept it to one email a week, built from merged PRs' release notes. Open: which day it goes out; I assumed Friday.",
        at: "2026-11-04T14:58:20.000Z",
        runId: "run-ideate-chat-1",
        fetched: [],
      },
    ],
    spentMicroUsd: 41_000,
    startedAt: "2026-11-04T14:58:00.000Z",
    updatedAt: "2026-11-04T14:58:20.000Z",
    rev: "rev-1",
  },
  draft: {
    idea: "A weekly summary email of what shipped",
    proposal: {
      summary: "One email a week listing what shipped, from release notes.",
      epic: {
        title: "Get a weekly email of what shipped",
        outcome: "Andy reads what shipped last week in one email, without opening the app.",
        body: "Shipped work is easy to miss. Send one email a week built from release notes.",
        acceptanceCriteria: [
          "WHEN it is Friday 16:00 the system shall email the week's release notes",
          "IF nothing shipped THEN the system shall send no email",
        ],
        slices: [
          { title: "Collect the week's release notes", summary: "Read merged PRs' notes." },
          { title: "Send the email", summary: "One email, grouped by project." },
        ],
      },
      spec: {
        path: "specs/weekly-shipped-email.md",
        markdown: "## Problem\n\nShipped work is easy to miss.",
      },
    },
    runId: "run-ideate-chat-1",
    draftedAt: "2026-11-04T14:58:20.000Z",
  },
};

test("board under All projects asks for a project", async ({ page }) => {
  await open(page, "/all/board", "A board shows one project");
  await expect(page).toHaveScreenshot("board-pick-project.png");
});

test("story panel over the board", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/t/AI-1", "Picking a project should feel like picking a tenant.");
  await expect(page.getByText("Ship it")).toBeVisible();
  await expect(page).toHaveScreenshot("story-panel.png");
});

/**
 * AI-444 (ADR-0177): flags the seeded AI-1 as a failed build task would, in every response that
 * carries it (the ticket, the project's list, the inbox).
 */
async function flagFailedTask(page: Page, kind: "task_failed" | "platform_failed") {
  const flag = (t: Ticket): Ticket =>
    t.key !== "AI-1"
      ? t
      : {
          ...t,
          needsAttention: true,
          needsYouReason: {
            kind,
            step: "build",
            runId: "seeded-failed-run",
            reason:
              kind === "platform_failed"
                ? "The sandbox check failed, so the agent did not run (a sandboxed Bash call could not write the checkout and .git with credentials unset)"
                : "Agent stopped: error_max_turns",
            logUrl: "https://github.com/albernhagen/andy-intelligence/actions/runs/42",
            at: SEED_NOW.toISOString(),
          },
        };
  const tickets = async (route: Route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Ticket | Ticket[];
    await route.fulfill({ response, json: Array.isArray(body) ? body.map(flag) : flag(body) });
  };
  await page.route(/\/api\/projects\/ai\/tickets(\/[^/?]+)?(\?.*)?$/, tickets);
  await page.route("**/api/tickets/AI-1", tickets);
  await page.route("**/api/needs-you", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { tickets: Ticket[] };
    // The seed doesn't flag AI-1, so the inbox doesn't list it: read it and add it, flagged.
    const { authorization } = route.request().headers();
    const seeded = await page.request.get("/api/tickets/AI-1", {
      headers: { authorization: authorization ?? "" },
    });
    const more = body.tickets.some((t) => t.key === "AI-1")
      ? []
      : [flag((await seeded.json()) as Ticket)];
    await route.fulfill({
      response,
      json: { ...body, tickets: [...body.tickets.map(flag), ...more] },
    });
  });
}

test("ticket panel: a failed task says why it needs you (AI-444)", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await flagFailedTask(page, "task_failed");
  await open(page, "/p/ai/t/AI-1", "Picking a project should feel like picking a tenant.");
  await expect(page.getByRole("region", { name: "Why it needs you" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start build task again" })).toBeVisible();
  await expect(page).toHaveScreenshot("ticket-failed-task.png");
});

test("ticket panel: the platform failed before the agent ran (AI-444)", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await flagFailedTask(page, "platform_failed");
  await open(page, "/p/ai/t/AI-1", "Picking a project should feel like picking a tenant.");
  const why = page.getByRole("region", { name: "Why it needs you" });
  await expect(why.getByText("Not your ticket's fault: the platform needs a fix.")).toBeVisible();
  await expect(why.getByRole("button", { name: /Start build task/ })).toHaveCount(0);
  await expect(page).toHaveScreenshot("ticket-platform-failed.png");
});

test("inbox: a failed task's row says why (AI-444)", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await flagFailedTask(page, "task_failed");
  await page.goto("/p/ai/inbox");
  await page.getByRole("button", { name: /^AI-1: / }).click();
  await expect(page.getByRole("region", { name: "Why it needs you" })).toBeVisible();
  await expect(page).toHaveScreenshot("inbox-failed-task.png");
});

test("story panel editing the description", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/t/AI-1", "Picking a project should feel like picking a tenant.");
  await page.getByRole("button", { name: "Edit description" }).click();
  await expect(page.getByLabel("Description")).toBeVisible();
  await expect(page).toHaveScreenshot("story-panel-editing.png");
});

test("story panel with a question", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/t/AI-3", "Waiting for you: 1 question");
  await expect(page.getByRole("region", { name: "Activity" })).toBeVisible();
  // AI-336: the open question leads the panel, in Next, above the title.
  await expect(page.getByRole("region", { name: "Open questions" })).toBeInViewport();
  await expect(page).toHaveScreenshot("story-panel-question.png");
});

test("board grouped by epic", async ({ page }) => {
  await open(page, "/p/ops", "Monthly restore drill");
  await page.getByRole("switch", { name: "Group by epic" }).click();
  await expect(page.getByText("1 of 3 done").first()).toBeVisible();
  await expect(page.getByText("M2: Backups · Parked").first()).toBeVisible();
  await expect(page).toHaveScreenshot("board-grouped.png", { fullPage: true });
});

/** AI-400: Ideas grouped by milestone, then epic; the parked milestone's group collapsed. */
test("board: Ideas grouped, a parked group collapsed", async ({ page }) => {
  await open(page, "/p/ops", "Monthly restore drill");
  await expect(page.locator('[data-idea-group][data-label="M2: Backups"] button')).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(page).toHaveScreenshot("board-ideas.png", { fullPage: true });
});

/** AI-400: the filter box narrows every lane by key, title or epic title. */
test("board: filter box in use", async ({ page }) => {
  await open(page, "/p/ops", "Monthly restore drill");
  await page.getByRole("searchbox", { name: "Filter tickets" }).fill("restore");
  await expect(page.getByText("Rotate backup keys")).toHaveCount(0);
  await expect(page).toHaveScreenshot("board-filter.png", { fullPage: true });
});

test("agent task page from the story panel", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/t/AI-3", "Waiting for you: 1 question");
  await page.getByRole("link", { name: "Agent task · refine" }).click();
  await expect(page.getByRole("heading", { name: "Agent task · Refine" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^AI-3: / }).first()).toBeVisible();
  await expect(page).toHaveScreenshot("agent-task-page.png");
});

/** AI-85: the epic's stories in the panel, on the OPS epic AI-86 seeds (OPS-5). */
test("what's new: status, then changes by day, one opened", async ({ page }) => {
  // AI-385: with the handover the page is taller than 800 px; a full-page capture past the
  // viewport closed the opened row in CI, so the viewport holds the whole page.
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ops/whats-new", "Backups now land in a second region");
  await expect(page.getByRole("region", { name: "Next up" })).toBeVisible();
  // The row's start: its centre can be the PR link, which leaves the page.
  await page.getByText("Backups now land in a second region").click({ position: { x: 8, y: 8 } });
  await expect(page.getByText("A nightly job copies each snapshot")).toBeVisible();
  await expect(page).toHaveScreenshot("whats-new.png", { fullPage: true });
});

test("epic panel: its milestone and status (AI-311)", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ops/t/OPS-5", "M2: Backups · Parked");
  await page.getByRole("region", { name: "Milestone" }).scrollIntoViewIfNeeded();
  await expect(page).toHaveScreenshot("epic-milestone.png");
});

test("story panel for an epic", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ops/t/OPS-5", "1 of 3 done");
  // AI-336: on a 1280×800 screen the epic's tickets, progress and milestone show unscrolled.
  const panel = page.getByRole("dialog", { name: /^OPS-5: / });
  await expect(panel.getByRole("region", { name: "Tickets" })).toBeInViewport();
  await expect(panel.getByLabel("Epic progress")).toBeInViewport();
  await expect(panel.getByRole("region", { name: "Milestone" })).toBeInViewport();
  await expect(page).toHaveScreenshot("story-panel-epic.png");
});

/** AI-282: M9: the rail's Routing section: worker, tier and route with the layer that set each. */
test("ticket panel routing layers", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/t/AI-1", "Picking a project should feel like picking a tenant.");
  // AI-336: routing sits in the collapsed How it runs group.
  await page.getByText("How it runs").click();
  const routing = page.getByRole("region", { name: "Routing" });
  await expect(routing.getByText("Route", { exact: true })).toBeVisible();
  await routing.scrollIntoViewIfNeeded();
  await expect(routing).toHaveScreenshot("ticket-routing.png");
});

/** M4.12: AI's settings with the Changes list (its own section since AI-372): a reverted flip and the revert, logged too. */
test("project settings with changes", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/settings#changes", "AI: Andy Intelligence settings");
  await expect(page.getByText("Revert of change-flip", { exact: false })).toBeVisible();
  await expect(page).toHaveScreenshot("project-settings-changes.png", { fullPage: true });
});

/** AI-387: the Defaults section: worker, executor, deploy kind and environments, each option described. */
test("project settings defaults", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/settings#defaults", "AI: Andy Intelligence settings");
  await expect(page.getByRole("radiogroup", { name: "Environments" })).toBeVisible();
  await expect(page).toHaveScreenshot("project-settings-defaults.png", { fullPage: true });
});

/** AI-393: Settings → Logo with AI's uploaded mark, Replace and Remove. */
test("project settings logo", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
  await open(page, "/p/ai/settings#logo", "AI: Andy Intelligence settings");
  await expect(page.getByRole("img", { name: "Andy Intelligence logo" })).toBeVisible();
  await expect(page).toHaveScreenshot("project-settings-logo.png", { fullPage: true });
});
