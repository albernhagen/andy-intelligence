import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SectionProposalRow,
  CriticalBlocker,
  DependencyAlert,
  Question,
  SystemReviewAlert,
  Ticket,
  WaitingMerge,
} from "@andy/contracts";
import { CHECK_LINE, groupDependencyAlerts, inboxCards } from "@andy/domain";
import { InboxPage } from "./InboxPage";

const base = {
  projectId: "ai",
  type: "chore",
  body: "Why",
  acceptanceCriteria: ["Done when it works"],
  size: "S",
  sizeReason: "small",
  archived: false,
  upNextRank: null,
};
const tickets = [
  {
    ...base,
    id: "b",
    key: "AI-2",
    title: "Other backlog",
    stage: "backlog",
    size: null,
    rank: "1",
  },
  { ...base, id: "a", key: "AI-1", title: "Near ready", stage: "backlog", rank: "2" },
  { ...base, id: "c", key: "AI-3", title: "Finished", stage: "done", rank: "3" },
] as Ticket[];
const questions = tickets.map(
  (t) =>
    ({
      id: `q-${t.id}`,
      ticketId: t.id,
      projectId: "ai",
      urgency: "normal",
      createdAt: "x",
    }) as Question,
);
const merge = (projectId: string, ticketKey: string): WaitingMerge => ({
  projectId,
  ticketKey,
  ticketTitle: `${ticketKey} title`,
  prNumber: 9,
  prUrl: "https://github.com/albernhagen/andy-intelligence/pull/9",
  mergeMode: "all-clean",
  reasons: ["kept_path", "mode_manual"],
  note: { whatChanged: "Lanes show.", howItWorks: "One read.", needsYou: null },
  queue: null,
  evidence: null,
  protectedFiles: [],
});
const alert = (projectId: string, number: number): DependencyAlert => ({
  projectId,
  repo: `albernhagen/${projectId}`,
  number,
  url: `https://github.com/albernhagen/${projectId}/security/dependabot/${number}`,
  severity: "critical",
  packageName: "undici",
  ecosystem: "npm",
  manifestPath: "pnpm-lock.yaml",
  advisoryId: "GHSA-aaaa-bbbb-cccc",
  cveId: null,
  summary: "Request smuggling",
  patchedVersion: "7.1.2",
  headline: "Critical security alert on undici: Request smuggling",
  nextStep: "Merge Dependabot's security update PR for undici, or bump it to 7.1.2 or later.",
});
const reviewAlert = (projectId: string): SystemReviewAlert => ({
  id: `review:${projectId}:architecture:failed`,
  projectId,
  projectKey: projectId.toUpperCase(),
  type: "architecture",
  kind: "failed",
  headline: "Architecture review failed",
  reason: "Its weekly task failed on 2026-12-08: turn cap reached",
  nextStep: "Read the task's log, fix what it names, then press Run now.",
  href: `/p/${projectId}/reviews#review-architecture`,
  runNow: true,
  start: null,
  failedRunId: "run-9",
  since: "2026-12-08T10:00:00.000Z",
});
const data = {
  questions,
  tickets,
  waitingMerges: { merges: [merge("ai", "AI-9"), merge("ops", "OPS-1")], truncated: false },
  // AI-498: this project's alerts and a repo it couldn't check; another project's is left out.
  // AI-514: this project's two alerts on one package are one row.
  dependencyAlerts: {
    alerts: [alert("ai", 7), alert("ai", 8), alert("ops", 2)],
    groups: groupDependencyAlerts([alert("ai", 7), alert("ai", 8), alert("ops", 2)]),
    problems: [
      {
        projectId: "ai",
        repo: "albernhagen/ai-two",
        kind: "no_permission",
        headline: "Can't read albernhagen/ai-two's security alerts",
        nextStep: "Grant it in the App's settings (docs/runbooks/github-app.md §9).",
        url: null,
      },
    ],
    truncated: false,
  },
  // AI-591: this project's failed review; another project's is left out.
  systemReviewAlerts: [reviewAlert("ai"), reviewAlert("ops")],
  // AI-901: none here; a test adds them.
  criticalBlockers: [] as CriticalBlocker[],
  // AI-778: none here; a test adds a row.
  sectionProposals: [] as SectionProposalRow[],
};

/** AI-549: the `?item=` a board card's link sets; a test sets it. */
const search = vi.hoisted(() => ({ item: undefined as string | undefined }));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ projectId: "ai" }),
  useSearch: () => (search.item ? { item: search.item } : {}),
  Link: ({ children }: { children: unknown }) => <a>{children as string}</a>,
}));
/** AI-591: the Run now button's mutation. */
const runReview = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
  isError: false,
  isSuccess: false,
  data: undefined,
}));
vi.mock("@/lib/queries", () => ({
  useNeedsYou: () => ({ isPending: false, isError: false, data }),
  useProjects: () => ({ data: [] }),
  // AI-721: no project here, so no "Why you" line and no Autopilot read.
  useAutopilot: () => ({ data: undefined }),
  // AI-979: Merge all opens Do all's dialog on the merge group; nothing is listed here.
  useDoAllPreview: () => ({ data: { rows: [], more: 0 }, isPending: false, error: null }),
  useDoAllRun: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
  useUndoDoAll: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
  useStartBump: () => ({ mutate: vi.fn(), isPending: false, isError: false, isSuccess: false }),
  useRunSystemReview: () => runReview,
  // AI-539: two of this project's config proposals, another project's and a global one.
  useConfigChanges: () => ({
    data: [{ projectId: "ai" }, { projectId: "ai" }, { projectId: "ops" }, { projectId: null }],
  }),
}));
/** The waiting epic breakdowns read: a test makes it fail. */
const breakdownsRead = vi.hoisted((): { error: unknown; refetch: () => void } => ({
  error: null,
  refetch: () => {},
}));
vi.mock("@/components/EpicBreakdown", () => ({
  useWaitingBreakdowns: () => ({ shown: [], ...breakdownsRead }),
}));
vi.mock("@/components/setup/FirstStories", () => ({
  EpicsToBreakDown: () => null,
  useEpicsToBreakDown: () => ({ shown: [{ projectId: "ai", key: "AI-50" }] }),
  AutoPlanHolds: () => null,
  useAutoPlanHolds: () => ({ shown: [] }),
}));
vi.mock("@/pages/PlanChangePage", () => ({ PlanChangesWaiting: () => null }));
vi.mock("@/lib/plan-change-queries", () => ({
  useWaitingPlanChanges: () => ({ shown: [], error: null }),
}));
vi.mock("@/lib/auto-plan", () => ({ useAutoPlanOnMount: () => {} }));
vi.mock("@/components/ConfigChanges", () => ({ ConfigChanges: () => null }));
vi.mock("@/components/inbox/NowStrip", () => ({ NowStrip: () => null }));
// AI-1511: a hand checks row's Move to Done; the test takes the ticket out of the read itself.
vi.mock("@/lib/ticket-queries", async (original) => ({
  ...(await original<object>()),
  useMoveTicket: () => ({ mutate: vi.fn(), isPending: false, isSuccess: false, error: null }),
}));
vi.mock("@/components/TicketKey", async (original) => ({
  ...(await original<object>()),
  TicketKey: ({ ticketKey }: { ticketKey: string }) => <span>{ticketKey}</span>,
}));
vi.mock("@/components/inbox/InboxTicketCard", () => ({
  InboxTicketCard: ({ card }: { card: { ticket: Ticket } }) => (
    <article aria-label={card.ticket.key} />
  ),
}));

describe("InboxPage", () => {
  it("GivenAnItemInTheUrl_WhenRendered_ThenThatRowIsOpen", () => {
    search.item = "a";
    render(<InboxPage />);
    search.item = undefined;
    expect(screen.getByRole("article", { name: "AI-1" })).toBeTruthy();
  });

  it("GivenTheWaitingBreakdownsReadFails_WhenRendered_ThenTheInboxSaysSoWithRetry", () => {
    // AI-535 review: a failed read must not hide a waiting draft behind "Nothing needs you".
    breakdownsRead.error = new Error("network down");
    breakdownsRead.refetch = vi.fn();
    render(<InboxPage />);
    breakdownsRead.error = null;
    const alert = screen.getByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(breakdownsRead.refetch).toHaveBeenCalled();
  });

  it("GivenTwoAlertsOnOnePackage_WhenPicked_ThenOneRowSaysTheBumpAndLinksThemAll", () => {
    render(<InboxPage />);
    const list = screen.getByRole("region", { name: "Security and reviews" });
    const row = within(list).getByRole("button", { name: "Critical ×2: undici" });
    expect(row.textContent).toContain("albernhagen/ai · Bump to 7.1.2");
    fireEvent.click(row);
    const detail = screen.getByRole("article", {
      name: "2 security alerts on undici: 2 critical",
    });
    expect(
      within(detail).getByText(/Bump undici to 7\.1\.2 or later: that clears all 2/),
    ).toBeTruthy();
    expect(
      within(detail)
        .getByRole("link", { name: "Open these 2 alerts on GitHub" })
        .getAttribute("href"),
    ).toBe("https://github.com/albernhagen/ai/security/dependabot?q=is%3Aopen%20package%3Aundici");
    expect(
      within(detail)
        .getAllByRole("link", { name: /^#\d+$/ })
        .map((a) => a.getAttribute("href")),
    ).toEqual([
      "https://github.com/albernhagen/ai/security/dependabot/7",
      "https://github.com/albernhagen/ai/security/dependabot/8",
    ]);
    fireEvent.click(
      within(list).getByRole("button", {
        name: "Not checked: Can't read albernhagen/ai-two's security alerts",
      }),
    );
    const problem = screen.getByRole("article", {
      name: "Can't read albernhagen/ai-two's security alerts",
    });
    expect(within(problem).getByText(/github-app\.md §9/)).toBeTruthy();
  });

  it("GivenAFailedReview_WhenPicked_ThenItSaysWhyWithRunNowItsLogAndItsReviewsRow", () => {
    render(<InboxPage />);
    const list = screen.getByRole("region", { name: "Security and reviews" });
    const row = within(list).getByRole("button", { name: "Failed: Architecture review failed" });
    expect(row.textContent).toContain("AI · Read the task's log");
    fireEvent.click(row);
    const detail = screen.getByRole("article", { name: "Architecture review failed" });
    expect(within(detail).getByText(/turn cap reached/)).toBeTruthy();
    expect(within(detail).getByText("Open its Reviews row")).toBeTruthy();
    expect(within(detail).getByText("Read the task's log")).toBeTruthy();
    runReview.mutate.mockClear();
    fireEvent.click(within(detail).getByRole("button", { name: "Run now" }));
    expect(runReview.mutate).toHaveBeenCalledTimes(1);
  });

  it("GivenAnInbox_WhenRendered_ThenRowsFollowTheSharedDomainOrder", () => {
    render(<InboxPage />);
    const { active, stale } = inboxCards(data, "ai");
    const expected = [...active, ...stale].map((c) => `${c.ticket!.key}: ${c.ticket!.title}`);
    expect(expected).toEqual(["AI-1: Near ready", "AI-2: Other backlog", "AI-3: Finished"]);
    const rows = screen
      .getAllByRole("button")
      .filter((b) => b.hasAttribute("data-nav-item"))
      .map((b) => b.getAttribute("aria-label"));
    // AI-683: by kind of ask: this project's merge, then its questions (AI-371), then its
    // security alerts (AI-498) and reviews, Stale last.
    expect(rows).toEqual([
      "AI-9: AI-9 title",
      "AI-1: Near ready",
      "AI-2: Other backlog",
      "Critical ×2: undici",
      "Not checked: Can't read albernhagen/ai-two's security alerts",
      "Failed: Architecture review failed",
      "AI-3: Finished",
    ]);
  });

  // AI-1051: the inbox opens with its decisions; Open lists a decision's rows and picks one.
  it("GivenAnInbox_WhenRendered_ThenDecisionsLeadAndOpenPicksTheirRows", () => {
    render(<InboxPage />);
    const region = screen.getByRole("region", { name: "Decisions" });
    const items = within(region).getAllByRole("listitem");
    // Every row needing judgement is a decision; To merge rows are outside the count.
    expect(items.map((i) => i.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Near ready"),
        expect.stringContaining("1 finished ticket with questions left"),
      ]),
    );
    expect(region.textContent).not.toContain("AI-9 title");
    fireEvent.click(
      within(region).getByRole("button", { name: "Open 1 finished ticket with questions left" }),
    );
    fireEvent.click(within(region).getByRole("button", { name: "AI-3 Finished" }));
    expect(screen.getByRole("article", { name: "AI-3" })).toBeTruthy();
  });

  // AI-1222: each section with Do all groups has one Take recommended button, which
  // replaces the To merge section's Merge all and opens the section's list.
  it("GivenPrsWaiting_WhenTheSectionButtonIsPressed_ThenItOpensTheSectionDialogInsteadOfMergeAll", () => {
    const merges = data.waitingMerges.merges;
    try {
      data.waitingMerges.merges = [...merges, merge("ai", "AI-13")];
      render(<InboxPage />);
      expect(screen.queryByRole("button", { name: /Merge all/ })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Take recommended: Security and reviews" }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Take recommended: To merge" }));
      expect(screen.getByRole("dialog").textContent).toContain("Untick a row to leave it");
    } finally {
      data.waitingMerges.merges = merges;
    }
  });

  // AI-1578: a PR that conflicts with main after another merge is listed, but not as ready.
  it("GivenAPrBeingUpdatedFromMain_WhenRendered_ThenItSaysSoIsNotCountedAndHasNoMergeLink", () => {
    const merges = data.waitingMerges.merges;
    const updating = (key: string, n: number, why?: string): WaitingMerge => ({
      ...merge("ai", key),
      prNumber: n,
      prUrl: `https://github.com/a/b/pull/${n}`,
      state: "updating",
      ...(why ? { updateStopped: why } : {}),
    });
    const why = "The update from main stopped: both change x.";
    try {
      data.waitingMerges.merges = [
        updating("AI-13", 13),
        updating("AI-14", 14, why),
        merge("ai", "AI-9"),
      ];
      render(<InboxPage />);
      const region = screen.getByRole("region", { name: "To merge" });
      expect(within(region).getByRole("heading").textContent).toBe("To merge 1");
      const rows = within(region)
        .getAllByRole("button", { name: /^AI-/ })
        .map((b) => b.textContent);
      expect(rows).toEqual([
        expect.stringContaining("touches an owner-merge file"),
        expect.stringContaining("Being updated from main"),
        expect.stringContaining(why),
      ]);

      fireEvent.click(within(region).getByRole("button", { name: /^AI-13/ }));
      const card = screen.getByRole("article", { name: /^AI-13/ });
      expect(card.textContent).toContain("Not ready for your merge");
      expect(within(card).getByRole("status").textContent).toContain("Being updated from main");
      expect(within(card).queryByRole("link", { name: /Review and merge/ })).toBeNull();
      fireEvent.click(within(region).getByRole("button", { name: /^AI-14/ }));
      const stopped = screen.getByRole("article", { name: /^AI-14/ });
      expect(within(stopped).getByRole("status").textContent).toBe(why);
    } finally {
      data.waitingMerges.merges = merges;
    }
  });

  it("GivenOnlyPrsBeingUpdated_WhenRendered_ThenTheyAreListedWithNothingToTake", () => {
    const merges = data.waitingMerges.merges;
    try {
      data.waitingMerges.merges = [{ ...merge("ai", "AI-13"), state: "updating" }];
      render(<InboxPage />);
    } finally {
      data.waitingMerges.merges = merges;
    }
    const region = screen.getByRole("region", { name: "To merge" });
    expect(within(region).getByRole("button", { name: /^AI-13/ })).toBeTruthy();
    expect(within(region).queryByRole("button", { name: /Take recommended/ })).toBeNull();
  });

  // AI-1223: one button at the top takes every section's recommended actions in one list.
  it("GivenRowsInTheInbox_WhenTheWholeInboxButtonIsPressed_ThenItOpensTheInboxDialog", () => {
    render(<InboxPage />);
    fireEvent.click(screen.getByRole("button", { name: "Take recommended on the whole inbox" }));
    expect(screen.getByRole("dialog").textContent).toContain("PRs merge in the order listed");
  });

  // AI-901: blockers that stop all work are pinned above every other kind of ask.
  it("GivenARedMainAndAFixPrWaiting_WhenRendered_ThenBothArePinnedFirstUnderBlockingAllWork", () => {
    const merges = data.waitingMerges.merges;
    data.waitingMerges.merges = [
      ...merges,
      {
        ...merge("ai", "AI-12"),
        ticketTitle: "Fix deploy: deploy failed",
        prUrl: "https://github.com/a/b/pull/12",
      },
    ];
    const red: CriticalBlocker = {
      id: "main_red:albernhagen/ai",
      cause: "main_red",
      projectId: "ai",
      title: "Default branch is red: albernhagen/ai",
      why: "Every merge into this repo is held until its checks pass, so no finished work lands.",
      detail: "Failing: ci. 2 PRs wait to merge.",
      href: "https://github.com/albernhagen/ai/commit/abc1234",
      linkLabel: "Open its checks",
      since: null,
    };
    // Another project's is left out of this one's inbox.
    data.criticalBlockers = [red, { ...red, id: "main_red:x/ops", projectId: "ops", title: "Ops" }];
    try {
      render(<InboxPage />);
    } finally {
      data.waitingMerges.merges = merges;
    }
    data.criticalBlockers = [];
    const pinned = screen.getByRole("region", { name: "Blocking all work" });
    const rows = within(pinned)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"));
    expect(rows).toEqual([
      "Red main: Default branch is red: albernhagen/ai",
      "AI-12: Fix deploy: deploy failed",
    ]);
    expect(pinned.textContent).toContain("Autopilot never settles these");
    // First in the inbox, so it is picked: why it stops all work and where to settle it.
    const detail = screen.getByRole("article", { name: "Default branch is red: albernhagen/ai" });
    expect(detail.textContent).toContain("no finished work lands");
    const link = within(detail).getByRole("link", { name: "Open its checks" });
    expect(link.getAttribute("href")).toBe("https://github.com/albernhagen/ai/commit/abc1234");
    // The other merge stays under To merge.
    const merging = screen.getByRole("region", { name: "To merge" });
    expect(within(merging).getByRole("button", { name: "AI-9: AI-9 title" })).toBeTruthy();
  });

  // AI-733: the protected files list replaces the generic kept-path text on the merge card.
  it("GivenAKeptPrWithProtectedFiles_WhenPicked_ThenTheCardListsThemByKindWithWhyItWaits", () => {
    const merges = data.waitingMerges.merges;
    const files = [
      ".github/workflows/ci.yml",
      "AGENTS.md",
      "AGENTS.md",
      ...Array.from({ length: 52 }, (_, i) => `infra/f${i}.tf`),
    ];
    data.waitingMerges.merges = [
      { ...merge("ai", "AI-9"), reasons: ["kept_path"], protectedFiles: files },
    ];
    try {
      render(<InboxPage />);
    } finally {
      data.waitingMerges.merges = merges;
    }
    const detail = screen.getByRole("article", { name: "AI-9: AI-9 title" });
    const list = within(detail).getByRole("region", { name: "Protected files: Andy reviews" });
    expect(list.textContent).toContain("it changes files only you merge");
    expect(list.textContent).toContain("Workflows and CI.github/workflows/ci.yml");
    expect(list.textContent).toContain("Agent rulesAGENTS.md");
    // ADR-0659: each kind says what it controls and what to check.
    expect(list.textContent).toContain("you are their only reviewer");
    expect(list.textContent).toContain("Check: No new secret");
    expect(list.textContent).toContain("and 4 more");
    // The recorded files can miss a kept file, so the kept-path reason stays on the badge.
    expect(detail.textContent).toContain("touches an owner-merge file");
  });

  it("GivenAPrWithProtectedFilesButNoKeptPath_WhenPicked_ThenTheCardDoesNotSayOnlyAndyMergesIt", () => {
    const merges = data.waitingMerges.merges;
    data.waitingMerges.merges = [
      { ...merge("ai", "AI-9"), reasons: ["mode_manual"], protectedFiles: ["platform/x.md"] },
    ];
    try {
      render(<InboxPage />);
    } finally {
      data.waitingMerges.merges = merges;
    }
    const detail = screen.getByRole("article", { name: "AI-9: AI-9 title" });
    const list = within(detail).getByRole("region", { name: "Protected files: Andy reviews" });
    expect(list.textContent).toContain("platform/x.md");
    expect(list.textContent).not.toContain("only you merge");
    expect(detail.textContent).toContain("manual mode");
  });

  // AI-872: a green PR the merge check holds for a protected path is a To merge row, files named.
  it("GivenAPrHeldForAProtectedPath_WhenRendered_ThenItIsUnderToMergeWithItsFiles", () => {
    const merges = data.waitingMerges.merges;
    data.waitingMerges.merges = [
      {
        ...merge("ai", "AI-9"),
        reasons: ["gate_not_clean", "kept_path"],
        protectedFiles: [".github/workflows/ci.yml"],
      },
    ];
    try {
      render(<InboxPage />);
    } finally {
      data.waitingMerges.merges = merges;
    }
    const list = screen.getByRole("region", { name: "To merge" });
    expect(within(list).getByRole("button", { name: "AI-9: AI-9 title" }).textContent).toContain(
      "PR #9 · the merge check holds it for you, touches an owner-merge file",
    );
    const detail = screen.getByRole("article", { name: "AI-9: AI-9 title" });
    const files = within(detail).getByRole("region", { name: "Protected files: Andy reviews" });
    expect(files.textContent).toContain(".github/workflows/ci.yml");
  });

  it("GivenWeeklyReviewProposals_WhenRendered_ThenOneRowForThisProjectOnly", () => {
    const row = (projectId: string): SectionProposalRow => ({
      projectId,
      projectKey: projectId.toUpperCase(),
      projectName: projectId,
      sections: [
        {
          id: "product.users",
          reason: "Users list misses runners",
          at: "2026-12-14T00:00:00.000Z",
        },
        { id: "product.goals", reason: null, at: "2026-12-14T00:00:00.000Z" },
      ],
      otherChanges: false,
      docsPrOpen: false,
      heldUntil: null,
      sendFailedAt: null,
      privateTextAt: null,
    });
    data.sectionProposals = [row("ai"), row("ops")];
    try {
      render(<InboxPage />);
    } finally {
      data.sectionProposals = [];
    }
    const region = screen.getByRole("region", { name: "Proposed doc fixes" });
    expect(region.querySelectorAll(":scope > ul > li")).toHaveLength(1);
    expect(region.textContent).toContain("Users list misses runners");
    expect(region.textContent).toContain("2 proposed doc fixes");
  });

  it("GivenAPrWaitingForAndysMerge_WhenRendered_ThenThisProjectsIsListedWithWhyAndItsNote", () => {
    render(<InboxPage />);
    const list = screen.getByRole("region", { name: "To merge" });
    expect(within(list).getByRole("button", { name: "AI-9: AI-9 title" }).textContent).toContain(
      "PR #9 · touches an owner-merge file, manual mode",
    );
    // AI-872: listed under its own heading, outside the Needs-you count.
    expect(within(list).getByRole("heading").textContent).toBe("To merge 1");
    expect(list.textContent).toContain("Not counted in Needs you.");

    // First in the list, so it is picked: the detail says why it is Andy's, with its note.
    const detail = screen.getByRole("article", { name: "AI-9: AI-9 title" });
    expect(
      within(detail).getByText("Yours: touches an owner-merge file, manual mode"),
    ).toBeTruthy();
    expect(within(detail).getByText("Lanes show.")).toBeTruthy();
    expect(within(detail).getByRole("link", { name: "PR #9" }).getAttribute("href")).toBe(
      "https://github.com/albernhagen/andy-intelligence/pull/9",
    );
    // Every row of this project with an action, as the side nav counts them (AI-539): three
    // tickets, the alert row and the repo not checked, the review row (AI-591), two config
    // proposals and the epic to break down. The merge is a To merge row, not counted (AI-872).
    expect(screen.getByRole("heading", { name: /Needs you/ }).textContent).toBe("Needs you 9");
  });

  it("GivenAPrWaitingForAndysMerge_WhenRendered_ThenItsActionOpensThePrOnGitHub", () => {
    render(<InboxPage />);
    const detail = screen.getByRole("article", { name: "AI-9: AI-9 title" });
    const link = within(detail).getByRole("link", { name: "Review and merge PR #9 on GitHub" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/albernhagen/andy-intelligence/pull/9",
    );
    // AI-1284: the inbox no longer merges a single PR itself.
    expect(within(detail).queryByRole("button", { name: /^Merge PR/ })).toBeNull();
  });

  describe("hand checks with other steps of his ranked between them (AI-1511)", () => {
    const before = data.tickets;
    afterEach(() => {
      data.tickets = before;
    });
    /** The inbox with these steps, in rank order; `checks` are the hand checks among them. */
    const open = (keys: string[], checks: string[]) => {
      const step = (key: string) =>
        ({
          ...base,
          id: key,
          key,
          title: `Step ${key}`,
          stage: "backlog",
          rank: key,
          body: checks.includes(key) ? CHECK_LINE : "A secret to add",
          needsAttention: true,
          needsYouReason: { kind: "system", cause: "todo", note: "Do it", at: "2026-12-31" },
        }) as Ticket;
      data.tickets = [...before, ...keys.map(step)];
      const view = render(<InboxPage />);
      fireEvent.click(screen.getByRole("button", { name: `ai: ${checks.length} things to try` }));
      return {
        press: (key: string) =>
          fireEvent.click(screen.getByRole("button", { name: `Move to Done: ${key}` })),
        /** The next read no longer lists this ticket. */
        leave: (key: string) => {
          data.tickets = data.tickets.filter((t) => t.key !== key);
          view.rerender(<InboxPage />);
        },
      };
    };

    it.each([
      ["three", ["AI-11", "AI-13", "AI-14"], "ai: 2 things to try"],
      ["two", ["AI-11", "AI-13"], "AI-13"],
    ])(
      "GivenAStepBetween%sHandChecks_WhenTheFirstIsMovedToDone_ThenTheRestStayOpen",
      (_, checks, after) => {
        const inbox = open([...new Set([...checks, "AI-12"])], checks);
        inbox.press("AI-11");
        inbox.leave("AI-11");
        expect(screen.getByRole("article", { name: after })).toBeTruthy();
      },
    );

    it("GivenThePickFollowedTheLastHandCheck_WhenThatIsSettledToo_ThenTheRowAfterItOpens", () => {
      const inbox = open(["AI-11", "AI-12", "AI-13", "AI-15"], ["AI-11", "AI-13"]);
      inbox.press("AI-11");
      inbox.leave("AI-11");
      // AI-13 is an ordinary ticket card now: settling it says nothing to the page.
      inbox.leave("AI-13");
      expect(screen.getByRole("article", { name: "AI-15" })).toBeTruthy();
    });

    it("GivenTwoHandChecksPressedAtOnce_WhenTheyLeaveOneByOne_ThenTheThirdStaysOpen", () => {
      const checks = ["AI-11", "AI-13", "AI-14"];
      const inbox = open([...checks, "AI-12"], checks);
      inbox.press("AI-11");
      inbox.press("AI-13");
      inbox.leave("AI-11");
      inbox.leave("AI-13");
      expect(screen.getByRole("article", { name: "AI-14" })).toBeTruthy();
    });
  });
});
