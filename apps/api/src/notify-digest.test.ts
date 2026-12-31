import type { Question, Ticket } from "@andy/contracts";
import { CHECK_LINE, needsYouWeek } from "@andy/domain";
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
        { id: "ai", key: "AI" },
        { id: "medi", key: "MEDI" },
        { id: "old", key: "OLD", archived: true },
      ],
    },
    needsYou: async () => ({ questions: [question], tickets: [ticket()] }),
    breakdowns: async () => [],
    merges: async () => ({ merges: [] }),
    alerts: async () => ({ groups: [] }),
    ...over,
  };
}

describe("readDigestItems", () => {
  it("GivenATicketQuestion_WhenRead_ThenLinkedToWhereItIsAnswered", async () => {
    const items = await readDigestItems(sources(), APP);
    expect(items).toEqual([
      {
        kind: "ticket",
        project: "AI",
        label: "AI-1: Board",
        line: "Question: Which board?",
        link: `${APP}/p/ai/t/AI-1?chat=1`,
        group: "decide",
        rowId: expect.any(String),
      },
    ]);
  });

  // AI-1058: one platform change failing in two projects is one item, a line per project.
  it("GivenOneRolloutFailingInTwoProjects_WhenRead_ThenOneItemNamesEachProject", async () => {
    const title = "Platform GitHub settings not applied";
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({
          questions: [],
          tickets: [
            ticket({ title, rank: "a", stage: "ready" }),
            ticket({
              id: "t2",
              projectId: "medi",
              key: "MEDI-4",
              title,
              rank: "b",
              stage: "ready",
            }),
          ],
        }),
      }),
      APP,
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "ticket",
      label: title,
      line: "2 projects need you for this platform change",
      link: `${APP}/all/inbox?item=t1`,
    });
    expect(items[0]?.details?.map((d) => d.split(":")[0])).toEqual(["AI AI-1", "MEDI MEDI-4"]);
  });

  // AI-1511: a project's hand checks are one item; one that blocks a ticket is its own.
  it("GivenHandChecksInOneProject_WhenRead_ThenOneItemListsEachAndABlockingOneIsItsOwn", async () => {
    const check = (n: number) =>
      ticket({
        id: `t${n}`,
        key: `AI-${n}`,
        title: `Try ${n}`,
        body: CHECK_LINE,
        rank: String(n),
        stage: "ready",
        needsYouReason: { kind: "system", cause: "todo", note: "n", at: "2026-12-31T00:00:00Z" },
      });
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({
          questions: [],
          tickets: [check(1), check(2), check(3)],
          waitingBehind: { t2: [{ ticketId: "w", projectId: "ai" }] },
        }),
      }),
      APP,
    );
    expect(items.map((i) => i.label)).toEqual(["2 things to try", "AI-2: Try 2"]);
    expect(items[0]).toMatchObject({
      kind: "ticket",
      project: "AI",
      group: "act",
      details: ["AI-1: Try 1", "AI-3: Try 3"],
      link: `${APP}/all/inbox?item=t1`,
    });
  });

  it("GivenMoreHandChecksThanASectionNames_WhenRead_ThenTheRestAreCounted", async () => {
    const tickets = Array.from({ length: 27 }, (_, n) =>
      ticket({
        id: `t${n}`,
        rank: String(n).padStart(2, "0"),
        stage: "ready",
        body: CHECK_LINE,
        needsYouReason: { kind: "system", cause: "todo", note: "n", at: "2026-12-31T00:00:00Z" },
      }),
    );
    const needsYou = async () => ({ questions: [], tickets });
    const [item] = await readDigestItems(sources({ needsYou }), APP);
    expect(item?.label).toBe("27 things to try");
    expect(item?.details).toHaveLength(26);
    expect(item?.details?.at(-1)).toBe("and 2 more");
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

  it("GivenTwoPrsWaiting_WhenRead_ThenOneItemSaysHowManyAndLinksToTheMergeGroup", async () => {
    const merge = (n: number) => ({
      projectId: "ai",
      ticketKey: `AI-${n}`,
      ticketTitle: `Merge ${n}`,
      prNumber: n,
      prUrl: `https://github.com/o/r/pull/${n}`,
      mergeMode: null,
      reasons: [],
      note: null,
      queue: null,
      evidence: null,
      protectedFiles: [],
    });
    const read = (n: number) =>
      readDigestItems(
        sources({
          needsYou: async () => ({ questions: [], tickets: [] }),
          merges: async () => ({ merges: Array.from({ length: n }, (_, i) => merge(i + 1)) }),
        }),
        APP,
      );
    const two = await read(2);
    expect(two[0]).toMatchObject({
      kind: "merge",
      label: "2 PRs wait for your merge",
      link: `${APP}/all/inbox#needs-you-merge`,
    });
    expect(two).toHaveLength(3);
    expect(await read(1)).toHaveLength(1);
  });

  it("GivenEveryOtherKind_WhenRead_ThenEachLinksToItsPage", async () => {
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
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
              protectedFiles: [],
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
      ["breakdown", `${APP}/p/ai/t/AI-9?chat=1`],
      ["merge", `${APP}/p/ai/t/AI-5?chat=1`],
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

  it("GivenASummaryWithGrowthLines_WhenRead_ThenTheyAndTheCostReplaceTheRawChanges", async () => {
    // AI-1361: the summary's own lines lead; the raw week list is the fallback for older ones.
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [], tickets: [] }),
        summaries: async () => [
          {
            projectId: "ai",
            projectKey: "AI",
            summary: {
              week: "2026-12-07",
              health: "good",
              headline: "All clear.",
              product: [
                {
                  text: "You can export a board.",
                  links: [{ prNumber: 7, href: "https://github.com/o/r/pull/7", ticketKey: null }],
                },
              ],
              architecture: [],
              cost: { weekMicroUsd: 250_000, month: "2026-12", monthMicroUsd: 1_000_000 },
            } as never,
          },
        ],
        weekChanges: async () => ({ product: [changeEntry(1)], tech: [], drift: [] }),
      }),
      APP,
    );
    expect(items.find((i) => i.kind === "summary")?.extra).toEqual([
      "What you can do now",
      "- You can export a board. (PR #7)",
      "Model calls: $0.25 this week so far, $1.00 in 2026-12 so far",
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

  // AI-794: each project's What changed of the last 24 hours is one news item.
  it("GivenProjectsWithAndWithoutChanges_WhenRead_ThenOnlyChangedOnesGetAnItemCappedAtThree", async () => {
    const dayChanges = vi.fn(async (id: string) =>
      id === "ai"
        ? { product: [1, 2, 3, 4].map(changeEntry), tech: [], drift: [] }
        : { product: [], tech: [], drift: [] },
    );
    const items = await readDigestItems(
      sources({ needsYou: async () => ({ questions: [], tickets: [] }), dayChanges }),
      APP,
    );
    const changed = items.filter((i) => i.kind === "changes");
    expect(changed).toHaveLength(1);
    expect(changed[0]?.project).toBe("AI");
    expect(changed[0]?.extra).toEqual([
      "Product changes (4)",
      "- Feature: Change 1 · PR #1",
      "- Feature: Change 2 · PR #2",
      "- Feature: Change 3 · PR #3",
      "- and 1 more",
      "Tech changes (0)",
    ]);
    expect(dayChanges).not.toHaveBeenCalledWith("old");
  });

  it("GivenOneProjectsChangesReadFails_WhenRead_ThenItIsLeftOutAndTheRestStay", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const items = await readDigestItems(
      sources({
        dayChanges: async (id) => {
          if (id === "ai") throw new Error("store down");
          return { product: [changeEntry(1)], tech: [], drift: [] };
        },
      }),
      APP,
    );
    expect(items.filter((i) => i.kind === "changes").map((i) => i.project)).toEqual(["MEDI"]);
    expect(items.some((i) => i.kind === "ticket")).toBe(true);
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
    expect(items.map((i) => i.kind)).toEqual(["ticket"]);
    vi.restoreAllMocks();
  });

  it("GivenAStaleTicket_WhenRead_ThenLeftOut", async () => {
    const items = await readDigestItems(
      sources({
        needsYou: async () => ({ questions: [question], tickets: [ticket({ stage: "done" })] }),
      }),
      APP,
    );
    expect(items.map((i) => i.kind)).toEqual([]);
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
