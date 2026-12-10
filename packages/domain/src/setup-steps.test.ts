import { describe, expect, it } from "vitest";
import type {
  Onboarding,
  OnboardingOwner,
  OnboardingStatus,
  OnboardingStepKey,
  ProjectPlan,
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

const plan = (status: ProjectPlan["status"]) => ({ status }) as ProjectPlan;
const ONBOARDING_KEYS: OnboardingStepKey[] = [
  "repo_app",
  "baseline_pr",
  "repo_settings",
  "deploy_env",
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
const fresh: SetupFacts = { briefOnDefaultBranch: false, plan: null, onboarding: handDone };

describe("setup steps", () => {
  it("GivenTheRunbookAndTheProductSteps_WhenRead_ThenEveryStepShowsInOneOrder", () => {
    expect(setupSteps(fresh).map((s) => s.key)).toEqual([
      "repo_app",
      "baseline_pr",
      "repo_settings",
      "deploy_env",
      "reusable_workflows",
      "reviewer_token",
      "agent_environment",
      "model_routing",
      "brief",
      "plan",
      "approve",
      "proving_refine",
      "builds_on",
    ]);
  });

  it("GivenANewProject_WhenRead_ThenAndyHasFiveCardsAndTheRestAreProgressLines", () => {
    // AI-566: merge the baseline PR, brief, plan, approve, turn builds on.
    expect(andySteps(fresh).map((s) => s.key)).toEqual([
      "baseline_pr",
      "brief",
      "plan",
      "approve",
      "builds_on",
    ]);
    expect(systemSteps(fresh).every((s) => s.state !== "current")).toBe(true);
    expect(andyStepPosition(fresh, "brief")).toEqual({ n: 2, of: 5 });
  });

  it("GivenASystemStepStillRunning_WhenAndysAreDone_ThenNoCardIsCurrentButSetupIsNotComplete", () => {
    const f = {
      ...fresh,
      briefOnDefaultBranch: true,
      plan: plan("approved"),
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

  it("GivenAProposedPlan_WhenRead_ThenApprovalIsNextEvenIfTheBriefCantBeRead", () => {
    expect(nextStep({ ...fresh, briefOnDefaultBranch: null, plan: plan("proposed") })?.key).toBe(
      "approve",
    );
  });

  it("GivenARejectedPlan_WhenRead_ThenPlanningIsNextAgain", () => {
    expect(nextStep({ ...fresh, briefOnDefaultBranch: true, plan: plan("rejected") })?.key).toBe(
      "plan",
    );
  });

  it("GivenAnApprovedPlan_WhenTheRefineRunsOnItsOwn_ThenBuildsOnWaitsForIt", () => {
    const f = { ...fresh, plan: plan("approved") };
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

  it("GivenAnApprovedPlan_WhenTheFirstRefineWaitsForAndy_ThenItIsNext", () => {
    const onboarding = onboardingFixture(
      { proving_refine: "not_yet", builds_on: "not_yet" },
      { proving_refine: "andy" },
    );
    expect(nextStep({ ...fresh, plan: plan("approved"), onboarding })?.key).toBe("proving_refine");
  });

  it("GivenEveryStepDone_WhenRead_ThenNoNextStepAndNoBar", () => {
    const done = { ...fresh, plan: plan("approved"), onboarding: onboardingFixture() };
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

  it("GivenMilestonesOnTheRoadmapAndNoStoredPlan_WhenRead_ThenPlanAndApproveAreDone", () => {
    // AI-747: a project planned before the brief → plan path has milestones, no stored plan.
    const state = (f: SetupFacts, key: string) => setupSteps(f).find((s) => s.key === key)?.state;
    const older = {
      ...fresh,
      onboarding: onboardingFixture(),
      milestones: { total: 3, approved: 2 },
    };
    expect(state(older, "brief")).toBe("done");
    expect(state(older, "plan")).toBe("done");
    expect(state(older, "approve")).toBe("done");
    expect(setupComplete(older)).toBe(true);

    const unapproved = { ...older, milestones: { total: 3, approved: 0 } };
    expect(state(unapproved, "plan")).toBe("done");
    expect(state(unapproved, "approve")).not.toBe("done");

    // A stored plan wins: a rejected one isn't overridden by the roadmap.
    const rejected = { ...older, plan: plan("rejected") };
    expect(state(rejected, "plan")).not.toBe("done");
    // Unread milestones count only a stored plan.
    expect(state({ ...older, milestones: null }, "plan")).not.toBe("done");
  });

  it("GivenStoryTicketsAndNoPlan_WhenSetupIsUnfinished_ThenTheBoardShowsNoBar", () => {
    expect(showsSetupBar(3, fresh)).toBe(false);
    expect(showsSetupBar(0, fresh)).toBe(true);
  });

  it("GivenStoryTicketsAndAPlan_WhenSetupIsUnfinished_ThenTheBarStaysWithTheStepsLeft", () => {
    // AI-430: the last steps come after the first stories, so stories don't hide the bar.
    const planned = { ...fresh, plan: plan("approved") };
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
      "approve",
      "builds_on",
    ]);
  });
});
