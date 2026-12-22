import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BuildsOff, DomainError, GitHubLimited, NoRoute, SlotFull } from "./errors";
import { DISPATCH_FAILED_TEXT } from "./runs";
import { needsYouAction, needsYouAdvice } from "./needs-you-reason";
import {
  firstDispatchFailure,
  START_CODE_RULES,
  startFailureOf,
  startRefusalOf,
} from "./start-refusal";

describe("startRefusalOf (AI-868)", () => {
  it("GivenEachKindOfStartError_WhenClassified_ThenItsRefusal", () => {
    expect(startRefusalOf(new NoRoute("not_buildable", "no route", false))).toBe("routing");
    expect(startRefusalOf(new NoRoute("not_refinable", "no route", true))).toBe("model_pin");
    expect(startRefusalOf(new BuildsOff("AI"))).toBe("builds_off");
    expect(startRefusalOf(new DomainError("dispatch_failed", DISPATCH_FAILED_TEXT))).toBe(
      "dispatch",
    );
    for (const err of [
      new SlotFull("full"),
      new GitHubLimited(new Date()),
      new DomainError("spend_cap", "cap"),
      new DomainError("quota_reserve", "reserve"),
      new DomainError("reservation_limit", "limit"),
    ]) {
      expect(startRefusalOf(err), err.code).toBe("cap");
    }
  });

  it("GivenAnotherRefusal_WhenClassified_ThenNone", () => {
    expect(startRefusalOf(new DomainError("invalid_repo", "no repo"))).toBeNull();
    expect(startRefusalOf(new DomainError("not_buildable", "ticket changed"))).toBeNull();
    expect(startRefusalOf(new Error("boom"))).toBeNull();
  });
});

describe("startFailureOf (AI-868)", () => {
  const reason = (note: string, start?: { refusedBy: "cap"; step: "refine" }) => ({
    cause: "start_failed" as const,
    note,
    ...(start ? { start } : {}),
  });

  it("GivenAStoredRefusal_WhenRead_ThenItWins", () => {
    expect(startFailureOf(reason("anything", { refusedBy: "cap", step: "refine" }))).toEqual({
      refusedBy: "cap",
      step: "refine",
    });
  });

  it("GivenAFlagStoredBeforeIt_WhenRead_ThenTheNoteDecidesKindAndStep", () => {
    expect(
      startFailureOf(
        reason(`Refine couldn't start: ${DISPATCH_FAILED_TEXT}: 403. Start it again.`),
      ),
    ).toEqual({ refusedBy: "dispatch", step: "refine" });
    expect(
      startFailureOf(reason("Couldn't start a build task: no usable route for the m tier.")),
    ).toEqual({ refusedBy: "routing", step: "build" });
  });

  it("GivenAFlagWrittenSinceWithNoneOfTheFive_WhenRead_ThenNullNotRouting", () => {
    expect(
      startFailureOf({
        ...reason("Couldn't start a build task: no usable route for the m tier."),
        startRecorded: true,
      }),
    ).toBeNull();
  });

  it("GivenAnotherCause_WhenRead_ThenNull", () => {
    expect(startFailureOf({ cause: "build_cap", note: "x" })).toBeNull();
  });
});

describe("firstDispatchFailure (AI-931)", () => {
  const failed = (step: "build" | "refine") => ({
    step,
    executor: null,
    error: "starting it failed: GitHub 502",
  });
  const ended = { step: "build" as const, executor: null, error: "task failed" };

  it("lets the first dispatch error retry on a later pass", () => {
    expect(firstDispatchFailure([failed("build")], "build")).toBe(true);
  });

  it("flags the second in a row", () => {
    expect(firstDispatchFailure([failed("build"), failed("build")], "build")).toBe(false);
  });

  it("counts only the step's own runs", () => {
    expect(firstDispatchFailure([failed("build"), failed("refine")], "build")).toBe(true);
  });

  it("starts counting again after a run that ended another way", () => {
    expect(firstDispatchFailure([failed("build"), ended, failed("build")], "build")).toBe(true);
  });
});

describe("START_CODE_RULES (AI-660)", () => {
  // Codes read from the source of the start paths, so a new code with no action fails here.
  const START_FILES = [
    "runs/start.ts",
    "runs/tasks.ts",
    "runs/ticket-checks.ts",
    "runs/base.ts",
    "runs/dispatch.ts",
    "runs/queued.ts",
    "spend-gate.ts",
    "errors.ts",
  ];
  const sourceCodes = (): string[] => {
    const found = new Set<string>();
    for (const file of START_FILES) {
      const text = readFileSync(join(__dirname, file), "utf8");
      for (const m of text.matchAll(/(?:DomainError\(|super\()\s*"([a-z_]+)"/g)) found.add(m[1]!);
    }
    return [...found];
  };
  const START_CODES = sourceCodes();

  it("GivenTheStartSources_WhenScanned_ThenCodesAreFound", () => {
    expect(START_CODES).toEqual(expect.arrayContaining(["run_limit", "not_buildable", "paused"]));
  });

  it("GivenAStartErrorCode_WhenLooked_ThenItHasAnActionThatIsNotModelSettings", () => {
    for (const code of START_CODES) {
      const rule = START_CODE_RULES[code];
      expect(rule, `${code} has no action`).toBeDefined();
      const action = rule?.action("build");
      if (code !== "no_route") {
        expect(action, code).not.toMatchObject({ kind: "settings", section: "models" });
      }
    }
  });

  it("GivenAFlagStoringDorNotMet_WhenAdvised_ThenItOffersRefineNotModelSettings", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      type: "feature",
      stage: "backlog",
      needsYouReason: {
        kind: "system",
        cause: "start_failed",
        note: "Refine couldn't start: not ready",
        at: "2026-12-22T00:00:00.000Z",
        startRecorded: true,
        startCode: "dor_not_met",
      },
    } as never);
    expect(advice && needsYouAction(advice, null)).toEqual({
      kind: "refine_chat",
      label: "Refine with Claude",
    });
  });
});
