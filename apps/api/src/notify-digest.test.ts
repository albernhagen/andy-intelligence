import type { Question, Ticket } from "@andy/contracts";
import { needsYouWeek } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { readDigestItems, type DigestSources } from "./notify-digest";

/** AI-558: what the daily digest lists, and where each line links. */

const APP = "https://ai.example.test";

const ticket = (over: Partial<Ticket> = {}) =>
  ({
    id: "t1",
    projectId: "ai",
    key: "AI-1",
    title: "Board",
    stage: "backlog",
    archived: false,
    needsAttention: true,
    needsYouReason: null,
    ...over,
  }) as unknown as Ticket;

const question = {
  id: "q1",
  projectId: "ai",
  ticketId: "t1",
  text: "Which board?",
  status: "open",
  urgency: "normal",
  createdAt: "2026-12-05T00:00:00Z",
} as unknown as Question;

function sources(over: Partial<DigestSources> = {}): DigestSources {
  return {
    tracker: {
      listProjects: async () => [
        {
          id: "ai",
          key: "AI",
          briefDraft: null,
        },
        {
          id: "medi",
          key: "MEDI",
          briefDraft: {
            output: { questions: [{ required: true }, { required: false }, { required: true }] },
            answers: [{ question: 0 }],
          },
        },
        { id: "old", key: "OLD", archived: true, briefDraft: null },
      ],
    },
    needsYou: async () => ({ questions: [question], tickets: [ticket()] }),
    plans: async () => [],
    breakdowns: async () => [],
    interviews: async () => [],
    merges: async () => ({ merges: [] }),
    alerts: async () => ({ groups: [] }),
    ...over,
  };
}

describe("readDigestItems", () => {
  it("GivenABriefDraftWithOpenQuestionsAndATicketQuestion_WhenRead_ThenBothLinkedToWhereTheyAreAnswered", async () => {
    const items = await readDigestItems(sources(), APP);
    expect(items).toEqual([
      {
        kind: "brief",
        project: "MEDI",
        label: "Brief draft",
        line: "2 open questions (1 required) to answer",
        link: `${APP}/p/medi/brief`,
      },
      {
        kind: "ticket",
        project: "AI",
        label: "AI-1: Board",
        line: "Question: Which board?",
        link: `${APP}/p/ai/t/AI-1`,
        group: "decide",
      },
    ]);
  });

  // AI-721: each project's Autopilot choices, linked to the item and to Undo; a failing log
  // leaves only that project out.
  it("GivenAutopilotChoices_WhenRead_ThenEachIsNewsWithItsUndoAndAFailingLogIsLeftOut", async () => {
    const entry = {
      actionId: "a1",
      kind: "move_to_done" as const,
      what: "Moved to Done",
      subject: "AI-7: Stuck one",
      reason: "It sat in Verifying.",
      at: "2026-12-10T10:00:00.000Z",
      undone: false,
      href: "/p/ai/t/AI-7",
      undoHref: "/p/ai/settings#automation",
      pullRequestUrl: null,
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
        autopilot: async (projectId) => {
          if (projectId === "medi") throw new Error("down");
          return projectId === "ai" ? [entry, { ...entry, actionId: "a2", undone: true }] : [];
        },
      }),
      APP,
    );
    log.mockRestore();
    expect(items.filter((i) => i.kind === "autopilot")).toEqual([
      {
        kind: "autopilot",
        project: "AI",
        label: "Moved to Done: AI-7: Stuck one",
        line: "It sat in Verifying.",
        link: `${APP}/p/ai/t/AI-7`,
        undo: `${APP}/p/ai/settings#automation`,
      },
      {
        kind: "autopilot",
        project: "AI",
        label: "Moved to Done: AI-7: Stuck one",
        line: "It sat in Verifying. (you undid it)",
        link: `${APP}/p/ai/t/AI-7`,
      },
    ]);
  });

  it("GivenEveryOtherKind_WhenRead_ThenEachLinksToItsPage", async () => {
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
        plans: async () => [{ projectId: "ai", key: "AI", name: "AI", plan: {} as never }],
        interviews: async () => [
          {
            projectId: "ai",
            projectKey: "AI",
            milestoneId: "m1",
            milestoneName: "M1",
            open: 3,
            requiredOpen: 0,
            draftedAt: "2026-12-01T00:00:00.000Z",
            epics: 2,
            answered: 0,
          },
        ],
        breakdowns: async () => [
          {
            projectId: "ai",
            projectKey: "AI",
            epicId: "e1",
            epicKey: "AI-9",
            epicTitle: "Epic",
            breakdown: { proposal: { tickets: [{}, {}], questions: [{}] } } as never,
          },
        ],
        merges: async () => ({
          merges: [
            {
              projectId: "ai",
              ticketKey: "AI-5",
              ticketTitle: "Merge me",
              prNumber: 12,
              prUrl: "https://github.com/o/r/pull/12",
              mergeMode: null,
              reasons: [],
              note: null,
              queue: null,
              evidence: null,
            },
          ],
        }),
        alerts: async () => ({
          groups: [
            {
              projectId: "ai",
              repo: "o/r",
              packageName: "left-pad",
              headline: "1 high alert",
              nextStep: "Bump to 2.0.0",
            } as never,
          ],
        }),
      }),
      APP,
    );
    expect(items.map((i) => [i.kind, i.link])).toEqual([
      ["brief", `${APP}/p/medi/brief`],
      ["plan", `${APP}/p/ai/settings`],
      ["interview", `${APP}/p/ai/m/m1`],
      ["breakdown", `${APP}/p/ai/t/AI-9`],
      ["merge", `${APP}/p/ai/t/AI-5`],
      ["alert", `${APP}/p/ai/inbox`],
    ]);
    expect(items.find((i) => i.kind === "breakdown")?.line).toBe(
      "Breakdown waiting: 2 drafted tickets, 1 question to approve or send back",
    );
  });

  it("GivenAWeeklySummaryNoDigestNamed_WhenRead_ThenOneLineLinkingTheSummary", async () => {
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
        summaries: async () => [
          {
            projectId: "ai",
            projectKey: "AI",
            summary: {
              week: "2026-12-07",
              health: "watch",
              headline: "One high finding.",
            } as never,
          },
        ],
      }),
      APP,
    );
    const summary = items.filter((i) => i.kind === "summary");
    expect(summary).toEqual([
      {
        kind: "summary",
        project: "AI",
        label: "Week of 2026-12-07, health: watch",
        line: "One high finding.",
        link: `${APP}/p/ai/reviews#summary`,
        summary: { projectId: "ai", week: "2026-12-07" },
      },
    ]);
  });

  // AI-784: the summary carries the week's product and tech changes.
  const weekSummary = async () => [
    {
      projectId: "ai",
      projectKey: "AI",
      summary: { week: "2026-12-07", health: "watch", headline: "One high finding." } as never,
    },
  ];
  const changeEntry = (n: number) => ({
    kind: "feature" as const,
    page: "product" as const,
    sectionId: "product.features" as const,
    text: `Change ${n}`,
    detail: null,
    paths: ["docs/features/a.md"],
    prNumber: n,
    prUrl: `https://github.com/o/r/pull/${n}`,
    ticketKey: null,
    mergedAt: "2026-12-10T00:00:00.000Z",
  });

  it("GivenAWeekOfChanges_WhenRead_ThenTheSummaryCarriesThemThreeOfEach", async () => {
    const weekChanges = vi.fn(async () => ({
      product: [1, 2, 3, 4].map(changeEntry),
      tech: [],
      drift: [],
    }));
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
        summaries: weekSummary,
        weekChanges,
      }),
      APP,
    );
    expect(weekChanges).toHaveBeenCalledWith("ai");
    expect(items.find((i) => i.kind === "summary")?.extra).toEqual([
      "Product changes (4)",
      "- Feature: Change 1 · PR #1",
      "- Feature: Change 2 · PR #2",
      "- Feature: Change 3 · PR #3",
      "- and 1 more",
      "Tech changes (0)",
    ]);
  });

  it("GivenTheWeekChangesReadFails_WhenRead_ThenTheSummaryStillListsWithoutThem", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
        summaries: weekSummary,
        weekChanges: async () => {
          throw new Error("store down");
        },
      }),
      APP,
    );
    const summary = items.find((i) => i.kind === "summary");
    expect(summary?.line).toBe("One high finding.");
    expect(summary).not.toHaveProperty("extra");
    vi.restoreAllMocks();
  });

  it("GivenOneSourceFails_WhenRead_ThenTheRestStillList", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const items = await readDigestItems(
      sources({
        merges: async () => {
          throw new Error("github down");
        },
      }),
      APP,
    );
    expect(items.map((i) => i.kind)).toEqual(["brief", "ticket"]);
    vi.restoreAllMocks();
  });

  it("GivenAStaleTicket_WhenRead_ThenLeftOut", async () => {
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [question], tickets: [ticket({ stage: "done" })] }),
      }),
      APP,
    );
    expect(items.map((i) => i.kind)).toEqual(["brief"]);
  });

  // AI-864: on the report day, each project's weekly Needs-you report, the same counts MCP
  // `digest` returns (both read `NeedsYouWeekly.report`); a failing read leaves that project out.
  it("GivenWeeklyReports_WhenRead_ThenEachProjectsCountsAndSwitchAreNews", async () => {
    const week = needsYouWeek({
      projectId: "ai",
      projectKey: "AI",
      autopilot: false,
      raises: [
        { ticketId: "t1", cause: "verify_cap", at: "2026-12-13T00:00:00.000Z", rule: true },
        { ticketId: "t2", cause: "merge_hold", at: "2026-12-05T00:00:00.000Z", rule: false },
      ],
      actions: [],
      now: new Date("2026-12-14T12:00:00.000Z"),
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
        needsYouWeek: async (projectId) => {
          if (projectId === "medi") throw new Error("down");
          return week;
        },
      }),
      APP,
    );
    log.mockRestore();
    expect(items.filter((i) => i.kind === "needs-you-week")).toEqual([
      {
        kind: "needs-you-week",
        project: "AI",
        label: "1 Needs-you row this week, 1 last week",
        line: "Settled by Autopilot 0, would be settled 1, needs Andy 0. Autopilot is off.",
        details: [
          "Post-deploy checks ended without a verdict: 1 (settled 0, would be settled 1, needs Andy 0)",
        ],
        link: `${APP}/p/ai/inbox`,
      },
    ]);
  });
});
