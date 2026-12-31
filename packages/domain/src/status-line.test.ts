import { describe, expect, it } from "vitest";
import type { Run, Ticket, TicketEvent } from "@andy/contracts";
import {
  latestPullRequest,
  openBlockerKeys as openBlockers,
  queuePosition,
  statusLine,
  type StatusInput,
  ticketStatusLine,
  syncStopped,
  syncWaiting,
} from "./status-line";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const base: StatusInput = {
  stage: "backlog",
  archived: false,
  needsAttention: false,
  dorMet: false,
  openQuestions: 0,
  run: null,
  pr: null,
  blockedBy: [],
  queuePosition: null,
};
const line = (s: Partial<StatusInput>) => statusLine({ ...base, ...s }, NOW);

describe("statusLine", () => {
  // AI-1008: the count only, pluralised; the cap and next step are the Needs-you box's.
  it("GivenOneHeldGap_WhenComputed_ThenItWaitsOnOneHeldQuestionWithNoCause", () => {
    expect(line({ needsAttention: true, held: { count: 1 } })).toEqual({
      text: "Waiting for you: 1 held question",
      tone: "attention",
    });
  });

  it("GivenTwoHeldGaps_WhenComputed_ThenItWaitsOnTwoHeldQuestions", () => {
    expect(line({ needsAttention: true, held: { count: 2 } }).text).toBe(
      "Waiting for you: 2 held questions",
    );
  });

  it("GivenAHeldGapAndAnOpenQuestion_WhenComputed_ThenTheOpenQuestionComesFirst", () => {
    const held = { count: 2 };
    expect(line({ openQuestions: 1, needsAttention: true, held }).text).toBe(
      "Waiting for you: 1 question",
    );
  });

  it("GivenASyncThatStopped_WhenTheTicketWaitsForAndy_ThenTheLineSaysWhyAndWhere", () => {
    expect(
      line({ needsAttention: true, syncStopped: "update from main stopped on a conflict in a.ts" }),
    ).toEqual({
      text: "Waiting for you: update from main stopped on a conflict in a.ts",
      tone: "attention",
    });
  });

  it("GivenOpenQuestions_WhenComputed_ThenItWaitsForAndy", () => {
    expect(line({ openQuestions: 2, needsAttention: true })).toEqual({
      text: "Waiting for you: 2 questions",
      tone: "attention",
    });
    expect(line({ openQuestions: 1 }).text).toBe("Waiting for you: 1 question");
  });

  it("GivenOpenQuestionsAndAQuestionLine_WhenComputed_ThenTheLineShowsTheQuestionNotACount", () => {
    const q = "Which layout should the board use?";
    expect(line({ openQuestions: 1, questionLine: q })).toEqual({
      text: `Waiting for you: ${q}`,
      tone: "attention",
    });
    expect(line({ openQuestions: 3, questionLine: q }).text).toBe(
      `Waiting for you: ${q} (and 2 more questions)`,
    );
    expect(line({ openQuestions: 2, questionLine: "x".repeat(250) }).text).toBe(
      `Waiting for you: ${"x".repeat(200)}… (and 1 more question)`,
    );
  });

  // AI-73 review: the question line replaces only the open-question line, never another reason.
  it.each<[string, Partial<StatusInput>, string]>([
    ["a flag", { needsAttention: true }, "Waiting for you"],
    [
      "a stopped sync",
      { needsAttention: true, syncStopped: "update from main stopped" },
      "Waiting for you: update from main stopped",
    ],
    ["a ticket of Andy's", { stage: "ready", worker: "me" }, "Mine · waiting on you"],
    ["a ticket with no worker", { stage: "ready", worker: "ask" }, "Needs a worker"],
    ["a session's ticket", { stage: "in_progress", worker: "session" }, "A session is building it"],
    ["a done ticket with questions", { stage: "done", openQuestions: 1 }, "Done"],
  ])("GivenAQuestionLineAnd%s_WhenComputed_ThenThatLineIsKept", (_, over, text) => {
    expect(line({ ...over, questionLine: "Which layout should the board use?" }).text).toBe(text);
  });

  it("GivenNeedsAttentionWithoutQuestions_WhenComputed_ThenItWaitsForAndy", () => {
    expect(line({ needsAttention: true })).toEqual({ text: "Waiting for you", tone: "attention" });
    // ADR-0177: a failed task's own reason; a stopped sync, the newer news, comes first.
    expect(
      line({ needsAttention: true, failedTask: "the build task failed: no change" }).text,
    ).toBe("Waiting for you: the build task failed: no change");
    expect(
      line({ needsAttention: true, failedTask: "x", syncStopped: "update from main stopped" }).text,
    ).toBe("Waiting for you: update from main stopped");
  });

  it("GivenARefineRunStartedAMinuteAgo_WhenComputed_ThenItSaysRefiningOneMin", () => {
    const run = {
      id: "r",
      step: "refine",
      status: "running",
      startedAt: minutesAgo(1),
      createdAt: null,
    };
    expect(line({ run } as Partial<StatusInput>)).toEqual({
      text: "Refining · 1 min",
      tone: "running",
    });
  });

  it("GivenABuildRunWithAnOpenPr_WhenComputed_ThenItShowsStepTimeAndPr", () => {
    const run = {
      id: "r",
      step: "build",
      status: "running",
      startedAt: minutesAgo(12),
      createdAt: minutesAgo(13),
    } as const;
    expect(line({ stage: "in_progress", run, pr: { number: 61, state: "open" } }).text).toBe(
      "Building · 12 min · PR #61 open",
    );
  });

  it("GivenAQueuedRun_WhenComputed_ThenItSaysQueuedLikeTheCard", () => {
    const run = {
      id: "r",
      step: "refine",
      status: "queued",
      startedAt: null,
      createdAt: minutesAgo(3),
    } as const;
    // The board card's words (`runLabel`).
    expect(line({ run }).text).toBe("Refine queued · 3 min");
  });

  it("GivenOpenBlockers_WhenComputed_ThenItNamesThem", () => {
    expect(line({ stage: "ready", blockedBy: ["AI-3"] })).toEqual({
      text: "Blocked by AI-3",
      tone: "danger",
    });
    expect(line({ blockedBy: ["AI-3", "AI-4", "AI-5"] }).text).toBe(
      "Blocked by AI-3, AI-4 and AI-5",
    );
  });

  it("GivenTheTopOfTheReadyLane_WhenComputed_ThenItIsNextInTheQueue", () => {
    expect(line({ stage: "ready", queuePosition: 1 }).text).toBe("Ready · next in the queue");
    expect(line({ stage: "ready", queuePosition: 2 }).text).toBe("Ready · 2nd in the queue");
    expect(line({ stage: "ready", queuePosition: 13 }).text).toBe("Ready · 13th in the queue");
    expect(line({ stage: "ready", queuePosition: null }).text).toBe("Ready");
  });

  it("GivenAReadyTicketOverlappingARunInFlight_WhenComputed_ThenItSaysWhichOne", () => {
    expect(line({ stage: "ready", queuePosition: 1, overlaps: "AI-12" }).text).toBe(
      "Waiting: overlaps AI-12 in flight",
    );
  });

  it("GivenAMilestoneHoldsTheTicket_WhenComputed_ThenItSaysWhyInBacklogAndReadyOnly", () => {
    const milestoneHold = "Milestone M6: Dev to prod is parked";
    const waiting = "Waiting: Milestone M6: Dev to prod is parked";
    expect(line({ stage: "ready", queuePosition: 1, overlaps: "AI-12", milestoneHold }).text).toBe(
      waiting,
    );
    expect(line({ milestoneHold }).text).toBe(waiting);
    expect(line({ stage: "in_progress", milestoneHold }).text).toBe(
      "In progress · no agent task in flight",
    );
  });

  it("GivenBacklog_WhenComputed_ThenItNamesIdeasOrUpNextAsTheWorkflowStripDoes", () => {
    expect(line({}).text).toBe("Ideas · nothing runs until Up next");
    expect(line({ dorMet: true }).text).toBe("Ideas · nothing runs until Up next");
    expect(line({ upNext: true }).text).toBe("Up next · needs refining");
    expect(line({ upNext: true, dorMet: true }).text).toBe("Up next · Ready checklist met");
  });

  it("GivenInProgressWithoutARun_WhenComputed_ThenItSaysSo", () => {
    expect(line({ stage: "in_progress" }).text).toBe("In progress · no agent task in flight");
    expect(line({ stage: "in_progress", pr: { number: 7, state: "open" } }).text).toBe(
      "In progress · PR #7 open",
    );
  });

  it("GivenAnOpenPrInReviewWithAWait_WhenComputed_ThenItSaysWhatThePrWaitsOn", () => {
    const pr = { number: 12, state: "open" as const };
    expect(
      line({
        stage: "ready_for_review",
        pr,
        prWait: { kind: "checks_running", text: "checks running" },
      }),
    ).toEqual({ text: "In review · PR #12 · checks running", tone: "running" });
    expect(
      line({
        stage: "ready_for_review",
        pr,
        prWait: { kind: "your_merge", text: "waits for your merge (owner-merge file)" },
      }),
    ).toEqual({
      text: "In review · PR #12 · waits for your merge (owner-merge file)",
      tone: "attention",
    });
    expect(
      line({ stage: "ready_for_review", pr, prWait: { kind: "draft", text: "draft" } }).tone,
    ).toBe("default");
    // A merged PR's state wins over a stale wait.
    expect(
      line({
        stage: "ready_for_review",
        pr: { number: 12, state: "merged" },
        prWait: { kind: "checks_failed", text: "checks failed" },
      }).text,
    ).toBe("In review · PR #12 merged");
  });

  it("GivenLaterStages_WhenComputed_ThenThePrStateIsShown", () => {
    expect(line({ stage: "ready_for_review", pr: { number: 12, state: "open" } }).text).toBe(
      "In review · PR #12 open",
    );
    expect(line({ stage: "done", pr: { number: 12, state: "merged" } })).toEqual({
      text: "Done · PR #12 merged",
      tone: "success",
    });
  });

  it("GivenCancelledOrDone_WhenQuestionsAreOpen_ThenTheStageWins", () => {
    expect(line({ stage: "cancelled", openQuestions: 1 }).text).toBe("Cancelled");
    expect(line({ stage: "done", openQuestions: 1 })).toEqual({ text: "Done", tone: "success" });
  });

  it("GivenDoneWithNothingVerified_WhenComputed_ThenItSaysDeployedNotVerifiedNotSuccess", () => {
    // ADR-0239: a verify task that checked nothing doesn't read as verified.
    expect(
      line({ stage: "done", verification: "not_verified", pr: { number: 12, state: "merged" } }),
    ).toEqual({ text: "Done · deployed, not verified · PR #12 merged", tone: "default" });
    expect(line({ stage: "done", verification: "verified" })).toEqual({
      text: "Done",
      tone: "success",
    });
  });

  it("GivenAnArchivedTicket_WhenComputed_ThenArchivedIsAppended", () => {
    expect(line({ stage: "done", archived: true }).text).toBe("Done · archived");
  });

  it("GivenQuestionsAndARun_WhenComputed_ThenQuestionsComeFirst", () => {
    const run = {
      id: "r",
      step: "refine",
      status: "running",
      startedAt: minutesAgo(5),
      createdAt: null,
    } as const;
    expect(line({ openQuestions: 1, run, blockedBy: ["AI-3"] }).text).toBe(
      "Waiting for you: 1 question",
    );
    expect(line({ run, blockedBy: ["AI-3"] }).text).toBe("Refining · 5 min");
  });
});

const ticket = (over: Partial<Ticket>): Ticket => ({
  id: "t",
  projectId: "ai",
  key: "AI-1",
  type: "feature",
  parentId: null,
  title: "T",
  body: "",
  acceptanceCriteria: [],
  assumptions: [],
  stage: "backlog",
  rank: "0001",
  size: null,
  sizeReason: null,
  overrides: {},
  needsAttention: false,
  needsYouReason: null,
  dorStatus: "not_met",
  blockedBy: [],
  archived: false,
  upNextRank: null,
  upNextAt: null,
  queuedStep: null,
  queuedAt: null,
  sentBackReason: null,
  refineAssumptions: [],
  outcome: null,
  milestoneId: null,
  needsCheck: false,
  urgent: false,
  sourceTicketId: null,
  verification: null,
  postDeployCriteria: null,
  outOfScope: [],
  touches: [],
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
  risk: null,
  riskReason: null,
  confidence: null,
  confidenceReason: null,
  productImpact: null,
  productImpactReason: null,
  architectureImpact: null,
  architectureImpactReason: null,
  ...over,
});

describe("auto-build size hold (AI-725)", () => {
  const facts = { tickets: [], openQuestions: 0, runs: [], events: [] };

  it("GivenAnMTicketInReadyAndALimitOfS_WhenComputed_ThenTheLineSaysAutoBuildSkipsIt", () => {
    const t = ticket({ stage: "ready", size: "M" });
    expect(ticketStatusLine(t, { ...facts, autoBuildMaxSize: "S" }, NOW).text).toBe(
      "Ready · auto-build skips it: size M is above what auto-build takes (size S only); start it by hand",
    );
  });

  it("GivenNoLimit_WhenComputed_ThenTheLineIsPlainReady", () => {
    const t = ticket({ stage: "ready", size: "L" });
    expect(ticketStatusLine(t, { ...facts, autoBuildMaxSize: null }, NOW).text).not.toContain(
      "auto-build",
    );
  });

  it("GivenAnMTicketInBacklog_WhenComputed_ThenTheLimitIsNotMentioned", () => {
    const t = ticket({ stage: "backlog", size: "M" });
    expect(ticketStatusLine(t, { ...facts, autoBuildMaxSize: "S" }, NOW).text).not.toContain(
      "auto-build",
    );
  });
});

describe("paths a build can't edit (AI-1253)", () => {
  const facts = { tickets: [], openQuestions: 0, runs: [], events: [] };

  it("GivenAReadyTicketTouchingADeniedPath_WhenComputed_ThenTheLineSaysAutoBuildSkipsIt", () => {
    const t = ticket({ stage: "ready", touches: ["platform/executor/profile.json", "README.md"] });
    const text = ticketStatusLine(t, facts, NOW).text;
    expect(text).toContain("Ready · Auto-build skips it");
    expect(text).toContain("platform/executor/profile.json");
  });

  it("GivenAndysPickOfTheAgent_WhenComputed_ThenTheLineIsPlainReady", () => {
    const t = ticket({
      stage: "ready",
      touches: ["platform/executor/profile.json"],
      overrides: { assignee: "agent" },
    });
    expect(ticketStatusLine(t, facts, NOW).text).not.toContain("Auto-build");
  });

  it("GivenItsEpicPicksTheAgentOrTheWorkerIsAndy_WhenComputed_ThenTheLineIsPlainReady", () => {
    const epic = ticket({ id: "e", type: "epic", overrides: { assignee: "agent" } });
    const child = ticket({ stage: "ready", parentId: "e", touches: [".github/workflows/x.yml"] });
    expect(ticketStatusLine(child, { ...facts, tickets: [epic, child] }, NOW).text).not.toContain(
      "Auto-build",
    );
    const mine = ticket({ stage: "ready", touches: [".github/workflows/x.yml"] });
    expect(ticketStatusLine(mine, { ...facts, worker: "ask" }, NOW).text).not.toContain(
      "Auto-build",
    );
  });
});

describe("status inputs", () => {
  it("GivenPrEvents_WhenRead_ThenTheLatestPrIsUsed", () => {
    const pr = (number: number, state: string): TicketEvent => ({
      id: `e${number}`,
      ticketId: "t",
      kind: "pr_linked",
      actor: "system",
      runId: null,
      body: null,
      data: { number, state, url: "https://github.com/a/b/pull/1" },
      createdAt: NOW.toISOString(),
    });
    expect(latestPullRequest([])).toBeNull();
    expect(latestPullRequest([pr(1, "closed"), pr(2, "open")])).toEqual({
      number: 2,
      state: "open",
    });
    expect(latestPullRequest([pr(3, "weird")])).toBeNull();
  });

  it("GivenBlockers_WhenRead_ThenOnlyUnfinishedOnesAreNamed", () => {
    const open = ticket({ id: "b1", key: "AI-3", stage: "in_progress" });
    const done = ticket({ id: "b2", key: "AI-4", stage: "done" });
    const t = ticket({ blockedBy: ["b1", "b2", "elsewhere"] });
    // As on the board: a blocker outside this project's tickets isn't counted.
    expect(openBlockers(t, [open, done, t])).toEqual(["AI-3"]);
  });

  it("GivenBlockersStoredAsKeys_WhenRead_ThenUnfinishedOnesAreNamed", () => {
    const open = ticket({ id: "b1", key: "AI-3", stage: "in_progress" });
    const done = ticket({ id: "b2", key: "AI-4", stage: "done" });
    const t = ticket({ blockedBy: ["AI-3", "AI-4", "OPS-1"] });
    expect(openBlockers(t, [open, done, t])).toEqual(["AI-3"]);
  });

  it("GivenTheReadyLane_WhenRead_ThenThePositionFollowsRank", () => {
    const a = ticket({ id: "a", stage: "ready", rank: "0002" });
    const b = ticket({ id: "b", stage: "ready", rank: "0001" });
    const archived = ticket({ id: "c", stage: "ready", rank: "0000", archived: true });
    expect(queuePosition(a, [a, b, archived])).toBe(2);
    expect(queuePosition(b, [a, b, archived])).toBe(1);
    expect(queuePosition(ticket({}), [a, b])).toBeNull();
  });

  it("GivenABlockedTicketFirstInReady_WhenRead_ThenTheNextUnblockedOneIsFirstLikeTheBoardsNext", () => {
    const blocker = ticket({ id: "x", stage: "in_progress" });
    const blocked = ticket({ id: "a", stage: "ready", rank: "0001", blockedBy: ["x"] });
    const free = ticket({ id: "b", stage: "ready", rank: "0002" });
    const all = [blocker, blocked, free];
    expect(queuePosition(free, all)).toBe(1);
    expect(queuePosition(blocked, all)).toBeNull();
  });
});

describe("syncStopped", () => {
  const sync = (outcome: string, buildRunId = "b1", files = ["a.ts", "b.ts", "c.ts", "d.ts"]) =>
    ({ step: "sync", syncRun: { outcome, buildRunId, conflictFiles: files } }) as unknown as Run;
  const build = (id: string) => ({ step: "build", id }) as unknown as Run;

  it("GivenTheNewestSyncStopped_WhenRead_ThenItNamesTheOutcomeAndUpToThreeFiles", () => {
    expect(syncStopped([sync("conflict_unresolved"), build("b1")])).toBe(
      "update from main stopped on a conflict in a.ts, b.ts, c.ts, …",
    );
    expect(syncStopped([sync("checks_failed", "b1", []), build("b1")])).toBe(
      "update from main stopped: checks failed after the merge",
    );
  });

  it("GivenASessionPrStopWithNoBuildRun_WhenRead_ThenItIsShownWhateverTheNewestBuild", () => {
    // AI-715: a session PR's update has no build run to match.
    expect(
      syncStopped([sync("conflict_unresolved", null as unknown as string, []), build("b2")]),
    ).toBe("update from main stopped on a conflict");
  });

  it("GivenASyncedRunOrAStopOnAnOlderPr_WhenRead_ThenNull", () => {
    expect(syncStopped([sync("synced"), build("b1")])).toBeNull();
    expect(syncStopped([build("b2"), sync("conflict_unresolved", "b1")])).toBeNull();
    expect(syncStopped([])).toBeNull();
  });
});

describe("syncWaiting", () => {
  const build = (prSync: object | null) =>
    ({
      step: "build",
      id: "b1",
      links: { pullRequest: "https://github.com/a/b/pull/7" },
      prSync,
    }) as unknown as Run;

  it("GivenAPendingSyncThatWaits_WhenRead_ThenItSaysWhyAndTheReviewLineShowsIt", () => {
    const runs = [build({ pendingSince: "2026-11-10T00:00:00Z", waiting: "paused" })];
    expect(syncWaiting(runs)).toBe("auto-build is paused");
    // Unchecked and builds-off waits hold no veto (no pendingSince) but still show.
    expect(syncWaiting([build({ pendingSince: null, waiting: "pr_cap" })])).toBe(
      "not checked yet (more open PRs than one check covers); next in line",
    );
    expect(syncWaiting([build({ pendingSince: null, waiting: "builds_off" })])).toBe(
      "builds are off, so no update-from-main tasks",
    );
    expect(syncWaiting([build({ pendingSince: null, waiting: "global_cap" })])).toBeNull();
    expect(syncWaiting([build({ pendingSince: null, waiting: null })])).toBeNull();
    expect(line({ stage: "ready_for_review", syncWaiting: "auto-build is paused" }).text).toBe(
      "In review · update from main waits: auto-build is paused",
    );
  });
});
