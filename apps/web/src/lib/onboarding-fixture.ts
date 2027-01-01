import type {
  Onboarding,
  OnboardingStatus,
  OnboardingStepKey,
  ProvingRefine,
} from "@andy/contracts";
import { stepOwner } from "@andy/domain";

/**
 * Test data (unit tests and the e2e fake API): an onboarding answer as `GET …/onboarding` gives
 * it, every step with the given status (default done). Not imported by the app.
 */

const REPO = "albernhagen/widgets";
const gh = (path: string) => `https://github.com/${REPO}${path}`;
const cmd = (c: string) => `npx -y github:albernhagen/andy-intelligence#v1.18.0 ${c}`;

type Base = Omit<Onboarding["steps"][number], "status" | "marked" | "checks" | "owner">;

const BASE: Record<OnboardingStepKey, Base> = {
  repo_app: {
    key: "repo_app",
    label: "Repo and GitHub App",
    instruction:
      "The project's repo, with the GitHub App installed on it. Add project picks it; nothing to run.",
    commands: [],
    link: null,
    how: "live",
  },
  baseline_pr: {
    key: "baseline_pr",
    label: "Merge the platform files PR",
    instruction:
      "Review and merge the App's platform files PR: it opens when the repo is added and holds every missing platform file, workflows included. Nothing to run.",
    commands: [],
    link: { label: "Open the repo's pull requests", url: gh("/pulls") },
    how: "live",
  },
  repo_settings: {
    key: "repo_settings",
    label: "Apply the repo settings",
    instruction:
      "The App applies these when the platform files PR merges: the platform rulesets, labels and security settings. Nothing to run; this step reads done from the repo. If the App can't, Needs-you says why, and merging the next platform files PR retries.",
    commands: [],
    link: { label: "Open the repo's rulesets", url: gh("/settings/rules") },
    how: "live",
  },
  deploy_env: {
    key: "deploy_env",
    label: "Deploy environments",
    instruction:
      "Nothing to apply: the deploy kind is none, and none of the repo's own workflows deploys on push to main. A file with a platform file's name, such as ci.yml or e2e.yml, isn't read, so a deploy in one doesn't show here.",
    commands: [],
    link: null,
    how: "live",
  },
  terraform_environments: {
    key: "terraform_environments",
    label: "Terraform approvals",
    instruction: "Nothing to set up: this project doesn't use Terraform.",
    commands: [],
    link: null,
    how: "live",
  },
  reusable_workflows: {
    key: "reusable_workflows",
    label: "Allow reusable workflows",
    instruction:
      "The App applies these when the platform files PR merges: the Actions settings: all actions and reusable workflows allowed, workflows read-only. Nothing to run; this step reads done from the repo. If the App can't, Needs-you says why, and merging the next platform files PR retries.",
    commands: [],
    link: { label: "Open Actions settings", url: gh("/settings/actions") },
    how: "live",
  },
  reviewer_token: {
    key: "reviewer_token",
    label: "Reviewer token",
    instruction:
      "Repo secret CLAUDE_CODE_OAUTH_TOKEN, which the review agents read. Onboard set it; to set it alone, run token: it reads $CLAUDE_CODE_OAUTH_TOKEN or your Keychain, else runs claude setup-token and asks for the token in a hidden prompt. Never paste it into chat. The app never reads the secret: it counts the step done once a review agent has run on a pull request, and until then you can mark it done.",
    commands: [{ label: "Set the token secrets", text: cmd(`token ${REPO}`) }],
    link: { label: "Open Actions secrets", url: gh("/settings/secrets/actions") },
    how: "live",
  },
  agent_environment: {
    key: "agent_environment",
    label: "Agent environment",
    instruction:
      "Environment agent, deployment branches main only, with its own CLAUDE_CODE_OAUTH_TOKEN: agent runs read it there, so a PR branch can't. Onboard set it up; alone, token creates the environment, allows main only and stores the token.",
    commands: [{ label: "Set up the environment and its token", text: cmd(`token ${REPO}`) }],
    link: { label: "Open environments", url: gh("/settings/environments") },
    how: "both",
  },
  model_routing: {
    key: "model_routing",
    label: "Model routing",
    instruction:
      "The model each step uses, in two groups: chat in the web app (Claude API, paid per use) and background agent tasks (Actions, on your subscription). A new project saves the global defaults as its own routing, so nothing needs confirming; change it in project settings → Models. A later change to the global defaults doesn't move it.",
    commands: [],
    link: null,
    how: "live",
  },
  proving_refine: {
    key: "proving_refine",
    label: "Prove one refine",
    instruction:
      "Run one refine: its Actions run's agent job shows environment agent and Check the model credential passes.",
    commands: [],
    link: null,
    how: "live",
  },
  builds_on: {
    key: "builds_on",
    label: "Turn builds on",
    instruction: "Turn Builds on in the project's settings (in the app only).",
    commands: [],
    link: null,
    how: "live",
  },
};

const CHECKS: Partial<Record<OnboardingStepKey, string[]>> = {
  repo_app: ["Project has a repo", "GitHub App installed on the repo"],
  baseline_pr: ["agent-run.yml on main", "Every platform file on main"],
  repo_settings: ["Ruleset protect-main active"],
  deploy_env: ["Deploy kind none"],
  terraform_environments: ["No Terraform in this project"],
  agent_environment: ["Environment agent exists", "Deployment branches: main only"],
  model_routing: ["The project has its own routing"],
  proving_refine: ["A refine task succeeded"],
  builds_on: ["Builds on"],
};

export function onboardingFixture(
  statuses: Partial<Record<OnboardingStepKey, OnboardingStatus>> = {},
  opts: { marked?: OnboardingStepKey[]; failingLimits?: boolean } = {},
): Onboarding {
  const refine: ProvingRefine = {
    runId: null,
    ticketKey: null,
    status: statuses.proving_refine === "done" || !statuses.proving_refine ? "succeeded" : "none",
    url: null,
    error: null,
    candidate: null,
  };
  const steps = (Object.keys(BASE) as OnboardingStepKey[]).map((key) => {
    const status = statuses[key] ?? "done";
    const marked = opts.marked?.includes(key)
      ? { by: "andy@example.com", at: "2026-11-25T12:00:00.000Z" }
      : null;
    const checkStatus: OnboardingStatus =
      status === "done" || BASE[key].how === "hand" ? "done" : status;
    const step = {
      ...BASE[key],
      status,
      marked,
      checks: (CHECKS[key] ?? []).map((label) => ({
        label,
        status: checkStatus,
        detail:
          checkStatus === "done"
            ? null
            : checkStatus === "unknown"
              ? "the GitHub App may not read rulesets"
              : "not done yet",
      })),
    };
    return { ...step, owner: stepOwner(step, refine, true) };
  });
  const fails = opts.failingLimits === true;
  return {
    repo: REPO,
    limits: [
      { key: "public", label: "Public", status: "ok", detail: null },
      fails
        ? {
            key: "main",
            label: "Default branch main",
            status: "fails",
            detail: "the default branch is master: rename it to main",
          }
        : { key: "main", label: "Default branch main", status: "ok", detail: null },
      fails
        ? {
            key: "pnpm_lock",
            label: "pnpm-lock.yaml",
            status: "fails",
            detail: "no pnpm-lock.yaml at the root: build agents can't install or run the checks",
          }
        : { key: "pnpm_lock", label: "pnpm-lock.yaml", status: "ok", detail: null },
      { key: "nvmrc", label: ".nvmrc", status: "ok", detail: null },
      { key: "one_repo", label: "The project's only repo", status: "ok", detail: null },
    ],
    steps,
    refine,
    deployWorkflowFound: null,
    complete: steps.every((s) => s.status === "done"),
    readAt: "2026-11-25T12:00:00.000Z",
  };
}
