import { describe, expect, it } from "vitest";
import type { Onboarding, ProjectPlan } from "@andy/contracts";
import { nextActions, outsideInbox, type NextActionFacts } from "./next-actions";

const ANDY = new Set(["baseline_pr", "builds_on"]);
const onboarding = (left: string[] = []) =>
  ({
    steps: [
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
    ].map((key) => ({
      key,
      label: `Label ${key}`,
      status: left.includes(key) ? "not_yet" : "done",
      owner: ANDY.has(key) ? "andy" : "system",
    })),
  }) as unknown as Onboarding;
const plan = (status: string) => ({ status }) as unknown as ProjectPlan;

const quiet: NextActionFacts = {
  projectId: "web",
  storyCount: 3,
  setup: { briefOnDefaultBranch: true, plan: plan("approved"), onboarding: onboarding() },
  roadmap: { projectId: "web", milestones: [], epics: [] },
  needsYou: 0,
  blocked: 0,
};

describe("nextActions (AI-445)", () => {
  it("GivenNothingWaiting_WhenAsked_ThenNoActions", () => {
    expect(nextActions(quiet)).toEqual([]);
    expect(nextActions({ ...quiet, setup: null, roadmap: null })).toEqual([]);
  });

  it("GivenSetupUnfinished_WhenAsked_ThenTheNextStepWithHowManyAreLeft", () => {
    const setup = { ...quiet.setup!, onboarding: onboarding(["builds_on"]) };
    expect(nextActions({ ...quiet, setup })).toEqual([
      {
        kind: "setup",
        title: "Setup step 5 of 5: Label builds_on",
        detail: "1 step left",
        href: "/p/web/setup",
        linkLabel: "Open setup",
      },
    ]);
  });

  it("GivenOnlySystemStepsLeft_WhenAsked_ThenSetupSaysWhatItWaitsOn", () => {
    // AI-566: Andy's steps are done; the system's still running keep the bar, unnumbered.
    const setup = { ...quiet.setup!, onboarding: onboarding(["repo_settings", "proving_refine"]) };
    expect(nextActions({ ...quiet, setup })[0]).toMatchObject({
      kind: "setup",
      title: "Setup: waiting on 2 system steps",
      detail: "2 steps left",
    });
  });

  it("GivenStoriesAndNoPlan_WhenAsked_ThenNoSetupAction", () => {
    // A project made before the setup path never shows it (AI-430).
    const setup = { briefOnDefaultBranch: null, plan: null, onboarding: onboarding(["builds_on"]) };
    expect(nextActions({ ...quiet, setup })).toEqual([]);
  });

  it("GivenNoApprovedMilestone_WhenAsked_ThenApproveOne", () => {
    const roadmap = {
      projectId: "web",
      milestones: [{ id: "m1", name: "M1", status: "not_reviewed", done: false, epicKeys: [] }],
      epics: [],
    };
    expect(nextActions({ ...quiet, roadmap })).toEqual([]);
    expect(nextActions({ ...quiet, storyCount: 0, setup: null, roadmap })).toMatchObject([
      {
        kind: "approve_milestones",
        href: "/p/web/roadmap",
        detail: expect.stringMatching(/^1 milestone not/),
      },
    ]);
  });

  it("GivenAnApprovedMilestoneWithEmptyEpics_WhenAsked_ThenDraftTicketsForTheFirst", () => {
    const epic = (key: string) => ({
      key,
      title: `Epic ${key}`,
      stage: "backlog",
      progress: { total: 0 },
    });
    const roadmap = {
      projectId: "web",
      milestones: [
        { id: "m1", name: "M1", status: "approved", done: false, epicKeys: ["WEB-1", "WEB-2"] },
      ],
      epics: [epic("WEB-1"), epic("WEB-2")],
    };
    // A project that already has stories keeps its empty epics off the list.
    expect(nextActions({ ...quiet, roadmap })).toEqual([]);
    const fresh = { ...quiet, storyCount: 0, setup: null };
    expect(nextActions({ ...fresh, roadmap })).toEqual([
      {
        kind: "break_down",
        title: "Draft tickets for WEB-1: Epic WEB-1",
        detail: "2 epics in M1 have no tickets yet",
        href: "/p/web/t/WEB-1",
        linkLabel: "Open WEB-1",
      },
    ]);
    roadmap.milestones[0]!.epicKeys = ["WEB-1"];
    expect(nextActions({ ...fresh, roadmap })[0]?.detail).toBe("It has no tickets yet (M1)");
  });

  it("GivenTicketsWaitingAndBlocked_WhenAsked_ThenNeedsYouFirstAndBlockedLast", () => {
    const setup = { ...quiet.setup!, onboarding: onboarding(["builds_on"]) };
    const actions = nextActions({ ...quiet, setup, needsYou: 2, blocked: 1 });
    expect(actions.map((a) => a.kind)).toEqual(["needs_you", "setup", "blocked"]);
    expect(actions[0]).toMatchObject({
      title: "Act on 2 items waiting on you",
      href: "/p/web/inbox",
    });
    expect(actions[1]?.detail).toBe("1 step left");
    expect(actions[2]?.title).toBe("1 ticket is blocked by another ticket");
    // AI-542: it opens the board's Blocked view, whose chip shows the same number.
    expect(actions[2]).toMatchObject({ href: "/p/web?view=blocked", linkLabel: "Open Blocked" });
    expect(nextActions({ ...quiet, needsYou: 1, blocked: 3 }).map((a) => a.title)).toEqual([
      "Act on 1 item waiting on you",
      "3 tickets are blocked by another ticket",
    ]);
  });

  it("GivenARepoHeldForARedMain_WhenAsked_ThenItLeadsWithTheChecksLink", () => {
    const actions = nextActions({
      ...quiet,
      needsYou: 1,
      mainRed: [
        {
          repo: "o/r",
          checks: ["check"],
          waiting: 2,
          checksUrl: "https://github.com/o/r/commit/abc1234",
        },
      ],
    });
    expect(actions.map((a) => a.kind)).toEqual(["needs_you", "main_red"]);
    expect(actions[1]).toEqual({
      kind: "main_red",
      title: "Merges held: the default branch of o/r is red",
      detail: "failing: check; 2 PRs wait to merge once it is green",
      href: "https://github.com/o/r/commit/abc1234",
      linkLabel: "Open its checks",
    });
  });

  it("GivenInboxItemsAmongTheActions_WhenFilteredForTheBoard_ThenOnlyStepsOutsideTheInboxStay", () => {
    const setup = { ...quiet.setup!, onboarding: onboarding(["builds_on"]) };
    const actions = nextActions({ ...quiet, setup, needsYou: 2, blocked: 1 });
    const kinds = (list: { kind: string }[]) => list.map((a) => a.kind);
    expect(kinds(outsideInbox(actions))).toEqual(["setup", "blocked"]);
    const breakDown = [{ ...actions[0]!, kind: "break_down" as const }];
    expect(outsideInbox(breakDown)).toEqual([]);
  });
});
