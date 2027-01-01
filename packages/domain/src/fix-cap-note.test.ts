import { NEEDS_YOU_NOTE_MAX, type FixOutcome, type Run, type RunBlocker } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { FRESH_BUILD_SPENT } from "./fresh-build-marks";
import { fixCapCourse, fixCapNote, fixCapUse, type FixCapNoteInput } from "./fix-cap-note";

/** A fix task with the fields the note reads; `at` orders it (minutes past noon). */
function fix(
  at: number,
  summary: string | null,
  outcome: FixOutcome | null = "fixed",
  over: { blockers?: RunBlocker[]; failure?: Run["failure"]; checks?: string[] } = {},
): Run {
  return {
    id: `fix-${at}`,
    step: "fix",
    createdAt: new Date(Date.UTC(2026, 11, 22, 12, at)).toISOString(),
    summary,
    blockers: over.blockers ?? [],
    failure: over.failure ?? null,
    fixRun: { outcome, checks: over.checks ?? ["ci"], reason: null },
  } as unknown as Run;
}

function note(counted: Run[], over: Partial<FixCapNoteInput> = {}): string {
  return fixCapNote({
    number: 40,
    names: ["ci"],
    behind: "",
    findings: "",
    fixes: counted,
    reviewOnly: false,
    spent: false,
    ...over,
  });
}

const stored = (text: string, spent: boolean) =>
  spent ? `${FRESH_BUILD_SPENT} ${text[0]?.toUpperCase()}${text.slice(1)}` : text;

describe("fixCapNote (AI-996)", () => {
  it("GivenTwoFixTasks_WhenTheCapIsReached_ThenTheNoteListsChecksEachSummaryOldestFirstAndOneCourse", () => {
    // The store lists newest first.
    const text = note([fix(5, "Raised the timeout."), fix(1, "Fixed the type error in a.ts.")], {
      names: ["ci", "e2e"],
    });
    expect(text).toBe(
      "checks still fail on PR #40 after 2 fix tasks (ci, e2e). Fix tasks, oldest first: (1) Fixed the type error in a.ts (2) Raised the timeout. No more fix tasks start for this PR. Proposed course: split the ticket; each fix task pushed a fix and the checks failed again, so the change is likely too big for one PR.",
    );
  });

  it("GivenAnUncountedRetryAfterMainWasFixed_WhenTheCapIsReached_ThenTheNoteStatesAllThreeThatRan", () => {
    const text = note([fix(1, "One."), fix(2, "Two."), fix(3, "Three.")]);
    expect(text).toContain("after 3 fix tasks (ci).");
    expect(text).toContain("(1) One (2) Two (3) Three.");
  });

  it("GivenAFixTaskWithNoSummary_WhenTheNoteIsWritten_ThenItSaysThatAttemptLeftNoSummary", () => {
    const text = note([fix(1, "Tried a.ts."), fix(2, null, null)]);
    expect(text).toContain("(1) Tried a.ts (2) left no summary.");
  });

  it("GivenASandboxBlockerInAnyFixTask_WhenTheCourseIsChosen_ThenItIsAPlatformFixTicket", () => {
    const blocked = fix(3, "Could not pin the image.", "not_fixed", {
      blockers: [{ kind: "sandbox_network", detail: "registry-1.docker.io: 403 from the proxy" }],
    });
    const counted = [fix(1, "Fixed lint."), fix(2, "Fixed tests.")];
    expect(fixCapCourse(counted, [...counted, blocked], false)).toBe("platform_fix");
    expect(fixCapCourse([blocked], [blocked], true)).toBe("platform_fix");
    expect(note(counted, { fixes: [...counted, blocked] })).toContain(
      "Proposed course: file a platform fix ticket; a fix task was blocked by the sandbox or platform (registry-1.docker.io: 403 from the proxy).",
    );
  });

  it("GivenAPlatformFailureWithoutABlocker_WhenTheCourseIsChosen_ThenItIsAPlatformFixTicket", () => {
    const failed = fix(1, null, null, {
      failure: { cause: "sandbox_blocked", evidence: "gcr.io refused", platform: true },
    });
    expect(fixCapCourse([failed], [failed], false)).toBe("platform_fix");
    expect(note([failed])).toContain("(gcr.io refused).");
  });

  it("GivenAnOtherKindOfBlocker_WhenTheCourseIsChosen_ThenItIsNotAPlatformFix", () => {
    const run = fix(1, "s", "not_fixed", { blockers: [{ kind: "other", detail: "flaky test" }] });
    expect(fixCapCourse([run], [run], false)).toBe("andy_step");
  });

  it("GivenReviewFindingsAlone_WhenTheCourseIsChosen_ThenItChangesTheAcceptanceCriteria", () => {
    const runs = [fix(1, "a", "fixed"), fix(2, "b", "answered")];
    expect(fixCapCourse(runs, runs, true)).toBe("change_criteria");
    expect(note(runs, { reviewOnly: true })).toContain(
      "Proposed course: change the ticket's acceptance criteria to settle the open findings, then rerun the review.",
    );
  });

  it("GivenAFixTaskThatCouldNotFix_WhenTheCourseIsChosen_ThenItIsAStepForAndyByTheFreshBuild", () => {
    const runs = [fix(1, "a", "fixed"), fix(2, "b", "not_fixed")];
    expect(fixCapCourse(runs, runs, false)).toBe("andy_step");
    expect(fixCapCourse([], [], false)).toBe("andy_step");
    expect(note(runs)).toMatch(
      /Proposed course: close the PR and build fresh from main, or fix the branch by hand\.$/,
    );
    expect(note(runs, { spent: true })).toMatch(
      /Proposed course: fix the branch by hand or close the PR\.$/,
    );
  });

  it.each([false, true])(
    "GivenLongSummaries_WhenTheNoteWouldPassTheLimit_ThenSummariesAreCutAndChecksAndCourseStayWhole (spent %s)",
    (spent) => {
      const runs = [fix(1, "a".repeat(900)), fix(2, "short one"), fix(3, "b".repeat(400))];
      const text = note(runs, {
        names: ["ci", "e2e", "security-review"],
        findings: " Open findings: Missing test.",
        spent,
      });
      const all = stored(text, spent);
      expect(all.length).toBeLessThanOrEqual(NEEDS_YOU_NOTE_MAX);
      expect(text).toContain("after 3 fix tasks (ci, e2e, security-review).");
      expect(text).toContain(" Open findings: Missing test.");
      expect(text).toContain("(2) short one (3) bbb");
      expect(text).toMatch(/a…/);
      expect(text).toMatch(/b…/);
      expect(text).toMatch(/Proposed course: split the ticket; .* too big for one PR\.$/);
      if (spent) expect(all.startsWith(FRESH_BUILD_SPENT)).toBe(true);
    },
  );

  it("GivenFindingsTooLongForTheLimit_WhenTheNoteIsWritten_ThenTheFindingsAreCutAfterTheSummaries", () => {
    const review = fix(1, "x".repeat(300), "fixed", { checks: ["adversarial-review"] });
    const text = note([review, fix(0, "A CI fix, not listed at the review cap.")], {
      findings: ` Open findings: ${"f".repeat(700)}.`,
      reviewOnly: true,
    });
    expect(text.length).toBeLessThanOrEqual(NEEDS_YOU_NOTE_MAX);
    expect(text).toMatch(/oldest first: \(1\) x{39}…\./);
    expect(text).not.toContain("A CI fix");
    expect(text).toMatch(/f…/);
    expect(text).toMatch(/then rerun the review\.$/);
  });

  it("GivenTicketsBehindThePr_WhenTheNoteIsCut_ThenTheyStayWhole", () => {
    const behind = " 7 tickets wait on its files: AI-2, AI-3, AI-4, AI-5, AI-6 and 2 more.";
    const text = note([fix(1, "a".repeat(900)), fix(2, "b".repeat(900))], { behind, spent: true });
    expect(text).toContain(behind);
    expect(stored(text, true).length).toBeLessThanOrEqual(NEEDS_YOU_NOTE_MAX);
  });

  it("GivenShortSummaries_WhenTheNoteFits_ThenNothingIsCut", () => {
    expect(note([fix(1, "Fixed it. ")])).not.toContain("…");
  });
});

describe("fixCapUse", () => {
  it("GivenFixesRetriedAfterMainFixedTheirTests_WhenCounted_ThenOnlyThePrsFirstOneIsFree", () => {
    const retried = (id: string, mainRetryAt: string | null = "x") =>
      ({ id, step: "fix", fixRun: { checks: ["ci"], mainRetryAt } }) as unknown as Run;
    const fixes = [retried("f3"), retried("f2"), retried("f1", null)];
    expect(fixCapUse(fixes.slice(1), false).used).toBe(1);
    expect(fixCapUse(fixes, false)).toEqual({ used: 2, cap: 2 });
  });
});
