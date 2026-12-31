import {
  AutopilotAskReason,
  WhyYou,
  type AutopilotAction,
  type ConfigChange,
  type EpicBreakdown,
  type EpicBreakdownProposal,
  type RunNeedsYouReason,
  type Ticket,
} from "@andy/contracts";
import { pendingConfigChange } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { AUTOPILOT_ASK_TEXT, AUTOPILOT_LIMITS } from "./autopilot";
import { AUTOPILOT_DRAFT_GRACE_MS } from "./autopilot-drafts";
import {
  requiredOpenOf,
  whyContext,
  whyYou,
  whyYouLine,
  whyYouReason,
  type WhyContext,
} from "./autopilot-why";
import { systemReasonOf } from "./needs-you-reason";

const NOW = new Date("2026-12-10T12:00:00.000Z");

const ctx: WhyContext = {
  enabled: true,
  undone: new Set(),
  lastDay: 0,
  restartedToday: new Set(),
  sentBack: new Set(),
  timeoutSentBack: new Set(),
  autoRefine: true,
  retried: new Set(),
  refined: new Set(),
  recomputedToday: new Set(),
  now: NOW,
};

function failed(over: Partial<RunNeedsYouReason> = {}): RunNeedsYouReason {
  return {
    kind: "task_failed",
    step: "build",
    runId: "run1",
    reason: "Checks failed.",
    logUrl: null,
    at: "2026-12-10T10:00:00.000Z",
    failure: { cause: "checks_failed", evidence: "pnpm test failed", platform: false },
    ...over,
  };
}

const ticket = (over: Partial<Ticket> = {}) =>
  ({
    id: "t1",
    stage: "in_progress",
    archived: false,
    needsAttention: true,
    needsYouReason: failed(),
    sentBackReason: null,
    ...over,
  }) as Ticket;

const timedOut = ticket({
  needsYouReason: failed({
    failure: { cause: "timeout", evidence: "Timed out after 60 minutes.", platform: false },
  }),
});

const card = (t: Ticket, openQuestions = 0) =>
  ({ type: "ticket", ticket: t, openQuestions }) as const;

function proposal(verdict: "accept" | "reject" | null, over: Partial<ConfigChange> = {}) {
  return pendingConfigChange({
    diff: {
      source: "review_findings",
      file: "AGENTS.md",
      kind: "unbounded",
      proposedText: "## Review lesson\n\nCap every read.",
      pulls: [{ repo: "o/r", number: 1 }],
      examples: [],
      impact: verdict
        ? {
            problem: "Flagged 3 times.",
            pulls: 3,
            pullsWithFindings: 16,
            findings: 3,
            blockingFindings: 0,
            blockingPulls: 0,
            severities: {},
            files: [],
            firstSeen: "2026-12-08T00:00:00.000Z",
            lastSeen: "2026-12-09T00:00:00.000Z",
            tasks: null,
            recommendation: { verdict, why: "A specific rule can prevent it." },
          }
        : null,
    },
    ...over,
  });
}

const draft: EpicBreakdownProposal = {
  summary: "Form first.",
  tickets: [],
  questions: [
    {
      question: "Show pace?",
      required: true,
      context: "c",
      options: [
        { label: "Yes", consequence: "a" },
        { label: "No", consequence: "b" },
      ],
      recommendation: { answer: "No", reason: "r" },
    },
    {
      question: "Dark mode?",
      required: false,
      context: "c",
      options: [
        { label: "Yes", consequence: "a" },
        { label: "No", consequence: "b" },
      ],
      recommendation: { answer: "No", reason: "r" },
    },
  ],
};
const breakdown = (proposedAt: Date, over: Partial<EpicBreakdown> = {}) =>
  ({
    epicId: "e1",
    status: "proposed",
    proposedAt: proposedAt.toISOString(),
    proposal: draft,
    questionIds: ["q1", "q2"],
    ...over,
  }) as EpicBreakdown;
const OLD = new Date(NOW.getTime() - AUTOPILOT_DRAFT_GRACE_MS - 1000);

describe("whyYouReason", () => {
  it("GivenAutopilotOff_WhenAsked_ThenNoLine", () => {
    expect(whyYou(card(ticket()), { ...ctx, enabled: false })).toBeNull();
  });

  it.each([
    ["answer_needed", card(ticket(), 2), ctx],
    ["waits_for_change", card(ticket()), ctx],
    ["restarted_once", card(ticket()), { ...ctx, restartedToday: new Set(["t1"]) }],
    ["sent_back_once", card(ticket()), { ...ctx, sentBack: new Set(["t1"]) }],
    ["daily_cap", card(ticket()), { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
    // AI-869: a build that timed out twice goes back to refine, never waits for a change.
    ["next_pass", card(timedOut), ctx],
    ["sent_back_once", card(timedOut), { ...ctx, timeoutSentBack: new Set(["t1"]) }],
    ["timed_out", card(timedOut), { ...ctx, autoRefine: false }],
    ["daily_cap", card(timedOut), { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
    ["waits_for_change", card(ticket()), { ...ctx, timeoutSentBack: new Set(["t1"]) }],
    ["undone", card(ticket()), { ...ctx, undone: new Set(["t1"]) }],
    [
      "platform_fault",
      card(
        ticket({
          needsYouReason: failed({
            failure: { cause: "sandbox_blocked", evidence: "x", platform: true },
          }),
        }),
      ),
      ctx,
    ],
    ["platform_fault", card(ticket({ needsYouReason: failed({ kind: "platform_failed" }) })), ctx],
    // AI-1496: never restarted before Andy accepts the App's workflows permission.
    [
      "secrets_or_cloud",
      card(
        ticket({
          needsYouReason: failed({
            failure: {
              cause: "result_rejected",
              evidence: "the GitHub App hasn't accepted workflows write on this repo",
              platform: false,
            },
          }),
        }),
      ),
      ctx,
    ],
    // AI-1412: a lowered-Tolerance row is moved to Done (the lower Tolerance kept), or says why not.
    ...(
      [
        ["next_pass", ctx],
        ["undone", { ...ctx, undone: new Set(["t1"]) }],
        ["daily_cap", { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
      ] as const
    ).map(
      ([why, c]) =>
        [
          why,
          card(
            ticket({
              stage: "backlog",
              needsYouReason: systemReasonOf("tolerance_lowered", "Lowered.", NOW),
            }),
          ),
          c,
        ] as const,
    ),
    ["hand_step", card(ticket({ needsYouReason: systemReasonOf("todo", "Grant it.", NOW) })), ctx],
    [
      "next_pass",
      card(
        ticket({
          stage: "verifying",
          needsYouReason: systemReasonOf("verifying_stuck", "Stuck.", NOW),
        }),
      ),
      ctx,
    ],
    // AI-924: a dispatch that failed two hours ago is retried; a not-ready Up next ticket refined.
    [
      "next_pass",
      card(
        ticket({
          stage: "ready",
          needsYouReason: systemReasonOf(
            "start_failed",
            "Build couldn't start: couldn't start the agent task: API rate limit exceeded.",
            new Date("2026-12-10T10:00:00.000Z"),
          ),
        }),
      ),
      ctx,
    ],
    [
      "next_pass",
      card(
        ticket({
          stage: "backlog",
          upNextRank: "m",
          needsYouReason: systemReasonOf("not_ready", "Misses size justification.", NOW),
        }),
      ),
      ctx,
    ],
    [
      "refined_once",
      card(
        ticket({
          stage: "backlog",
          upNextRank: "m",
          needsYouReason: systemReasonOf("not_ready", "Misses size justification.", NOW),
        }),
      ),
      { ...ctx, refined: new Set(["t1"]) },
    ],
    // AI-1391: a failed fix task is Andy's, whether or not a retry ran.
    ["fix_pushed_nothing", card(ticket({ needsYouReason: failed({ step: "fix" }) })), ctx],
    ["no_rule", card(ticket({ needsYouReason: failed({ kind: "task_lost" }) })), ctx],
    ["no_rule", card(ticket({ needsYouReason: null })), ctx],
    // AI-901: a halting blocker is never Autopilot's, even a failed task it would restart.
    ["halts_all_work", card(ticket({ title: "Fix main: ci is red" })), ctx],
    [
      "halts_all_work",
      card(ticket({ needsYouReason: systemReasonOf("deploy_fix", "Start it.", NOW) })),
      ctx,
    ],
  ] as const)("GivenATicket_WhenAsked_ThenItSays%s", (reason, item, c) => {
    expect(whyYouReason(item, c)).toBe(reason);
  });

  it.each([
    ["next_pass", proposal("reject")],
    ["no_recommendation", proposal(null)],
    ["next_pass", proposal("accept")],
    [
      "lands_unreviewed",
      (() => {
        const c = proposal("accept");
        return { ...c, diff: { ...c.diff, file: "docs/notes.md" } };
      })(),
    ],
    ["platform_feedback", proposal("reject", { scope: "platform" })],
  ] as const)("GivenAConfigProposal_WhenAsked_ThenItSays%s", (reason, change) => {
    expect(whyYouReason({ type: "config_change", change }, ctx)).toBe(reason);
  });

  it.each([
    ["in_grace", breakdown(NOW), 0],
    ["required_question", breakdown(OLD), 1],
    ["next_pass", breakdown(OLD), 0],
  ] as const)("GivenABreakdown_WhenAsked_ThenItSays%s", (reason, b, requiredOpen) => {
    expect(whyYouReason({ type: "breakdown", breakdown: b, requiredOpen }, ctx)).toBe(reason);
  });

  it.each([
    ["kept_path", ["mode_manual", "kept_path"]],
    ["merge_mode", ["mode_manual"]],
  ] as const)("GivenAMerge_WhenAsked_ThenItSays%s", (reason, reasons) => {
    expect(whyYouReason({ type: "merge", reasons }, ctx)).toBe(reason);
  });

  it("GivenAFixMerge_WhenAsked_ThenItHaltsAllWork", () => {
    const item = { type: "merge", reasons: ["kept_path"], ticketTitle: "Fix main: ci" } as const;
    expect(whyYouReason(item, ctx)).toBe("halts_all_work");
  });

  it("GivenOtherItems_WhenAsked_ThenEachKindHasItsReason", () => {
    expect(whyYouReason({ type: "plan" }, ctx)).toBe("goal_change");
    expect(whyYouReason({ type: "epic_to_break_down" }, ctx)).toBe("no_rule");
    expect(whyYouReason({ type: "security" }, ctx)).toBe("security");
  });

  it("GivenEveryReason_WhenShown_ThenItIsOneSentenceThatFits", () => {
    for (const reason of AutopilotAskReason.options) {
      const why = WhyYou.parse({ reason, text: AUTOPILOT_ASK_TEXT[reason] });
      expect(why.text).toMatch(/^[A-Z].*\.$/);
    }
    expect(whyYouLine(whyYou({ type: "plan" }, ctx)!)).toBe(
      `Why you: ${AUTOPILOT_ASK_TEXT.goal_change}`,
    );
  });
});

describe("whyContext", () => {
  const action = (over: Partial<AutopilotAction>): AutopilotAction =>
    ({
      kind: "restart_task",
      subject: { type: "ticket", id: "t1", title: "AI-1: x" },
      at: "2026-12-10T11:00:00.000Z",
      undoneAt: null,
      ...over,
    }) as AutopilotAction;

  it("GivenDoAllActions_WhenRead_ThenTheyUseNoneOfTheDailyCap", () => {
    const c = whyContext(
      true,
      { actions: [action({}), action({ askedBy: "user:u1" }), action({ askedBy: "user:u1" })] },
      new Date("2026-12-10T12:00:00.000Z"),
    );
    expect(c.lastDay).toBe(1);
  });

  it("GivenALog_WhenRead_ThenItCountsTheDayAndNamesUndoneRestartedAndSentBackItems", () => {
    const c = whyContext(
      true,
      {
        actions: [
          action({}),
          action({
            subject: { type: "ticket", id: "t2", title: "AI-2: y" },
            at: "2026-12-08T00:00:00.000Z",
          }),
          action({
            kind: "send_back_no_change",
            subject: { type: "ticket", id: "t3", title: "AI-3: z" },
          }),
          action({
            kind: "move_to_done",
            subject: { type: "ticket", id: "t4", title: "AI-4: w" },
            undoneAt: "2026-12-10T11:30:00.000Z",
          }),
        ],
      },
      NOW,
    );
    expect(c.lastDay).toBe(3);
    expect([...c.restartedToday]).toEqual(["t1"]);
    expect([...c.sentBack]).toEqual(["t3"]);
    expect([...c.undone]).toEqual(["t4"]);
    expect([...c.retried]).toEqual([]);
  });

  it("GivenATimeoutSendBack_WhenRead_ThenItIsKeptApartFromNoChangeSendBacks", () => {
    const c = whyContext(true, { actions: [action({ kind: "send_back_timeout" })] }, NOW, false);
    expect([...c.timeoutSentBack]).toEqual(["t1"]);
    expect([...c.sentBack]).toEqual([]);
    expect(c.autoRefine).toBe(false);
    expect(whyContext(true, null, NOW).autoRefine).toBe(true);
  });

  it("GivenRoutineActions_WhenRead_ThenRetriesCountForADayAndOneRefineLeavesATry", () => {
    const c = whyContext(
      true,
      {
        actions: [
          action({ kind: "retry_start" }),
          action({
            kind: "retry_start",
            subject: { type: "ticket", id: "t2", title: "AI-2: y" },
            at: "2026-12-08T00:00:00.000Z",
          }),
          action({
            kind: "refine_again",
            subject: { type: "ticket", id: "t3", title: "AI-3: z" },
            at: "2026-12-01T00:00:00.000Z",
          }),
        ],
      },
      NOW,
    );
    expect([...c.retried]).toEqual(["t1"]);
    // AI-1045: one repair refine of `repairTries` is spent; it counts against the repair cap only.
    expect([...c.refined]).toEqual([]);
    expect(c.repairsLastDay).toBe(0);
  });

  it("GivenTwoRepairRefinesOfATicket_WhenRead_ThenItsTriesAreSpentAndTheSharedCapIsUntouched", () => {
    const repair = (at: string) =>
      action({ kind: "refine_again", subject: { type: "ticket", id: "t3", title: "AI-3: z" }, at });
    const c = whyContext(
      true,
      { actions: [repair("2026-12-01T00:00:00.000Z"), repair(NOW.toISOString())] },
      NOW,
    );
    expect([...c.refined]).toEqual(["t3"]);
    expect(c.repairsLastDay).toBe(1);
    expect(c.lastDay).toBe(0);
  });
});

describe("requiredOpenOf", () => {
  it("GivenOpenQuestions_WhenCounted_ThenOnlyOpenRequiredOnesAndUnnamedOnesCount", () => {
    const b = breakdown(NOW);
    expect(requiredOpenOf(b, new Set(["q1", "q2"]))).toBe(1);
    expect(requiredOpenOf(b, new Set(["q2"]))).toBe(0);
    expect(requiredOpenOf({ ...b, questionIds: ["q1", "q2", "q3"] }, new Set(["q3"]))).toBe(1);
  });
});
