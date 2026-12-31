import type { HeadCheck, RequiredCheck } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { assessChecks, decideGate } from "./gate";
import { readyForAndysMerge, notReadyWhy } from "./merge-hold-flags";
import { queueStateOf } from "./merge-queue";
import { missingCheckNote } from "./missing-check-flag";
import { MISSING_CHECK_AFTER_MS, missingRequiredChecks } from "./missing-checks";
import { branchRulesUrl, needsYouAction, needsYouAdvice } from "./needs-you-reason";
import { prWaitOf } from "./pr-wait";

const FINISHED = "2026-12-01T12:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(FINISHED) + ms);
const LATE = at(MISSING_CHECK_AFTER_MS);
const EARLY = at(MISSING_CHECK_AFTER_MS - 1);

const run = (
  name: string,
  conclusion: HeadCheck["conclusion"] = "success",
  status: HeadCheck["status"] = "completed",
  completedAt: string | null = status === "completed" ? FINISHED : null,
): HeadCheck => ({ name, status, conclusion, sourceId: "15368", id: null, completedAt });
const listing = (items: HeadCheck[], complete = true) => ({ items, complete });

// MEDI's PR #144: branch rules still require `check-go`, which no workflow runs any more.
const REQUIRED: RequiredCheck[] = [
  { name: "ci", sourceId: "15368" },
  { name: "check-go", sourceId: "15368" },
  { name: "adversarial-review", sourceId: "15368" },
  { name: "security-review", sourceId: "15368" },
];
const PR_144 = [run("ci"), run("adversarial-review"), run("security-review")];
const CI_ONLY = REQUIRED.filter((r) => !r.name.endsWith("-review"));

describe("missingRequiredChecks", () => {
  it("GivenARequiredCheckSilentPastTheWait_WhenAsked_ThenItIsNamed", () => {
    expect(missingRequiredChecks(CI_ONLY, listing(PR_144), LATE)).toEqual(["check-go"]);
  });

  it("GivenTooEarlyAnotherCheckRunningOrAnUnreadListing_WhenAsked_ThenNothingIsMissing", () => {
    expect(missingRequiredChecks(CI_ONLY, listing(PR_144), EARLY)).toEqual([]);
    const running = [...PR_144, run("lint", null, "in_progress")];
    expect(missingRequiredChecks(CI_ONLY, listing(running), LATE)).toEqual([]);
    expect(missingRequiredChecks(CI_ONLY, listing(PR_144, false), LATE)).toEqual([]);
    expect(missingRequiredChecks(CI_ONLY, listing([]), LATE)).toEqual([]);
  });

  it("GivenAnInfraPrsPlanStillWaitingForAndy_WhenAsked_ThenTheSilentCheckIsStillNamed", () => {
    // AI-1451: the wait can last days, so it doesn't count as a check still running.
    const waiting = run("plan-approval", null, "queued");
    expect(missingRequiredChecks(CI_ONLY, listing([...PR_144, waiting]), LATE)).toEqual([
      "check-go",
    ]);
    expect(missingRequiredChecks(CI_ONLY, listing([waiting]), LATE)).toEqual([]);
  });

  it("GivenAFinishTimeThatCannotBeRead_WhenAsked_ThenNothingIsMissing", () => {
    const unread = [run("ci", "success", "completed", null)];
    expect(missingRequiredChecks(CI_ONLY, listing(unread), LATE)).toEqual([]);
  });

  it("GivenTheCheckFromAnUntrustedReporterOnly_WhenAsked_ThenItIsStillMissing", () => {
    const forged = [...PR_144, { ...run("check-go"), sourceId: "999" }];
    expect(missingRequiredChecks(CI_ONLY, listing(forged), LATE)).toEqual(["check-go"]);
  });
});

describe("the merge check with a missing required check (PR #144)", () => {
  const facts = (required: RequiredCheck[], now?: Date) => ({
    verification: [{ command: "pnpm test", passed: true, output: "ok" }],
    draft: false,
    intoDefaultBranch: true,
    files: { items: [{ path: "src/a.ts", previousPath: null }], complete: true },
    codeowners: [],
    required,
    checks: listing(PR_144),
    now,
  });

  it("GivenAPrHeldOnlyByANeverReportedCheck_WhenJudged_ThenMissingNotRunningAndItStillBlocks", () => {
    const decision = decideGate(facts(REQUIRED, LATE));
    expect(decision).toMatchObject({
      wouldAutoMerge: false,
      reasons: ["required_check_missing"],
      missingChecks: ["check-go"],
      flag: false,
    });
  });

  it("GivenTheWaitNotOverOrNoClock_WhenJudged_ThenTheChecksArePending", () => {
    expect(decideGate(facts(REQUIRED, EARLY)).reasons).toEqual(["checks_pending"]);
    expect(assessChecks(REQUIRED, listing(PR_144)).reasons).toEqual(["checks_pending"]);
  });

  it("GivenTheRequiredListDropsTheCheck_WhenJudged_ThenItPasses", () => {
    const dropped = REQUIRED.filter((r) => r.name !== "check-go");
    expect(decideGate(facts(dropped, LATE))).toMatchObject({ wouldAutoMerge: true, reasons: [] });
  });

  it("GivenAMissingCheck_WhenTheQueueAndBoardRead_ThenTheQueueDropsItAndTheCardNamesIt", () => {
    const wait = { verdict: "wait" as const, reasons: ["gate_not_clean" as const] };
    expect(queueStateOf(wait, ["required_check_missing"])).toBe("ineligible");
    expect(prWaitOf({ ...wait, gateReasons: ["required_check_missing"], source: "agent" })).toEqual(
      { kind: "unknown", text: "a required check never reported" },
    );
    expect(readyForAndysMerge(["protected_path", "required_check_missing"], [])).toBe(false);
    expect(notReadyWhy(["protected_path", "required_check_missing"], [])).toBe(
      "a required check never reported",
    );
  });
});

describe("the required_check_missing Needs-you flag", () => {
  const PR = { number: 144, url: "https://github.com/acme/medi/pull/144" };

  it("GivenAFlag_WhenActed_ThenItOpensTheRepositorysBranchRules", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: {
        kind: "system",
        cause: "required_check_missing",
        note: missingCheckNote(144, ["check-go"]),
        at: FINISHED,
      },
    })!;
    expect(advice.headline).toBe("A required check never reported on its PR");
    expect(needsYouAction(advice, PR)).toEqual({
      kind: "link",
      label: "Open the branch rules",
      url: "https://github.com/acme/medi/settings/rules",
    });
    expect(needsYouAction(advice, null)).toBeNull();
  });

  it("GivenANonGithubUrl_WhenAskedForRules_ThenNone", () => {
    expect(branchRulesUrl("https://example.com/a/b/pull/1")).toBeNull();
    expect(branchRulesUrl("https://github.com/a/b/pull/1/files")).toBeNull();
  });

  it("GivenManyOrLongNames_WhenNoted_ThenTheNoteNamesFiveAndCutsEach", () => {
    const note = missingCheckNote(9, ["a", "b", "c", "d", "e", "f", "g"]);
    expect(note).toContain("PR #9 waits on the required checks `a`, `b`, `c`, `d`, `e` and 2 more");
    expect(missingCheckNote(9, ["x".repeat(200)])).toContain(`\`${"x".repeat(80)}\`,`);
    expect(missingCheckNote(9, ["check-go"])).toContain("the required check `check-go`, which");
  });
});
