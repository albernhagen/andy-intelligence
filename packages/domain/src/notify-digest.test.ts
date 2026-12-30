import {
  DIGEST_MAX_FAILURES,
  InMemoryNotifyFlushQueue,
  InMemoryNotifyLedger,
  type Notice,
  type Notifier,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  DIGEST_SECTION_MAX,
  DailyDigest,
  claimDigest,
  composeDigest,
  digestOf,
  localDay,
  nextDigestAt,
  nextRunAt,
  DIGEST_CLAIM_STALE_MS,
  DIGEST_DECISIONS_TIMEOUT_MS,
  DIGEST_RUN_TIMEOUT_MS,
  DIGEST_SEND_NOW_PER_MINUTE,
  DIGEST_RETRY_MS,
  patchDigest,
  recordDigest,
  type DigestItem,
} from "./notify-digest";
import type { NeedsYouDecision, NeedsYouDecisions } from "./needs-you-decisions";

const APP = "https://ai.example.test";
const ANDY = "user:andy-uid";

const ticket = (n: number, project = "AI"): DigestItem => ({
  kind: "ticket",
  project,
  label: `${project}-${n}: Ticket ${n}`,
  line: `Question: what about ${n}?`,
  link: `${APP}/p/${project.toLowerCase()}/t/${project}-${n}`,
});

describe("nextDigestAt", () => {
  it("GivenBeforeTheHourInDenver_WhenAsked_ThenTodayAtTheHourLocal", () => {
    // 05:00 MST = 12:00 UTC on Dec 5; 7 AM MST = 14:00 UTC.
    const now = new Date("2026-12-05T12:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-12-05T14:00:00.000Z");
  });

  it("GivenPastTheHour_WhenAsked_ThenTomorrowAtTheHour", () => {
    const now = new Date("2026-12-05T14:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-12-06T14:00:00.000Z");
  });

  it("GivenSummerTime_WhenAsked_ThenTheHourFollowsDaylightSaving", () => {
    // 7 AM MDT (UTC-6) = 13:00 UTC.
    const now = new Date("2026-07-01T06:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-07-01T13:00:00.000Z");
  });

  it("GivenTheDayDaylightSavingStarts_WhenAsked_ThenSevenAmIsMdt", () => {
    // Mar 8 2026: clocks go forward at 2 AM; the day before at 7 AM MST is 14:00 UTC.
    const now = new Date("2026-03-07T15:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-03-08T13:00:00.000Z");
  });

  it("GivenLateEveningLocalButNextDayUtc_WhenAsked_ThenTomorrowLocal", () => {
    // 22:00 MST Dec 5 = 05:00 UTC Dec 6; the next 7 AM is Dec 6 local.
    const now = new Date("2026-12-06T05:00:00Z");
    expect(localDay(now)).toBe("2026-12-05");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-12-06T14:00:00.000Z");
  });
});

describe("claimDigest / recordDigest / patchDigest", () => {
  const morning = new Date("2026-12-05T15:00:00Z"); // 08:00 MST

  it("GivenNoStoredState_WhenRead_ThenOnAtSevenByDefault", () => {
    expect(digestOf(null)).toMatchObject({ enabled: true, hour: 7, lastDay: null });
  });

  it("GivenBeforeTheHour_WhenClaimed_ThenEarly", () => {
    expect(claimDigest(null, new Date("2026-12-05T13:00:00Z")).result).toEqual({ kind: "early" });
  });

  const DAY = "2026-12-05";
  const claimAt = (state: Parameters<typeof claimDigest>[0], at: Date) => {
    const out = claimDigest(state, at);
    if (out.result.kind !== "claimed") throw new Error(`not claimed: ${out.result.kind}`);
    return { state: out.state, claim: out.result };
  };

  it("GivenPastTheHour_WhenClaimedTwice_ThenOnlyTheFirstClaims", () => {
    const first = claimAt(null, morning);
    expect(first.claim).toEqual({ kind: "claimed", day: DAY, runAt: morning.toISOString() });
    const ran = recordDigest(first.state, first.claim, "nothing", morning).state;
    expect(claimDigest(ran, morning).result).toEqual({ kind: "done" });
  });

  it("GivenOff_WhenClaimed_ThenOff", () => {
    const off = patchDigest(null, { enabled: false }, morning).state;
    expect(claimDigest(off, morning).result).toEqual({ kind: "off" });
  });

  it("GivenFailedSends_WhenRecorded_ThenRetriedUntilTheCapThenDone", () => {
    let state: Parameters<typeof claimDigest>[0] = null;
    for (let n = 1; n <= DIGEST_MAX_FAILURES; n++) {
      const at = new Date(morning.getTime() + (n - 1) * DIGEST_RETRY_MS);
      const { state: claimed, claim } = claimAt(state, at);
      const out = recordDigest(claimed, claim, "failed", at);
      expect(out.result).toBe(n);
      state = out.state;
    }
    expect(state?.digest).toMatchObject({ lastDay: DAY, lastOutcome: "failed" });
    const after = new Date(morning.getTime() + DIGEST_MAX_FAILURES * DIGEST_RETRY_MS);
    expect(claimDigest(state, after).result).toEqual({ kind: "done" });
    // A new day starts the count again.
    expect(claimDigest(state, new Date("2026-12-06T15:00:00Z")).result.kind).toBe("claimed");
  });

  it("GivenAFailure_WhenCalledAgainWithinTheRetryWait_ThenRetryLaterAndStillOneFailure", () => {
    const first = claimAt(null, morning);
    const failed = recordDigest(first.state, first.claim, "failed", morning).state;
    for (const s of [10, 20, 30]) {
      const soon = new Date(morning.getTime() + s * 1000);
      expect(claimDigest(failed, soon).result).toEqual({ kind: "retry_later" });
    }
    expect(failed.digest?.failures).toBe(1);
    const due = new Date(morning.getTime() + DIGEST_RETRY_MS);
    expect(claimDigest(failed, due).result.kind).toBe("claimed");
  });

  it("GivenAClaimWithNoOutcome_WhenClaimedSoonThenLate_ThenBusyThenClaimedAgain", () => {
    const { state } = claimAt(null, morning);
    const soon = new Date(morning.getTime() + 30_000);
    expect(claimDigest(state, soon).result).toEqual({
      kind: "busy",
      staleAt: new Date(morning.getTime() + DIGEST_CLAIM_STALE_MS).toISOString(),
    });
    const late = new Date(morning.getTime() + DIGEST_CLAIM_STALE_MS);
    expect(claimDigest(state, late).result.kind).toBe("claimed");
  });

  it("GivenACutOffRunFinishesAfterAnotherTookOver_WhenRecorded_ThenItChangesNothing", () => {
    const first = claimAt(null, morning);
    const late = new Date(morning.getTime() + DIGEST_CLAIM_STALE_MS);
    const second = claimAt(first.state, late);
    const stale = recordDigest(second.state, first.claim, "failed", late).state;
    expect(stale.digest).toMatchObject({ lastOutcome: null, failures: 0 });
    const done = recordDigest(stale, second.claim, "sent", late).state;
    expect(done.digest).toMatchObject({ lastOutcome: "sent" });
  });

  it("GivenTodaysRanAndTheHourMovesLater_WhenTheNextRunIsAsked_ThenTomorrow", () => {
    const first = claimAt(null, morning);
    const ran = recordDigest(first.state, first.claim, "sent", morning).state;
    const later = patchDigest(ran, { hour: 9 }, morning).result;
    expect(nextRunAt(later, morning).toISOString()).toBe("2026-12-06T16:00:00.000Z");
    const notYet = patchDigest(null, { hour: 9 }, morning).result;
    expect(nextRunAt(notYet, morning).toISOString()).toBe("2026-12-05T16:00:00.000Z");
  });

  it("GivenAPatchOfOnlyTheHour_WhenApplied_ThenEnabledIsKept", () => {
    const off = patchDigest(null, { enabled: false }, morning).state;
    expect(patchDigest(off, { hour: 9 }, morning).result).toMatchObject({
      enabled: false,
      hour: 9,
    });
  });
});

describe("composeDigest", () => {
  it("GivenNothingPending_WhenComposed_ThenNoEmail", () => {
    expect(composeDigest([], APP)).toBeNull();
  });

  const summaryItem = {
    kind: "summary" as const,
    project: "AI",
    label: "Week of 2026-12-07, health: watch",
    line: "One high finding open.",
    link: `${APP}/p/ai/reviews#summary`,
  };

  // AI-1052: the email opens with the inbox's ranked decisions, each linked to its inbox row.
  const decision = (id: string, over: Partial<NeedsYouDecision> = {}): NeedsYouDecision => ({
    id: `row:${id}`,
    kind: "judgement",
    cluster: null,
    doAll: null,
    text: `Title ${id}`,
    label: id,
    group: "decide",
    rows: [
      {
        id,
        projectId: "ai",
        ticketId: id,
        label: id,
        title: `Title ${id}`,
        cluster: null,
        halting: false,
        since: null,
        group: "decide",
      },
    ],
    count: 1,
    projects: 1,
    unblocks: 0,
    unblocksProjects: 0,
    oldest: null,
    halting: false,
    ...over,
  });
  const merge: DigestItem = {
    kind: "merge",
    project: "AI",
    label: "AI-9: Ship it",
    line: "PR #9 is clean and waits for your merge",
    link: `${APP}/p/ai/t/AI-9`,
  };

  it("GivenDecisions_WhenComposed_ThenTheyLeadInOrderEachLinkedToItsInboxRow", () => {
    const decisions: NeedsYouDecisions = {
      shown: [
        decision("AI-2", { unblocks: 3 }),
        decision("not_ready", {
          id: "not_ready",
          kind: "routine",
          cluster: "not_ready",
          label: null,
          text: "2 tickets not ready to build",
          count: 2,
          projects: 2,
        }),
      ],
      more: 0,
    };
    const body = composeDigest([ticket(1), ticket(2), merge, summaryItem], APP, decisions)!.body;
    expect(body).toContain(
      [
        "Decide first",
        "",
        "1. AI-2: Title AI-2",
        "  unblocks 3 tickets",
        `  ${APP}/all/inbox?item=AI-2`,
        "",
        "2. 2 tickets not ready to build",
        "  2 rows · 2 projects",
        `  ${APP}/all/inbox?item=not_ready`,
      ].join("\n"),
    );
    // The old count summary is gone; the sections follow the decisions.
    expect(body).not.toContain("need your judgement");
    expect(body.indexOf("Decide first")).toBeLessThan(body.indexOf("To merge (1)"));
  });

  // AI-1379: a one-row decision says what to do, and its item is not listed again below.
  it("GivenAJudgementDecisionWhoseItemTheDigestHolds_WhenComposed_ThenItsAskLeadsAndItIsListedOnce", () => {
    const first = { ...ticket(2), rowId: "AI-2" };
    const second = { ...ticket(3), rowId: "AI-3" };
    const decisions: NeedsYouDecisions = {
      shown: [
        decision("AI-2"),
        decision("not_ready", {
          id: "not_ready",
          kind: "routine",
          cluster: "not_ready",
          label: null,
          text: "1 ticket not ready to build",
          rows: [],
        }),
      ],
      more: 0,
    };
    const body = composeDigest([first, second], APP, decisions)!.body;
    expect(body).toContain(
      ["1. AI-2: Title AI-2", "  Question: what about 2?", `  ${APP}/all/inbox?item=AI-2`].join(
        "\n",
      ),
    );
    expect(body).not.toContain("AI · AI-2: Ticket 2");
    // A routine cluster's rows aren't named one by one above, so they stay in their section.
    expect(body).toContain("Answer and approve (1)\n\nAI · AI-3: Ticket 3");
  });

  // AI-1379 review: a rollout under Decide first keeps its per-project lines.
  it("GivenARolloutItemUnderDecideFirst_WhenComposed_ThenItsProjectLinesComeWithIt", () => {
    const rollout: DigestItem = {
      ...ticket(4),
      label: "Platform GitHub settings not applied",
      line: "2 projects need you for this platform change",
      details: ["AI AI-4: Use Apply settings", "MEDI MEDI-9: Use Apply settings"],
      rowId: "AI-4",
    };
    const body = composeDigest([rollout], APP, { shown: [decision("AI-4")], more: 0 })!.body;
    expect(body).toContain(
      [
        "  2 projects need you for this platform change",
        "  AI AI-4: Use Apply settings",
        "  MEDI MEDI-9: Use Apply settings",
      ].join("\n"),
    );
  });

  // AI-1331: a doc fix is decided on its own page, so its line links there.
  it("GivenADecisionWithItsOwnPage_WhenComposed_ThenItLinksToThatPage", () => {
    const decisions: NeedsYouDecisions = {
      shown: [
        decision("doc-edits:ai", {
          text: "1 proposed doc fix: Goals and non-goals",
          href: "/p/ai/product#goals",
        }),
      ],
      more: 0,
    };
    const body = composeDigest([ticket(1), summaryItem], APP, decisions)!.body;
    expect(body).toContain(`  ${APP}/p/ai/product#goals`);
  });

  it("GivenMoreDecisionsThanShown_WhenComposed_ThenTheRestAreOneLineLinkedToTheInbox", () => {
    const shown = Array.from({ length: 10 }, (_, i) => decision(`AI-${i + 1}`));
    const halting = decision("quota_paused", { halting: true, group: "critical", label: "Quota" });
    const body = composeDigest([ticket(1)], APP, { shown: [...shown, halting], more: 4 })!.body;
    expect(body).toContain("10. AI-10: Title AI-10");
    // A blocker that stops all work shows past the first 10.
    expect(body).toContain("11. Blocking all work: Quota: Title quota_paused");
    expect(body).toContain(`…and 4 more decisions: ${APP}/all/inbox\n`);
  });

  it("GivenARowIdThatIsAForeignUrl_WhenComposed_ThenTheLinkStaysOnTheAppsAddress", () => {
    const pr = "https://evil.example/pull/1";
    const d = decision(pr, { label: "AI-5" });
    const body = composeDigest([ticket(1)], APP, { shown: [d], more: 0 })!.body;
    expect(body).toContain(`  ${APP}/all/inbox?item=${encodeURIComponent(pr)}\n`);
    expect(body).not.toContain(`  ${pr}`);
    // A decision with no rows of its own (counted only) links to the inbox.
    const counted = decision("x", { rows: [], label: null, text: "2 config proposals" });
    const other = composeDigest([ticket(1)], "https://other.test", { shown: [counted], more: 0 });
    expect(other!.body).toContain("1. 2 config proposals\n  https://other.test/all/inbox\n");
  });

  it("GivenNoDecisionsRead_WhenComposed_ThenTheSectionsStillGo", () => {
    const body = composeDigest([ticket(1)], APP, null)!.body;
    expect(body).not.toContain("Decide first");
    expect(body).toContain("AI · AI-1: Ticket 1");
  });

  it("GivenOnlyAWeeklySummary_WhenComposed_ThenSentAsNewsNotAsAThingWaiting", () => {
    const notice = composeDigest([summaryItem], APP)!;
    expect(notice.title).toBe("andy-intelligence: this week's state of the system");
    expect(notice.body).toContain("Nothing waits on you.");
    expect(notice.body).toContain("Weekly state of the system (1)");
    expect(notice.body).toContain(`${APP}/p/ai/reviews#summary`);
  });

  // AI-794: What changed is news: never counted as waiting.
  const changesItem = {
    kind: "changes" as const,
    project: "AI",
    label: "What changed",
    line: "1 product change, 0 tech changes",
    link: `${APP}/p/ai/insights`,
    extra: ["Product changes (1)", "- Feature: New\u0007 page · PR #9"],
  };

  it("GivenOnlyChanges_WhenComposed_ThenSentSayingNothingWaitsAndWhatChanged", () => {
    const notice = composeDigest([changesItem], APP)!;
    expect(notice.title).toBe("andy-intelligence: nothing waits, here is what changed");
    expect(notice.body).toContain("Nothing waits on you. What changed in the last 24 hours");
    expect(notice.body).toContain("What changed in the last 24 hours (1)");
    expect(notice.body).toMatch(/ {2}- Feature: New ?page · PR #9/);
    expect(notice.body).not.toContain("\u0007");
  });

  it("GivenAnAskAndChanges_WhenComposed_ThenOnlyTheAskCounts", () => {
    const notice = composeDigest([ticket(1), changesItem], APP)!;
    expect(notice.title).toBe("andy-intelligence: 1 thing needs you today");
    expect(notice.body).toContain("1 thing waits on you across 1 project.");
  });

  it("GivenAChangesLinkOffTheAppsOrigin_WhenComposed_ThenTheInboxStandsIn", () => {
    const notice = composeDigest([{ ...changesItem, link: "https://evil.test/x" }], APP)!;
    expect(notice.body).not.toContain("evil.test");
  });

  it("GivenASummaryWithTheWeeksChanges_WhenComposed_ThenEachLinePrintedPlainUnderIt", () => {
    const notice = composeDigest(
      [{ ...summaryItem, extra: ["Product changes (1)", "- Feature: New\u0007 page · PR #9"] }],
      APP,
    )!;
    const lines = notice.body.split("\n");
    const at = lines.indexOf(`  ${APP}/p/ai/reviews#summary`);
    expect(lines[at + 1]).toBe("  Product changes (1)");
    expect(lines[at + 2]).toMatch(/^ {2}- Feature: New ?page · PR #9$/);
    expect(notice.body).not.toContain("\u0007");
  });

  // AI-721: Autopilot's choices are news with their Undo, never a thing waiting.
  const choice = {
    kind: "autopilot" as const,
    project: "AI",
    label: "Moved to Done: AI-7: Stuck one",
    line: "It sat in Verifying for over 2 hours.",
    link: `${APP}/p/ai/t/AI-7`,
    undo: `${APP}/p/ai/settings#automation`,
  };

  // AI-864: the weekly Needs-you report is news with its lines per cause.
  it("GivenOnlyAWeeklyNeedsYouReport_WhenComposed_ThenSentAsNewsWithItsCauseLines", () => {
    const notice = composeDigest(
      [
        {
          kind: "needs-you-week",
          project: "AI",
          label: "3 Needs-you rows this week, 5 last week",
          line: "Settled by Autopilot 1, would be settled 1, needs Andy 1. Autopilot is off.",
          details: ["An agent task failed: 2 (settled 1, would be settled 1, needs Andy 0)"],
          link: `${APP}/p/ai/inbox`,
        },
      ],
      APP,
    )!;
    expect(notice.title).toBe("andy-intelligence: this week's Needs-you report");
    expect(notice.body).toContain("Nothing waits on you. This week's Needs-you report is below.");
    expect(notice.body).toContain("Needs-you this week (1)");
    expect(notice.body).toContain("AI · 3 Needs-you rows this week, 5 last week");
    expect(notice.body).toContain("Autopilot is off.");
    expect(notice.body).toContain(
      "  An agent task failed: 2 (settled 1, would be settled 1, needs Andy 0)",
    );
  });

  it("GivenOnlyAutopilotChoices_WhenComposed_ThenSentAsNewsWithEachUndo", () => {
    const notice = composeDigest([choice], APP)!;
    expect(notice.title).toBe("andy-intelligence: Autopilot's choices today");
    expect(notice.body).toContain("Nothing waits on you. Autopilot made choices for you.");
    expect(notice.body).toContain("Autopilot's choices in the last 24 hours (1)");
    expect(notice.body).toContain(`${APP}/p/ai/t/AI-7`);
    expect(notice.body).toContain(`  Undo: ${APP}/p/ai/settings#automation`);
  });

  it("GivenAChoiceAndATicket_WhenComposed_ThenOnlyTheTicketCountsAndAsksComeFirst", () => {
    const notice = composeDigest([choice, ticket(1)], APP)!;
    expect(notice.title).toBe("andy-intelligence: 1 thing needs you today");
    expect(notice.body.indexOf("Answer and approve")).toBeLessThan(
      notice.body.indexOf("Autopilot's choices"),
    );
  });

  // AI-901: blockers that stop all work lead the digest, a fix PR waiting for the merge among them.
  it("GivenABlockerAFixMergeAndAQuestion_WhenComposed_ThenBlockingAllWorkComesFirst", () => {
    const blocker = {
      kind: "blocker" as const,
      project: "All",
      label: "Agent work paused for quota",
      line: "No agent task starts.",
      link: `${APP}/all/inbox?item=quota_paused`,
    };
    const fix = {
      kind: "merge" as const,
      project: "AI",
      label: "AI-9: Fix main: ci is red",
      line: "PR #9 is clean and waits for your merge",
      link: `${APP}/p/ai/t/AI-9`,
      group: "critical" as const,
    };
    const notice = composeDigest([ticket(1), fix, blocker], APP)!;
    expect(notice.body).toContain("Blocking all work (2)");
    expect(notice.body.indexOf("Blocking all work")).toBeLessThan(
      notice.body.indexOf("Answer and approve"),
    );
    expect(notice.body).not.toContain("To merge");
  });

  it("GivenASummaryAndATicket_WhenComposed_ThenOnlyTheTicketCountsAsWaiting", () => {
    const notice = composeDigest([ticket(1), summaryItem], APP)!;
    expect(notice.title).toBe("andy-intelligence: 1 thing needs you today");
    expect(notice.body).toContain("1 thing waits on you across 1 project.");
  });

  // AI-683: sections follow the inbox's groups: merges, then answers, failed work and the
  // platform's own problems last.
  it("GivenItemsOfSeveralKinds_WhenComposed_ThenQuickAsksFirstAndEachLineLinked", () => {
    const notice = composeDigest(
      [
        { ...ticket(1), group: "platform" },
        {
          kind: "merge",
          project: "AI",
          label: "AI-9: Merge me",
          line: "PR #9 is clean and waits for your merge",
          link: `${APP}/p/ai/t/AI-9`,
        },
        {
          kind: "breakdown",
          project: "MEDI",
          label: "MEDI-3: Sign in",
          line: "Breakdown waiting: 2 drafted tickets to approve or send back",
          link: `${APP}/p/medi/t/MEDI-3`,
        },
      ],
      APP,
    )!;
    expect(notice.title).toBe("andy-intelligence: 3 things need you today");
    const body = notice.body;
    expect(body).toContain("3 things wait on you across 2 projects.");
    const at = (title: string) => body.indexOf(`${title} (`);
    expect(at("To merge")).toBeGreaterThan(-1);
    expect(at("To merge")).toBeLessThan(at("Answer and approve"));
    expect(at("Answer and approve")).toBeLessThan(at("Platform problems"));
    expect(body).toContain(`${APP}/p/medi/t/MEDI-3`);
    expect(body).toContain(`${APP}/p/ai/t/AI-1`);
    expect(body).toContain(`${APP}/settings/notifications`);
  });

  it("GivenAgentTextWithALinkAndAForeignLink_WhenComposed_ThenNeitherSurvives", () => {
    const notice = composeDigest(
      [
        {
          ...ticket(1),
          line: "Click https://evil.example/login now\nSubject: forged",
          link: "https://evil.example/x",
        },
      ],
      APP,
    )!;
    expect(notice.body).not.toContain("https://evil.example");
    expect(notice.body).not.toContain("\nSubject:");
    expect(notice.body).toContain(`  ${APP}/all/inbox`);
  });

  it("GivenMoreThanASectionHolds_WhenComposed_ThenTheRestAreCounted", () => {
    const items = Array.from({ length: DIGEST_SECTION_MAX + 3 }, (_, i) => ticket(i + 1));
    const notice = composeDigest(items, APP)!;
    expect(notice.body).toContain(`…and 3 more: ${APP}/all/inbox`);
    expect(notice.body).not.toContain(`AI-${DIGEST_SECTION_MAX + 1}:`);
  });
});

describe("DailyDigest", () => {
  const setup = (items: DigestItem[], at = "2026-12-05T15:00:00Z") => {
    const sent: Notice[] = [];
    const notifier: Notifier = { notify: vi.fn(async (n: Notice) => void sent.push(n)) };
    const queue = new InMemoryNotifyFlushQueue();
    const ledger = new InMemoryNotifyLedger();
    let now = new Date(at);
    const digest = new DailyDigest({
      ledger,
      notifier,
      queue,
      read: async () => items,
      appUrl: APP,
      now: () => now,
    });
    return { digest, sent, queue, ledger, setNow: (iso: string) => (now = new Date(iso)) };
  };

  it("GivenItemsPastTheHour_WhenRunTwice_ThenOneEmailAndTomorrowQueued", async () => {
    const { digest, sent, queue } = setup([ticket(1)]);
    expect(await digest.runIfDue()).toBe("sent");
    expect(await digest.runIfDue()).toBe("done");
    expect(sent).toHaveLength(1);
    expect([...queue.scheduled]).toContain("2026-12-06T14:00:00.000Z");
  });

  it("GivenTheDecisionsReadFails_WhenRun_ThenTheDigestStillGoes", async () => {
    const sent: Notice[] = [];
    const digest = new DailyDigest({
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: vi.fn(async (n: Notice) => void sent.push(n)) },
      queue: new InMemoryNotifyFlushQueue(),
      read: async () => [ticket(1)],
      decisions: () => Promise.reject(new Error("store down")),
      appUrl: APP,
      now: () => new Date("2026-12-05T15:00:00Z"),
    });
    expect(await digest.runIfDue()).toBe("sent");
    expect(sent[0]!.body).not.toContain("Decide first");
  });

  it("GivenTheDecisionsReadHangs_WhenRun_ThenTheDigestGoesWithoutThemBeforeTheRunTimeBox", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-05T15:00:00Z") });
    try {
      const sent: Notice[] = [];
      const digest = new DailyDigest({
        ledger: new InMemoryNotifyLedger(),
        notifier: { notify: vi.fn(async (n: Notice) => void sent.push(n)) },
        queue: new InMemoryNotifyFlushQueue(),
        read: async () => [ticket(1)],
        decisions: () => new Promise<NeedsYouDecisions>(() => undefined),
        appUrl: APP,
        now: () => new Date("2026-12-05T15:00:00Z"),
      });
      expect(DIGEST_DECISIONS_TIMEOUT_MS).toBeLessThan(DIGEST_RUN_TIMEOUT_MS);
      const run = digest.runIfDue();
      await vi.advanceTimersByTimeAsync(DIGEST_DECISIONS_TIMEOUT_MS + 1);
      expect(await run).toBe("sent");
      expect(sent[0]!.body).not.toContain("Decide first");
    } finally {
      vi.useRealTimers();
    }
  });

  it("GivenNothingPending_WhenRun_ThenNoEmailButTheDayIsDone", async () => {
    const { digest, sent, ledger } = setup([]);
    expect(await digest.runIfDue()).toBe("nothing");
    expect(sent).toHaveLength(0);
    expect((await ledger.get())?.digest?.lastOutcome).toBe("nothing");
  });

  it("GivenTheProviderRefuses_WhenRun_ThenFailedAndTheRetryAfterTheWaitSends", async () => {
    const { digest, ledger, setNow } = setup([ticket(1)]);
    const failing = new DailyDigest({
      ledger,
      notifier: { notify: async () => Promise.reject(new Error("down")) },
      queue: null,
      read: async () => [ticket(1)],
      appUrl: APP,
      now: () => new Date("2026-12-05T15:00:00Z"),
    });
    expect(await failing.runIfDue()).toBe("failed");
    expect(await digest.runIfDue()).toBe("retry_later");
    setNow("2026-12-05T15:15:00Z");
    expect(await digest.runIfDue()).toBe("sent");
  });

  it("GivenASentOrFailedDigest_WhenRun_ThenTheSentHookGetsItemsOnlyAfterASend", async () => {
    const hooked: DigestItem[][] = [];
    const failing = new DailyDigest({
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async () => Promise.reject(new Error("down")) },
      queue: null,
      read: async () => [ticket(1)],
      sent: async (items) => void hooked.push([...items]),
      appUrl: APP,
      now: () => new Date("2026-12-05T15:00:00Z"),
    });
    expect(await failing.runIfDue()).toBe("failed");
    expect(hooked).toEqual([]);
    const ok = new DailyDigest({
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async () => undefined },
      queue: null,
      read: async () => [ticket(1)],
      sent: async (items) => {
        hooked.push([...items]);
        throw new Error("mark failed");
      },
      appUrl: APP,
      now: () => new Date("2026-12-05T15:00:00Z"),
    });
    // A failing hook never fails the send: the email went.
    expect(await ok.runIfDue()).toBe("sent");
    expect(hooked).toEqual([[ticket(1)]]);
  });

  it("GivenANonOwner_WhenChangingSettingsOrSendingNow_ThenForbidden", async () => {
    const { digest } = setup([ticket(1)]);
    await expect(digest.update({ hour: 9 }, "system")).rejects.toThrow();
    await expect(digest.sendNow("agent:run-1")).rejects.toThrow();
  });

  it("GivenANewHour_WhenUpdated_ThenStatusAndQueueFollowIt", async () => {
    const { digest, queue } = setup([ticket(1)], "2026-12-05T12:00:00Z");
    const status = await digest.update({ hour: 9 }, ANDY);
    expect(status).toMatchObject({ hour: 9, timeZone: "America/Denver" });
    expect(status.nextAt).toBe("2026-12-05T16:00:00.000Z");
    expect([...queue.scheduled]).toContain("2026-12-05T16:00:00.000Z");
  });

  it("GivenOff_WhenStatusRead_ThenNoNextTimeAndNothingQueued", async () => {
    const { digest, queue } = setup([ticket(1)]);
    const status = await digest.update({ enabled: false }, ANDY);
    expect(status.nextAt).toBeNull();
    expect(queue.scheduled.size).toBe(0);
    expect(await digest.runIfDue()).toBe("off");
  });

  it("GivenSendNow_WhenItemsWait_ThenSentWithoutClaimingToday", async () => {
    const { digest, sent } = setup([ticket(1), ticket(2)], "2026-12-05T12:00:00Z");
    expect(await digest.sendNow(ANDY)).toEqual({ sent: true, items: 2 });
    expect(sent).toHaveLength(1);
    expect((await digest.status()).lastDay).toBeNull();
  });

  it("GivenTodaysEmailCapIsUsed_WhenSentNow_ThenRefusedAndASentOneCounts", async () => {
    const { digest, sent, ledger } = setup([ticket(1)], "2026-12-05T12:00:00Z");
    expect(await digest.sendNow(ANDY)).toMatchObject({ sent: true });
    expect((await ledger.get())?.sent).toBe(1);
    const used = await ledger.get();
    if (!used) throw new Error("no ledger state");
    await ledger.update(() => ({ state: { ...used, sent: 20 }, result: null }));
    expect(await digest.sendNow(ANDY)).toEqual({
      sent: false,
      reason: "today's 20 emails are used; try tomorrow",
    });
    expect(sent).toHaveLength(1);
  });

  it("GivenAFailedRun_WhenItEnds_ThenARetryIsQueuedFifteenMinutesLater", async () => {
    const queue = new InMemoryNotifyFlushQueue();
    const failing = new DailyDigest({
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async () => Promise.reject(new Error("down")) },
      queue,
      read: async () => [ticket(1)],
      appUrl: APP,
      now: () => new Date("2026-12-05T15:00:00Z"),
    });
    expect(await failing.runIfDue()).toBe("failed");
    expect([...queue.scheduled]).toContain("2026-12-05T15:15:00.000Z");
  });

  it("GivenASendStillPendingAtTheTimeBox_WhenTheRunEnds_ThenFailedAndNoMoreTriesToday", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-05T15:00:00Z") });
    try {
      const queue = new InMemoryNotifyFlushQueue();
      const ledger = new InMemoryNotifyLedger();
      const slow = new DailyDigest({
        ledger,
        notifier: { notify: () => new Promise<void>(() => undefined) },
        queue,
        read: async () => [ticket(1)],
        appUrl: APP,
        now: () => new Date("2026-12-05T15:00:00Z"),
      });
      const run = slow.runIfDue();
      await vi.advanceTimersByTimeAsync(DIGEST_RUN_TIMEOUT_MS + 1);
      expect(await run).toBe("failed");
      // It may still land, so a retry could send it twice.
      expect([...queue.scheduled]).not.toContain("2026-12-05T15:15:00.000Z");
      // Nor can a later flush call re-claim the day.
      expect(claimDigest(await ledger.get(), new Date("2026-12-05T15:30:00Z")).result.kind).toBe(
        "done",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("GivenARunCutOffMidSend_WhenTheQueueCallsAgain_ThenATryIsQueuedForTheStaleTimeAndItSends", async () => {
    const { digest, sent, queue, ledger, setNow } = setup([ticket(1)]);
    // A run claimed the day at 15:00 and died before recording an outcome.
    await ledger.update((s) => claimDigest(s, new Date("2026-12-05T15:00:00Z")));
    setNow("2026-12-05T15:00:30Z");
    expect(await digest.runIfDue()).toBe("busy");
    expect([...queue.scheduled]).toContain("2026-12-05T15:02:00.000Z");
    setNow("2026-12-05T15:02:00Z");
    expect(await digest.runIfDue()).toBe("sent");
    expect(sent).toHaveLength(1);
  });

  it("GivenManySendNowCallsInAMinute_WhenOverTheBound_ThenRefusedBeforeReading", async () => {
    const read = vi.fn(async () => [] as DigestItem[]);
    const digest = new DailyDigest({
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async () => {} },
      queue: null,
      read,
      appUrl: APP,
      now: () => new Date("2026-12-05T15:00:00Z"),
    });
    for (let i = 0; i < DIGEST_SEND_NOW_PER_MINUTE; i++) await digest.sendNow(ANDY);
    expect(await digest.sendNow(ANDY)).toMatchObject({ sent: false, reason: /too many/ });
    expect(read).toHaveBeenCalledTimes(DIGEST_SEND_NOW_PER_MINUTE);
  });

  it("GivenSendNowWithNothing_WhenAsked_ThenNotSentWithAReason", async () => {
    const { digest } = setup([]);
    expect(await digest.sendNow(ANDY)).toMatchObject({ sent: false });
  });
});
