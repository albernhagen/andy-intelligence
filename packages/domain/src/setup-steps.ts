import type { Onboarding, OnboardingOwner, OnboardingStepKey, ProjectPlan } from "@andy/contracts";

/**
 * A new project's setup path (AI-373, AI-381, AI-566): every step of runbook `managed-project.md`
 * plus the brief, plan and approve steps, in one order, shown until the last is done. Pure, so the
 * setup page, the board's next-step bar and their tests read the same answer.
 *
 * Each step has an owner (AI-566): the system's steps (the App, the token sync, agent tasks) show
 * as progress lines; Andy's as cards, in order, the first not done current. Brief, plan and approve
 * are always Andy's; an onboarding step's owner comes from `stepOwner`.
 *
 * Order: the GitHub steps come first because the brief is a PR on the repo (its checks need the
 * baseline workflows and the reviewer token); model routing before the brief, whose chat is the
 * first step to use it (AI-439); the proving refine needs a ticket from the approved plan; Builds
 * on comes last, as in the runbook.
 */

export type ProductStepKey = "brief" | "plan" | "approve";
export type SetupStepKey = OnboardingStepKey | ProductStepKey;
export type SetupStepState = "done" | "current" | "todo";

export interface SetupStep {
  key: SetupStepKey;
  label: string;
  /** A system step is never current: it is done or still running. */
  state: SetupStepState;
  owner: OnboardingOwner;
}

const PRODUCT_LABELS: Record<ProductStepKey, string> = {
  brief: "Write the brief",
  plan: "Plan milestones",
  approve: "Approve the plan",
};

const ORDER: readonly SetupStepKey[] = [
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
];

/** Steps done in GitHub or the terminal: they can be opened in any order. */
const HAND_STEPS: ReadonlySet<SetupStepKey> = new Set<SetupStepKey>([
  "repo_app",
  "baseline_pr",
  "repo_settings",
  "deploy_env",
  "reusable_workflows",
  "reviewer_token",
  "agent_environment",
]);

export interface SetupFacts {
  /** `docs/product/brief.md` is on the default branch; null when it couldn't be read. */
  briefOnDefaultBranch: boolean | null;
  plan: ProjectPlan | null;
  onboarding: Onboarding;
  /**
   * The roadmap's milestones (AI-747): how many, and how many approved. A project planned before
   * the brief → plan path (or by hand) has milestones and no stored plan; its plan and approve
   * steps read done from these. Absent or null: not read, so they count only a stored plan.
   */
  milestones?: { total: number; approved: number } | null;
}

const isProduct = (k: SetupStepKey): k is ProductStepKey => k in PRODUCT_LABELS;

export function stepLabel(key: SetupStepKey, f: SetupFacts): string {
  return isProduct(key) ? PRODUCT_LABELS[key] : onboardingStep(f, key).label;
}

export function onboardingStep(f: SetupFacts, key: OnboardingStepKey) {
  return f.onboarding.steps.find((s) => s.key === key)!;
}

/**
 * Which steps are done. A plan implies a brief: plans are proposed from it. With no stored plan,
 * milestones already on the roadmap stand in for one (AI-747): any milestone means planned, an
 * approved one means approved.
 */
export function doneSteps(f: SetupFacts): Record<SetupStepKey, boolean> {
  const onRoadmap = f.plan === null ? (f.milestones ?? null) : null;
  const planned = (f.plan !== null && f.plan.status !== "rejected") || (onRoadmap?.total ?? 0) > 0;
  const approved = f.plan?.status === "approved" || (onRoadmap?.approved ?? 0) > 0;
  const done = Object.fromEntries(
    f.onboarding.steps.map((s) => [s.key, s.status === "done"]),
  ) as Record<OnboardingStepKey, boolean>;
  return {
    ...done,
    brief: f.briefOnDefaultBranch === true || planned,
    plan: planned,
    approve: approved,
  };
}

function ownerOf(key: SetupStepKey, f: SetupFacts): OnboardingOwner {
  return isProduct(key) ? "andy" : onboardingStep(f, key).owner;
}

/**
 * Andy's cards that wait for every system step before them (the order's reasons, above): the
 * brief's PR needs the baseline workflows and the reviewer token; Builds on comes after the
 * proving refine. His GitHub cards open in any order, so they never wait.
 */
const GATED: ReadonlySet<SetupStepKey> = new Set<SetupStepKey>([
  "brief",
  "plan",
  "approve",
  "builds_on",
]);

/** Andy's first step not done, and the earlier system step it waits on (null: none). */
function andyNext(f: SetupFacts, done: Record<SetupStepKey, boolean>) {
  const next = ORDER.find((k) => !done[k] && ownerOf(k, f) === "andy") ?? null;
  if (!next || !GATED.has(next)) return { next, blocker: null };
  const before = ORDER.slice(0, ORDER.indexOf(next));
  const blocker = before.find((k) => !done[k] && ownerOf(k, f) === "system") ?? null;
  return { next, blocker };
}

/**
 * Every step, with Andy's first not done as current, unless it waits on an earlier system step
 * (then none is current: `waitingOn` names it); none once his are all done.
 */
export function setupSteps(f: SetupFacts): SetupStep[] {
  const done = doneSteps(f);
  const { next, blocker } = andyNext(f, done);
  const current = blocker ? null : next;
  return ORDER.map((key) => ({
    key,
    label: stepLabel(key, f),
    state: done[key] ? "done" : key === current ? "current" : "todo",
    owner: ownerOf(key, f),
  }));
}

/** Andy's next card and the system step it waits on, or null when nothing holds it. */
export function waitingOn(f: SetupFacts): { next: SetupStep; blocker: SetupStep } | null {
  const { next, blocker } = andyNext(f, doneSteps(f));
  if (!next || !blocker) return null;
  const steps = setupSteps(f);
  const find = (k: SetupStepKey) => steps.find((s) => s.key === k);
  const n = find(next);
  const b = find(blocker);
  return n && b ? { next: n, blocker: b } : null;
}

/** Andy's steps, in order: the cards. */
export function andySteps(f: SetupFacts): SetupStep[] {
  return setupSteps(f).filter((s) => s.owner === "andy");
}

/** The system's steps, in order: the progress lines. */
export function systemSteps(f: SetupFacts): SetupStep[] {
  return setupSteps(f).filter((s) => s.owner === "system");
}

/** A step can be opened: one of Andy's that is done, current, or a hand step (in any order). */
export function canOpen(step: SetupStep): boolean {
  if (step.owner !== "andy") return false;
  return step.state !== "todo" || HAND_STEPS.has(step.key);
}

/** Andy's step to do next, or null once his are done (system steps may still be running). */
export function nextStep(f: SetupFacts): SetupStep | null {
  return setupSteps(f).find((s) => s.state === "current") ?? null;
}

/** Every step, Andy's and the system's, is done. */
export function setupComplete(f: SetupFacts): boolean {
  return setupSteps(f).every((s) => s.state === "done");
}

/**
 * Whether the board shows the setup bar: a project still being set up, until its last step is
 * done (AI-430: the last steps come after the first stories exist, so stories don't hide it).
 * A project with stories and no plan was made before this path and never shows it; the setup
 * page itself is always reachable (the palette's "Setup").
 */
export function showsSetupBar(storyCount: number, f: SetupFacts): boolean {
  return (storyCount === 0 || f.plan !== null) && !setupComplete(f);
}

/** How many steps are not done yet, Andy's and the system's. */
export function stepsLeft(f: SetupFacts): number {
  return setupSteps(f).filter((s) => s.state !== "done").length;
}

/** Where one of Andy's steps sits among his: "step 2 of 5" on its card and the board's bar. */
export function andyStepPosition(f: SetupFacts, key: SetupStepKey): { n: number; of: number } {
  const mine = andySteps(f);
  return { n: mine.findIndex((s) => s.key === key) + 1, of: mine.length };
}

/**
 * Every setup step's owner in order, from the onboarding read alone (MCP `project_setup`,
 * AI-566): brief, plan and approve are always Andy's.
 */
export function setupOwners(o: Onboarding): { step: SetupStepKey; owner: OnboardingOwner }[] {
  return ORDER.map((step) => ({
    step,
    owner: isProduct(step) ? "andy" : (o.steps.find((s) => s.key === step)?.owner ?? "system"),
  }));
}
