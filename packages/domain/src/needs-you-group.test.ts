import { describe, expect, it } from "vitest";
import { NeedsYouCause, type Question, type Ticket } from "@andy/contracts";
import { groupCountIn, inboxCards, waitingCounts } from "./inbox-order";
import { NEEDS_YOU_GROUPS, needsYouGroupOf } from "./needs-you-group";
import { CAUSE_RULES } from "./needs-you-reason";

const AT = "2026-12-08T00:00:00.000Z";
const flagged = (id: string, reason: Ticket["needsYouReason"], projectId = "ai") =>
  ({
    id,
    projectId,
    key: id.toUpperCase(),
    stage: "in_progress",
    rank: "0001",
    archived: false,
    needsAttention: true,
    needsYouReason: reason,
  }) as Ticket;
const system = (cause: NeedsYouCause): Ticket["needsYouReason"] => ({
  kind: "system",
  cause,
  note: "",
  at: AT,
});
const failed = (platform: boolean): Ticket["needsYouReason"] => ({
  kind: "task_failed",
  step: "build",
  runId: "run-1",
  reason: "It failed",
  logUrl: null,
  at: AT,
  failure: { cause: platform ? "executor_limit" : "checks_failed", evidence: "x", platform },
});

// AI-683: Andy's quick asks (merge, answer) come before failed work and platform problems.
describe("needs-you groups", () => {
  it("GivenEveryCause_WhenRead_ThenEachHasAGroupTheInboxLists", () => {
    const ids = new Set(NEEDS_YOU_GROUPS.map((g) => g.id));
    for (const cause of NeedsYouCause.options) expect(ids).toContain(CAUSE_RULES[cause].group);
  });

  it("GivenFlagsOfEachKind_WhenGrouped_ThenByCauseAndFailedTasksByPlatformFault", () => {
    expect(needsYouGroupOf(flagged("a", system("merge_hold")), 0)).toBe("merge");
    expect(needsYouGroupOf(flagged("a", system("verifying_stuck")), 0)).toBe("act");
    expect(needsYouGroupOf(flagged("a", system("build_cap")), 0)).toBe("failed");
    expect(needsYouGroupOf(flagged("a", failed(false)), 0)).toBe("failed");
    expect(needsYouGroupOf(flagged("a", failed(true)), 0)).toBe("platform");
    // Open questions are an answer to give, whatever flagged the ticket.
    expect(needsYouGroupOf(flagged("a", failed(true)), 1)).toBe("decide");
  });

  it("GivenMixedCards_WhenListed_ThenQuickAsksFirstAndCountsAgreePerGroup", () => {
    const tickets = [
      flagged("platform", failed(true)),
      flagged("failed", failed(false)),
      flagged("merge", system("merge_hold"), "ops"),
      flagged("asked", null),
    ];
    const questions = [
      { id: "q", ticketId: "asked", projectId: "ai", urgency: "normal", createdAt: AT },
    ] as Question[];
    const data = { tickets, questions };
    const { active } = inboxCards(data);
    expect(active.map((c) => [c.ticketId, c.group])).toEqual([
      ["merge", "merge"],
      ["asked", "decide"],
      ["failed", "failed"],
      ["platform", "platform"],
    ]);
    const counts = waitingCounts(data, {
      merges: [{ projectId: "ai" }],
      alerts: [{ projectId: "ai" }],
      configProposals: [{ projectId: null }],
    });
    expect(counts.byGroup).toEqual({
      critical: 0,
      merge: 2,
      decide: 2,
      act: 0,
      security: 1,
      failed: 1,
      platform: 1,
    });
    // The groups add up to the total (no stale cards here) and the To merge row, which is
    // outside it (AI-872).
    expect(Object.values(counts.byGroup).reduce((a, b) => a + b, 0)).toBe(counts.total + 1);
    expect(groupCountIn(counts, "merge", "ai")).toBe(1);
    expect(groupCountIn(counts, "merge", "ops")).toBe(1);
    expect(groupCountIn(counts, "decide", "ai")).toBe(1);
  });

  // AI-901: a blocker that stops all work is pinned above every other kind of ask.
  it("GivenHaltingFlags_WhenGrouped_ThenCriticalFirstWhateverElseTheyHold", () => {
    expect(NEEDS_YOU_GROUPS[0]!.id).toBe("critical");
    for (const cause of ["main_red_fix", "deploy_fix"] as const) {
      expect(needsYouGroupOf(flagged("a", system(cause)), 0)).toBe("critical");
    }
    // AI-1460: a platform fix halts only once several tickets wait on it.
    const platform = flagged("a", system("platform_fix"));
    expect(needsYouGroupOf({ ...platform, title: "Fix platform: x" }, 0)).toBe("platform");
    const wide = { ...platform, title: "Fix platform: several tickets wait: x" };
    expect(needsYouGroupOf(wide, 0)).toBe("critical");
    // A failed task on a fix ticket halts too, open questions or not.
    const fix = { ...flagged("fix", failed(false)), title: "Fix main: ci is red" };
    expect(needsYouGroupOf(fix, 1)).toBe("critical");
    // Done, it no longer blocks anything.
    expect(needsYouGroupOf({ ...fix, stage: "done" }, 0)).toBe("failed");
  });

  it("GivenAFixMergeAndABlocker_WhenCounted_ThenBothCountUnderCritical", () => {
    const counts = waitingCounts(
      { tickets: [], questions: [] },
      {
        merges: [
          { projectId: "ai", ticketTitle: "Fix deploy: deploy failed" },
          { projectId: "ai", ticketTitle: "Add a button" },
        ],
        blockers: [{ projectId: "ai" }, { projectId: null }],
      },
    );
    expect(counts.byGroup.critical).toBe(3);
    expect(counts.byGroup.merge).toBe(1);
    expect(counts.blockers).toBe(2);
    // AI-872: the fix merge blocks all work, so it counts; the other is a To merge row.
    expect(counts.total).toBe(3);
    expect(groupCountIn(counts, "critical", "ai")).toBe(2);
  });
});
