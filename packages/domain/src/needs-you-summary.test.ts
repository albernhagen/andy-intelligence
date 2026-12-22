import { describe, expect, it } from "vitest";
import { NeedsYouCause, type Question, type Ticket } from "@andy/contracts";
import { summaryIn, waitingCounts } from "./inbox-order";
import { CAUSE_RULES } from "./needs-you-reason";
import {
  ROUTINE_CAUSES,
  ROUTINE_CLUSTERS,
  routineClusterOf,
  summaryText,
} from "./needs-you-summary";

const AT = "2026-12-14T00:00:00.000Z";
const flagged = (id: string, reason: Ticket["needsYouReason"], projectId = "ai", title = id) =>
  ({
    id,
    projectId,
    key: id.toUpperCase(),
    title,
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
const failed: Ticket["needsYouReason"] = {
  kind: "task_failed",
  step: "build",
  runId: "run-1",
  reason: "It failed",
  logUrl: null,
  at: AT,
  failure: { cause: "checks_failed", evidence: "x", platform: false },
};

// AI-923: Andy's Dec 14 digest counted 47 rows; 41 were routine clusters.
describe("needs-you summary", () => {
  it("GivenEveryRoutineCause_WhenRead_ThenItsInboxGroupIsItsClusters", () => {
    const groupOf = new Map(ROUTINE_CLUSTERS.map((c) => [c.id, c.group]));
    for (const cause of NeedsYouCause.options) {
      const cluster = ROUTINE_CAUSES[cause];
      if (cluster) expect(groupOf.get(cluster), cause).toBe(CAUSE_RULES[cause].group);
    }
  });

  it("GivenJudgementRows_WhenClustered_ThenNone", () => {
    expect(routineClusterOf(flagged("a", system("merge_hold")), 0)).toBeNull();
    expect(routineClusterOf(flagged("a", failed), 0)).toBeNull();
    expect(routineClusterOf(flagged("a", system("todo")), 0)).toBeNull();
    // Open questions are an answer to give, whatever flagged it.
    expect(routineClusterOf(flagged("a", system("not_ready")), 1)).toBeNull();
    // A halting fix (AI-901) is never routine.
    expect(
      routineClusterOf(flagged("a", system("platform_fix"), "ai", "Fix platform: x"), 0),
    ).toBeNull();
    expect(routineClusterOf(flagged("a", system("not_ready")), 0)).toBe("not_ready");
    expect(routineClusterOf(flagged("a", system("start_failed")), 0)).toBe("could_not_start");
    expect(routineClusterOf(flagged("a", system("pr_unowned")), 0)).toBe("unowned_prs");
  });

  it("GivenMixedRows_WhenSummarized_ThenPartsAddUpToTheCountPerScope", () => {
    const tickets = [
      flagged("blocker", system("platform_fix"), "ai", "Fix platform: limit"),
      flagged("failed", failed),
      flagged("nr1", system("not_ready")),
      flagged("nr2", system("not_ready"), "medi"),
      flagged("cs", system("start_failed")),
      flagged("pr", system("pr_unowned")),
      flagged("asked", null),
      { ...flagged("done", null), stage: "done" } as Ticket,
    ];
    const questions = ["asked", "done"].map(
      (ticketId) =>
        ({
          id: `q-${ticketId}`,
          ticketId,
          projectId: "ai",
          urgency: "normal",
          createdAt: AT,
        }) as Question,
    );
    const counts = waitingCounts(
      { questions, tickets },
      {
        configProposals: [{ projectId: "ai" }, { projectId: null }],
        merges: [{ projectId: "ai", ticketTitle: "Ship it" }],
      },
    );
    const all = summaryIn(counts);
    expect(all.judgement + all.routine).toBe(counts.total);
    expect(all.lines.map((l) => l.text)).toEqual([
      "1 item blocking all work",
      "1 answer or approval",
      "1 failed task to look into",
      "2 tickets not ready to build",
      "1 task that couldn't start",
      "1 PR no ticket owns",
      "2 config proposals",
      "1 finished ticket with questions left",
    ]);
    // AI-872: the PR to merge is listed under To merge, in no part of the summary.
    expect(all.headline).toBe("3 need your judgement; 7 are routine.");
    expect(summaryText(all)[2]).toMatch(/^Routine: 2 tickets not ready to build, /);

    const medi = summaryIn(counts, "medi");
    expect(medi).toMatchObject({
      judgement: 0,
      routine: 1,
      headline: "0 need your judgement; 1 is routine.",
    });
    const ai = summaryIn(counts, "ai");
    expect(ai.judgement + ai.routine).toBe(counts.byProject.get("ai"));
  });

  it("GivenGitHubsLimitRow_WhenSummarized_ThenRoutineNotJudgement", () => {
    // AI-917: the limit clears itself; a red main still needs Andy.
    const s = summaryIn(
      waitingCounts(
        { questions: [], tickets: [] },
        {
          blockers: [
            { projectId: null, cause: "github_limited" },
            { projectId: "ai", cause: "main_red" },
          ],
        },
      ),
    );
    expect(s).toMatchObject({ judgement: 1, routine: 1 });
    expect(s.lines).toContainEqual(
      expect.objectContaining({ kind: "routine", id: "github_limit", group: "critical" }),
    );
  });

  it("GivenNothing_WhenSummarized_ThenNoLines", () => {
    const s = summaryIn(waitingCounts({ questions: [], tickets: [] }));
    expect(s).toMatchObject({
      judgement: 0,
      routine: 0,
      lines: [],
      headline: "Nothing needs you.",
    });
    expect(summaryText(s)).toEqual(["Nothing needs you."]);
  });
});
