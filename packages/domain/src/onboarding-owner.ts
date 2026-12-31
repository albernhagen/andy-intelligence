import type {
  OnboardingOwner,
  OnboardingStep,
  OnboardingStepKey,
  ProvingRefine,
} from "@andy/contracts";

/**
 * Who does each setup step (AI-566, design AI-552): the system (the GitHub App, the control
 * plane's token sync, an agent task) or Andy. Setup shows the system's steps as progress lines
 * and Andy's as cards with one primary button. Pure.
 *
 * Always Andy's: merging the baseline PR (a kept kind: never merges on its own) and turning builds
 * on (ADR-0063). Any other step becomes Andy's only while it needs him: a command to run, a hand
 * step, a mark where the app can't tell, a repo to add or the App to install, a Terraform
 * environment the App won't change or hasn't created, a routing save that failed, or a first refine to start when
 * nothing started it.
 */

const ALWAYS_ANDY: ReadonlySet<OnboardingStepKey> = new Set(["baseline_pr", "builds_on"]);

/** Steps Andy may mark done (as `MarkableStepKey`), kept here to avoid a cycle with onboarding.ts. */
const MARKABLE: ReadonlySet<OnboardingStepKey> = new Set([
  "repo_app",
  "baseline_pr",
  "repo_settings",
  "deploy_env",
  "terraform_environments",
  "reusable_workflows",
  "reviewer_token",
  "agent_environment",
  "proving_refine",
]);

export function stepOwner(
  step: Omit<OnboardingStep, "owner" | "label">,
  refine: ProvingRefine,
  /** The project's auto-refine switch: on, the first refine starts by itself. */
  autoRefine: boolean,
): OnboardingOwner {
  if (ALWAYS_ANDY.has(step.key)) return "andy";
  if (step.how === "hand" || step.commands.length > 0) return "andy";
  // A mark Andy stored keeps the step his, so it doesn't jump back to the progress list.
  if (step.marked) return "andy";
  // `both`: once its live part is done or unreadable, only Andy's mark finishes it.
  if (
    step.how === "both" &&
    step.status !== "done" &&
    step.checks.every((c) => c.status !== "not_yet")
  )
    return "andy";
  if (MARKABLE.has(step.key) && step.status === "unknown") return "andy";
  // No repo, or the App can't see it: adding the repo or installing the App is Andy's.
  if (step.key === "repo_app") return step.status === "done" ? "system" : "andy";
  // AI-1483: the platform files merge creates these; the step has a link only once Andy can act.
  if (step.key === "terraform_environments")
    return step.status !== "done" && step.link !== null ? "andy" : "system";
  // AI-541 saves the routing on its own; only a failed save leaves Andy a Save button.
  if (step.key === "model_routing") return step.status === "done" ? "system" : "andy";
  // Auto-refine starts the first refine on a ticket in Up next. The press is Andy's only when it
  // can't: auto-refine is off, or the last refine failed and a ticket waits for another try.
  if (step.key === "proving_refine") {
    if (step.status === "done" || refine.candidate === null) return "system";
    if (refine.status === "failed") return "andy";
    return refine.status === "none" && !autoRefine ? "andy" : "system";
  }
  return "system";
}
