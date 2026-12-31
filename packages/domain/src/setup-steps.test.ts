import { describe, expect, it } from "vitest";
import type {
  Onboarding,
  OnboardingOwner,
  OnboardingStatus,
  OnboardingStepKey,
} from "@andy/contracts";
import {
  andyStepPosition,
  andySteps,
  canOpen,
  setupComplete,
  setupOwners,
  systemSteps,
  waitingOn,
  nextStep,
  setupSteps,
  showsSetupBar,
  stepsLeft,
  type SetupFacts,
} from "./setup-steps";

const ONBOARDING_KEYS: OnboardingStepKey[] = [
  "repo_app",
  "baseline_pr",
  "repo_settings",
  "deploy_env",
  "terraform_environments",
  "reusable_workflows",
  "reviewer_token",
  "agent_environment",
  "model_routing",
  "proving_refine",
  "builds_on",
];

/** An onboarding answer with every step done but the named ones; Andy's as `stepOwner` would say. */
function onboardingFixture(
  statuses: Partial<Record<OnboardingStepKey, OnboardingStatus>> = {},
  owners: Partial<Record<OnboardingStepKey, OnboardingOwner>> = {},
): Onboarding {
  const steps = ONBOARDING_KEYS.map((key) => ({
    key,
    label: key,
    status: statuses[key] ?? "done",
    owner: owners[key] ?? (key === "baseline_pr" || key === "builds_on" ? "andy" : "system"),
  }));
  return { steps, complete: steps.every((s) => s.status === "done") } as unknown as Onboarding;
}

const handDone = onboardingFixture({ proving_refine: "not_yet", builds_on: "not_yet" });
const fresh: SetupFacts = { briefOnDefaultBranch: false, onboarding: handDone };
/** One approved milestone: what approving the first plan change leaves (AI-961). */
const approved = { total: 1, approved: 1 };

describe("setup steps", () => {
  it("GivenTheRunbookAndTheProductSteps_WhenRead_ThenEveryStepShowsInOneOrder", () => {
    expect(setupSteps(fresh).map((s) => s.key)).toEqual([
      "repo_app",
      "baseline_pr",
      "repo_settings",
      "deploy_env",
      "terraform_environments",
      "reusable_workflows",
      "reviewer_token",
      "agent_environment",
      "model_routing",
      "brief",
      "plan",
      "proving_refine",
      "builds_on",
    ]);
  });

  it("GivenANewProject_WhenRead_ThenAndyHasFourCardsAndTheRestAreProgressLines", () => {
    // AI-566: merge the baseline PR, brief, plan, turn builds on.
    expect(andySteps(fresh).map((s) => s.key)).toEqual([
      "baseline_pr",
      "brief",
      "plan",
      "builds_on",
    ]);
    expect(systemSteps(fresh).every((s) => s.state !== "current")).toBe(true);
    expect(andyStepPosition(fresh, "brief")).toEqual({ n: 2, of: 4 });
  });

  it("GivenASystemStepStillRunning_WhenAndysAreDone_ThenNoCardIsCurrentButSetupIsNotComplete", () => {
    const f = {
      ...fresh,
      briefOnDefaultBranch: true,
      milestones: approved,
      onboarding: onboardingFixture({ repo_settings: "not_yet" }),
    };
    expect(nextStep(f)).toBeNull();
    expect(setupComplete(f)).toBe(false);
    expect(showsSetupBar(0, f)).toBe(true);
  });

  it("GivenANewProjectWithoutTheBaseline_WhenRead_ThenTheBaselineStepIsNext", () => {
    const f = { ...fresh, onboarding: onboardingFixture({ baseline_pr: "not_yet" }) };
    expect(nextStep(f)?.key).toBe("baseline_pr");
  });

  it("GivenTheGitHubStepsDone_WhenRead_ThenTheBriefIsNext", () => {
    expect(nextStep(fresh)?.key).toBe("brief");
  });

  it("GivenTheBriefMerged_WhenRead_ThenPlanningIsNext", () => {
    expect(nextStep({ ...fresh, briefOnDefaultBranch: true })?.key).toBe("plan");
  });

  it("GivenUnapprovedMilestones_WhenRead_ThenPlanningIsStillNext", () => {
    const f = { ...fresh, briefOnDefaultBranch: true, milestones: { total: 2, approved: 0 } };
    expect(nextStep(f)?.key).toBe("plan");
  });

  it("GivenAnApprovedPlan_WhenTheRefineRunsOnItsOwn_ThenBuildsOnWaitsForIt", () => {
    const f = { ...fresh, milestones: approved };
    expect(nextStep(f)).toBeNull();
    expect(waitingOn(f)).toMatchObject({
      next: { key: "builds_on" },
      blocker: { key: "proving_refine" },
    });
    const refined = { ...f, onboarding: onboardingFixture({ builds_on: "not_yet" }) };
    expect(nextStep(refined)?.key).toBe("builds_on");
    expect(waitingOn(refined)).toBeNull();
  });

  it("GivenTheBaselineMerged_WhenTheReviewerTokenIsNotWrittenYet_ThenTheBriefWaitsForIt", () => {
    // The brief's PR checks need the reviewer token (AI-566 keeps the old order's gate).
    const f = {
      ...fresh,
      onboarding: onboardingFixture({
        reviewer_token: "not_yet",
        proving_refine: "not_yet",
        builds_on: "not_yet",
      }),
    };
    expect(nextStep(f)).toBeNull();
    expect(waitingOn(f)).toMatchObject({
      next: { key: "brief" },
      blocker: { key: "reviewer_token" },
    });
    expect(canOpen(setupSteps(f).find((s) => s.key === "brief")!)).toBe(false);
  });

  it("GivenATerraformEnvironmentThatDiffers_WhenRead_ThenItsCardComesFirst", () => {
    const onboarding = onboardingFixture(
      { terraform_environments: "not_yet" },
      { terraform_environments: "andy" },
    );
    expect(nextStep({ ...fresh, onboarding })?.key).toBe("terraform_environments");
  });

  it("GivenAnApprovedPlan_WhenTheFirstRefineWaitsForAndy_ThenItIsNext", () => {
    const onboarding = onboardingFixture(
      { proving_refine: "not_yet", builds_on: "not_yet" },
      { proving_refine: "andy" },
    );
    expect(nextStep({ ...fresh, milestones: approved, onboarding })?.key).toBe("proving_refine");
  });

  it("GivenEveryStepDone_WhenRead_ThenNoNextStepAndNoBar", () => {
    const done = { ...fresh, milestones: approved, onboarding: onboardingFixture() };
    expect(nextStep(done)).toBeNull();
    expect(showsSetupBar(0, done)).toBe(false);
  });

  it("GivenAnUnreadableHandStep_WhenRead_ThenLaterHandStepsCanStillBeOpened", () => {
    const f = {
      ...fresh,
      onboarding: onboardingFixture(
        { repo_settings: "unknown", reviewer_token: "not_yet", agent_environment: "not_yet" },
        { repo_settings: "andy", reviewer_token: "andy" },
      ),
    };
    const steps = setupSteps(f);
    expect(steps.find((s) => s.key === "repo_settings")?.state).toBe("current");
    expect(canOpen(steps.find((s) => s.key === "reviewer_token")!)).toBe(true);
    expect(canOpen(steps.find((s) => s.key === "plan")!)).toBe(false);
    // A system step is a progress line: never opened as a card.
    expect(canOpen(steps.find((s) => s.key === "agent_environment")!)).toBe(false);
  });

  it("GivenAnApprovedMilestone_WhenRead_ThenBriefAndPlanAreDone", () => {
    // AI-747: a project planned before this path; AI-961: or an approved plan change.
    const state = (f: SetupFacts, key: string) => setupSteps(f).find((s) => s.key === key)?.state;
    const older = {
      ...fresh,
      onboarding: onboardingFixture(),
      milestones: { total: 3, approved: 2 },
    };
    expect(state(older, "brief")).toBe("done");
    expect(state(older, "plan")).toBe("done");
    expect(setupComplete(older)).toBe(true);
    // Unread milestones: not done.
    expect(state({ ...older, milestones: null }, "plan")).not.toBe("done");
  });

  it("GivenStoryTicketsAndNoPlan_WhenSetupIsUnfinished_ThenTheBoardShowsNoBar", () => {
    expect(showsSetupBar(3, fresh)).toBe(false);
    expect(showsSetupBar(0, fresh)).toBe(true);
  });

  it("GivenStoryTicketsAndAPlan_WhenSetupIsUnfinished_ThenTheBarStaysWithTheStepsLeft", () => {
    // AI-430: the last steps come after the first stories, so stories don't hide the bar.
    const planned = { ...fresh, milestones: approved };
    expect(showsSetupBar(3, planned)).toBe(true);
    expect(stepsLeft(planned)).toBe(setupSteps(planned).filter((s) => s.state !== "done").length);
    expect(stepsLeft(planned)).toBeGreaterThan(0);
    const done = { ...planned, onboarding: onboardingFixture() };
    expect(showsSetupBar(3, done)).toBe(false);
    expect(stepsLeft(done)).toBe(0);
  });
});

describe("setupOwners (AI-566)", () => {
  it("GivenAnOnboardingRead_WhenAsked_ThenEveryStepInOrderWithTheProductStepsAndys", () => {
    const owners = setupOwners(handDone);
    expect(owners.map((o) => o.step)).toEqual(setupSteps(fresh).map((s) => s.key));
    expect(owners.filter((o) => o.owner === "andy").map((o) => o.step)).toEqual([
      "baseline_pr",
      "brief",
      "plan",
      "builds_on",
    ]);
  });
});
