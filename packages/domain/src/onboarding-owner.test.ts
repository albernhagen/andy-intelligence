import type { OnboardingStep, ProvingRefine } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { stepOwner } from "./onboarding-owner";

/** AI-566: which setup steps are the system's progress lines and which are Andy's cards. */

const refine: ProvingRefine = {
  runId: null,
  ticketKey: null,
  status: "none",
  url: null,
  error: null,
  candidate: null,
};

type Step = Omit<OnboardingStep, "owner" | "label">;
const step = (over: Partial<Step> & Pick<Step, "key">): Step => ({
  instruction: "x",
  commands: [],
  link: null,
  how: "live",
  checks: [{ label: "c", status: "not_yet", detail: "d" }],
  marked: null,
  status: "not_yet",
  ...over,
});
const MARK = { by: "andy@example.com", at: "2026-12-06T00:00:00.000Z" };

describe("stepOwner", () => {
  it.each(["repo_settings", "reusable_workflows", "agent_environment"] as const)(
    "GivenTheAppDoes%s_WhenNotYetDone_ThenItIsTheSystems",
    (key) => {
      expect(stepOwner(step({ key }), refine, true)).toBe("system");
    },
  );

  it.each(["baseline_pr", "builds_on"] as const)(
    "Given%s_WhenDoneOrNot_ThenItIsAlwaysAndys",
    (key) => {
      expect(stepOwner(step({ key }), refine, true)).toBe("andy");
      expect(stepOwner(step({ key, status: "done" }), refine, true)).toBe("andy");
    },
  );

  it("GivenTheRepoAndApp_WhenTheAppCantSeeTheRepo_ThenInstallingItIsAndys", () => {
    expect(stepOwner(step({ key: "repo_app" }), refine, true)).toBe("andy");
    expect(stepOwner(step({ key: "repo_app", status: "done" }), refine, true)).toBe("system");
  });

  it("GivenACommandToRun_WhenDecided_ThenItIsAndys", () => {
    const commands = [{ label: "Set the token secrets", text: "npx … token o/r" }];
    expect(stepOwner(step({ key: "reviewer_token", commands }), refine, true)).toBe("andy");
  });

  it("GivenAHandStep_WhenDecided_ThenItIsAndys", () => {
    expect(stepOwner(step({ key: "deploy_env", how: "hand" }), refine, true)).toBe("andy");
  });

  it("GivenAnUnreadableMarkableStep_WhenDecided_ThenAndyConfirmsIt", () => {
    const s = step({ key: "repo_settings", status: "unknown" });
    expect(stepOwner(s, refine, true)).toBe("andy");
  });

  it("GivenAStepAndyMarked_WhenDone_ThenItStaysHis", () => {
    const s = step({ key: "reusable_workflows", status: "done", marked: MARK });
    expect(stepOwner(s, refine, true)).toBe("andy");
  });

  it("GivenABothStep_WhenItsLivePartIsDone_ThenOnlyAndysMarkFinishesIt", () => {
    const live = [{ label: "env", status: "done" as const, detail: null }];
    expect(
      stepOwner(step({ key: "agent_environment", how: "both", checks: live }), refine, true),
    ).toBe("andy");
    expect(stepOwner(step({ key: "agent_environment", how: "both" }), refine, true)).toBe("system");
  });

  it("GivenModelRouting_WhenSavedOrNot_ThenOnlyAFailedSaveIsAndys", () => {
    expect(stepOwner(step({ key: "model_routing", status: "done" }), refine, true)).toBe("system");
    expect(stepOwner(step({ key: "model_routing" }), refine, true)).toBe("andy");
  });

  it("GivenTheFirstRefine_WhenATicketWaitsInUpNext_ThenItIsAndysOnlyIfNothingStartsIt", () => {
    const candidate = { id: "t1", key: "WID-1", title: "First" };
    const waiting = { ...refine, candidate };
    const refineStep = step({ key: "proving_refine" });
    // Just approved, auto-refine on: it starts by itself, so no card flickers in.
    expect(stepOwner(refineStep, waiting, true)).toBe("system");
    expect(stepOwner(refineStep, waiting, false)).toBe("andy");
    expect(stepOwner(refineStep, { ...waiting, status: "failed" }, true)).toBe("andy");
    expect(stepOwner(refineStep, { ...waiting, status: "running" }, false)).toBe("system");
    expect(stepOwner(refineStep, refine, false)).toBe("system");
  });
});
