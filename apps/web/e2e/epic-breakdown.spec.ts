import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import {
  Question,
  Run,
  type EpicBreakdown,
  type EpicDraftStatus,
  type EpicDraftStreamEvent,
  type WaitingEpicBreakdown,
} from "@andy/contracts";
import { DEFAULT_ROUTE } from "@andy/domain";
import { expectPageFits, expectTouchTargets } from "./phone";
import { expectShellLoaded } from "./shell";

/**
 * AI-383: epic breakdowns. The seed's OPS-5 has no breakdown and a parked milestone, so the
 * stored epic panel images show "Draft tickets" disabled with its reason. Here its reads are
 * rewritten (the shared fake API's seed must not change): a plan-epic task drafting, a waiting
 * draft on the panel, and the inbox's "Epic breakdowns" section, at 1280 and 390 px.
 */

const AT = "2026-11-04T14:50:00.000Z";
const EPIC_ID = "00000000-0000-4000-8000-000000000005";

const breakdown: EpicBreakdown = {
  projectId: "ops",
  epicId: EPIC_ID,
  status: "proposed",
  proposal: {
    overview: {
      what: "Backups are proven to restore, failures page on-call, and a copy lives in a second region.",
      why: "A backup nobody has restored is a guess; this milestone's outcome depends on a tested restore.",
      how: "Drill a restore first, alert on failures using the drill's check, then add the cross-region copy.",
    },
    summary:
      "Prove a restore first, then alert on failures, then copy backups to a second region. Three tickets; the alert waits on the drill so it can reuse its check.",
    tickets: [
      {
        title: "Monthly restore drill",
        type: "chore",
        size: "S",
        sizeReason: "One scheduled job and a log line.",
        body: "Restore last night's snapshot into a scratch database each month and record how long it took.",
        acceptanceCriteria: ["A restore runs on the first of each month", "Its duration is logged"],
        touches: ["infra/backup", "ops/runbooks/restore.md"],
        blockedBy: [],
      },
      {
        title: "Alert when a backup fails",
        type: "feature",
        size: "M",
        sizeReason: "A new alert rule plus its runbook.",
        body: "Page the on-call channel when a nightly backup or the restore drill fails.",
        acceptanceCriteria: ["A failed backup alerts within 15 minutes"],
        touches: ["infra/alerts"],
        blockedBy: [0],
      },
      {
        title: "Copy backups to a second region",
        type: "chore",
        size: "M",
        sizeReason: "Bucket replication and its IAM.",
        body: "Replicate the backup bucket to a second region.",
        acceptanceCriteria: ["Each snapshot exists in both regions"],
        touches: ["infra/backup"],
        blockedBy: [],
      },
    ],
    questions: [],
  },
  proposedBy: "agent",
  proposedAt: AT,
  decidedBy: null,
  decidedAt: null,
  reason: null,
  ticketIds: [],
  questionIds: [],
  approvalLeaseUntil: null,
  approvalQueuedAt: null,
  toUpNext: false,
  splitKept: null,
  splitEpicIds: [],
  updatedAt: AT,
};

const drafting = Run.parse({
  id: "00000000-0000-4000-8000-0000000000aa",
  projectId: "ops",
  ticketId: EPIC_ID,
  step: "plan-epic",
  route: DEFAULT_ROUTE,
  tier: "strong",
  status: "running",
  startedAt: AT,
  endedAt: null,
  tokensIn: null,
  tokensOut: null,
  costUsd: null,
  costIsEstimate: false,
  quotaSnapshot: null,
  links: {},
  outcome: null,
  wouldAutoMerge: null,
  createdAt: AT,
});

const waiting: WaitingEpicBreakdown[] = [
  {
    projectId: "ops",
    projectKey: "OPS",
    epicId: EPIC_ID,
    epicKey: "OPS-5",
    epicTitle: "Backups you can trust",
    breakdown,
  },
];

/**
 * AI-526: the same draft asking two questions, one on the whole epic (required) and one naming
 * ticket 2, as the drafter writes them; the epic's questions read returns both, open.
 */
const askedLines = [
  "Copy to a second region now?",
  "Page on-call or email (ticket 2 Alert when a backup fails)?",
];
const asking: EpicBreakdown = {
  ...breakdown,
  proposal: {
    ...breakdown.proposal,
    questions: askedLines.map((question, i) => ({
      question,
      required: i === 0,
      context: "Changes the alert and the cost.",
      options: [
        { label: "Yes", consequence: "More cover." },
        { label: "No", consequence: "Smaller." },
      ],
      recommendation: { answer: "No", reason: "Smaller first." },
    })),
  },
  questionIds: ["00000000-0000-4000-8000-0000000000q1", "00000000-0000-4000-8000-0000000000q2"],
};
const askedQuestions = askedLines.map((text, i) =>
  Question.parse({
    id: asking.questionIds[i],
    projectId: "ops",
    ticketId: EPIC_ID,
    text,
    options: ["Yes", "No"],
    suggestedAnswer: "No",
    assumptions: [],
    urgency: "low",
    status: "open",
    answer: null,
    answeredVia: null,
    createdAt: AT,
    answeredAt: null,
    choices: [
      { label: "Yes", consequence: "More cover." },
      { label: "No", consequence: "Smaller." },
    ],
    recommendation: { answer: "No", reason: "Smaller first." },
  }),
);

async function withQuestions(page: Page) {
  await page.route("**/api/projects/ops/tickets/*/questions", (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: askedQuestions }) : route.fallback(),
  );
}

/** OPS-5's milestone reads as approved, so the panel is the one a breakdown can run on. */
async function approveMilestone(page: Page) {
  await page.route("**/api/projects/ops/milestones", async (route) => {
    // A draft refetches every query when it ends; a refetch still in flight when the test ends
    // finds its response disposed, which is teardown, not a failure.
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { status: string }[];
      await route.fulfill({ response, json: body.map((m) => ({ ...m, status: "approved" })) });
    } catch (err) {
      if (!page.isClosed() && !String(err).includes("disposed")) throw err;
    }
  });
}

async function withBreakdown(
  page: Page,
  value: EpicBreakdown | null | (() => EpicBreakdown | null),
  direct: EpicDraftStatus = { on: true },
) {
  await page.route("**/api/projects/ops/tickets/*/breakdown", (route) =>
    route.fulfill({
      json: { breakdown: typeof value === "function" ? value() : value, direct },
    }),
  );
}

/** A streamed draft's body: the reply in two pieces, then the result. */
const sse = (events: EpicDraftStreamEvent[]) =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

async function openPanel(page: Page) {
  await page.goto("/p/ops/t/OPS-5");
  const panel = page.getByRole("dialog", { name: /^OPS-5: / });
  const section = panel.getByRole("region", { name: "Breakdown" });
  await expect(section).toBeVisible();
  await expectShellLoaded(page);
  return section;
}

test.describe("desktop", () => {
  test("epic panel: a plan-epic task drafting", async ({ page }) => {
    await approveMilestone(page);
    await withBreakdown(page, null);
    await page.route("**/api/projects/ops/tickets/*/runs", (route) =>
      route.fulfill({ json: [drafting] }),
    );
    const section = await openPanel(page);
    await expect(section.getByRole("link", { name: "Agent task · plan-epic" })).toBeVisible();
    // Nothing waits on Andy: the outcome reads first.
    const outcome = await page.getByRole("region", { name: "Outcome" }).boundingBox();
    expect((await section.boundingBox())!.y).toBeGreaterThan(outcome!.y);
    await expect(page).toShowScreen("epic-breakdown-drafting.png");
  });

  test("epic panel: a draft waiting for Andy", async ({ page }) => {
    await approveMilestone(page);
    await withBreakdown(page, breakdown);
    const section = await openPanel(page);
    await expect(section.getByRole("button", { name: "Approve: create 3 tickets" })).toBeVisible();
    // AI-636: the overview leads; drafted tickets are rows that open to their details.
    await expect(section.getByRole("region", { name: "Overview" })).toBeVisible();
    const first = section.getByRole("listitem", { name: "1. Monthly restore drill" });
    await expect(first.getByText("A restore runs on the first of each month")).toBeHidden();
    await first.getByRole("button").first().click();
    await expect(first.getByText("A restore runs on the first of each month")).toBeVisible();
    await first.getByRole("button").first().click();
    // AI-534: a waiting breakdown leads the panel, above the outcome and description.
    const outcome = await page.getByRole("region", { name: "Outcome" }).boundingBox();
    expect((await section.boundingBox())!.y).toBeLessThan(outcome!.y);
    await expect(section).toShowScreen("epic-breakdown-waiting.png");
  });

  test("epic panel: Send back redrafts at once, with progress, and the new draft lands in place", async ({
    page,
  }) => {
    await approveMilestone(page);
    let current: EpicBreakdown = breakdown;
    await withBreakdown(page, () => current);
    await page.route("**/api/projects/ops/tickets/*/breakdown/decision", async (route) => {
      current = { ...breakdown, status: "rejected", reason: "Drop the second region" };
      await route.fulfill({ json: { breakdown: current, tickets: [] } });
    });
    // AI-546: a decision kicks an auto-plan pass; nothing is due here.
    await page.route("**/api/projects/ops/auto-plan", (route) =>
      route.fulfill({ json: { started: [], failed: [], held: 0 } }),
    );
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const redrafted: EpicBreakdown = {
      ...breakdown,
      proposedBy: "user:andy",
      proposal: { ...breakdown.proposal, tickets: breakdown.proposal.tickets.slice(0, 2) },
    };
    await page.route("**/api/projects/ops/tickets/*/breakdown/draft", async (route) => {
      await held;
      current = redrafted;
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sse([
          { type: "text", text: "Dropped the second region." },
          { type: "result", result: { kind: "done", breakdown: redrafted, reply: "Dropped." } },
        ]),
      });
    });
    const section = await openPanel(page);

    await section.getByLabel("Note for the next draft").fill("Drop the second region");
    await section.getByRole("button", { name: "Send back" }).click();

    // No dead end: the panel says Claude is drafting while the turn runs.
    await expect(section.getByText("Claude is drafting this epic's tickets")).toBeVisible();
    release();
    await expect(section.getByRole("button", { name: "Approve: create 2 tickets" })).toBeVisible();
    await expect(section.getByText("Claude is drafting this epic's tickets")).toBeHidden();
  });

  test("epic panel: a failed direct draft says why and offers Try again", async ({ page }) => {
    await approveMilestone(page);
    await withBreakdown(page, null);
    await page.route("**/api/projects/ops/tickets/*/breakdown/draft", (route) =>
      route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sse([
          { type: "result", result: { kind: "failed", reason: "the spend cap is reached" } },
        ]),
      }),
    );
    const section = await openPanel(page);

    await section.getByRole("button", { name: "Draft tickets" }).click();

    await expect(section.getByRole("alert")).toContainText(
      "Couldn't draft: the spend cap is reached",
    );
    await expect(section.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("epic panel: with chat off, Draft tickets says an agent task drafts and why", async ({
    page,
  }) => {
    await approveMilestone(page);
    await withBreakdown(page, null, { on: false, reason: "the Claude API key is not set" });
    const section = await openPanel(page);
    await expect(
      section.getByText(/An agent task drafts .*the Claude API key is not set/),
    ).toBeVisible();
  });

  test("epic panel: each question sits on the drafted ticket it changes", async ({ page }) => {
    await approveMilestone(page);
    await withBreakdown(page, asking);
    await withQuestions(page);
    const section = await openPanel(page);
    const overview = section.getByRole("region", { name: "Question progress" });
    await expect(overview.getByText("0 of 2 questions answered")).toBeVisible();
    await expect(overview.getByText("1 required waits")).toBeVisible();
    // Shown once each: on its ticket or the whole epic, not again in the panel's open questions.
    const onTicket = section
      .getByRole("listitem", { name: "2. Alert when a backup fails" })
      .getByRole("group", { name: "Questions on 2. Alert when a backup fails" });
    await expect(
      onTicket.getByRole("article", { name: `Question: ${askedLines[1]}` }),
    ).toBeVisible();
    await expect(
      section
        .getByRole("region", { name: "Questions about the whole epic" })
        .getByRole("article", { name: `Question: ${askedLines[0]}` }),
    ).toBeVisible();
    for (const line of askedLines)
      await expect(page.getByRole("article", { name: `Question: ${line}` })).toHaveCount(1);
    await expect(page.getByText("on the drafted tickets wait for you.")).toBeVisible();
    // The jump list lands on the question.
    await overview.getByRole("link", { name: new RegExp("Page on-call") }).click();
    await expect(page.locator(`#bq-${asking.questionIds[1]}`)).toBeFocused();
    await expect(section).toShowScreen("epic-breakdown-questions.png");
  });

  test("inbox: an epic breakdown waiting", async ({ page }) => {
    // AI-535: one row per epic; picking it settles the breakdown in the detail pane.
    await page.route("**/api/epic-breakdowns/waiting", (route) => route.fulfill({ json: waiting }));
    await approveMilestone(page);
    await withBreakdown(page, breakdown);
    await page.goto("/p/ops/inbox");
    const section = page.getByRole("region", { name: "Answer and approve" });
    const row = section.getByRole("button", { name: "OPS-5: Backups you can trust" });
    await expect(row.getByText(/^3 tickets drafted/)).toBeVisible();
    await expect(page.getByText("Delete the old bucket too?").first()).toBeVisible();
    await row.click();
    const detail = page.getByRole("article", { name: "OPS-5: Backups you can trust" });
    await expect(detail.getByRole("button", { name: /^Approve/ })).toBeVisible();
    await expect(page).toHaveURL(/\/p\/ops\/inbox/);
    await expectShellLoaded(page);
    await expect(page).toShowScreen("inbox-epic-breakdowns.png");
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("phone epic panel: a draft waiting for Andy", async ({ page }) => {
    await approveMilestone(page);
    await withBreakdown(page, breakdown);
    const section = await openPanel(page);
    await expect(section.getByRole("button", { name: "Send back" })).toBeVisible();
    await expectPageFits(page);
    await expectTouchTargets(section);
    await expect(section).toShowScreen("phone-epic-breakdown-waiting.png");
  });

  test("phone epic panel: questions on their drafted tickets", async ({ page }) => {
    await approveMilestone(page);
    await withBreakdown(page, asking);
    await withQuestions(page);
    const section = await openPanel(page);
    await expect(
      section.getByRole("group", { name: "Questions on 2. Alert when a backup fails" }),
    ).toBeVisible();
    await expectPageFits(page);
    await expectTouchTargets(section);
  });

  test("phone inbox: an epic breakdown waiting", async ({ page }) => {
    await page.route("**/api/epic-breakdowns/waiting", (route) => route.fulfill({ json: waiting }));
    await approveMilestone(page);
    await withBreakdown(page, breakdown);
    await page.goto("/p/ops/inbox");
    // The phone shows one decision at a time: with no merge waiting, the epic's comes first.
    const detail = page.getByRole("article", { name: "OPS-5: Backups you can trust" });
    await expect(detail.getByRole("button", { name: /^Approve/ })).toBeVisible();
    await expectPageFits(page);
    await expectTouchTargets(detail);
    await page.addStyleTag({ content: "nav[aria-label=Main] { display: none !important; }" });
    await expect(page.locator("main section").first()).toShowScreen(
      "phone-inbox-epic-breakdowns.png",
    );
  });
});
