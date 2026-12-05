import {
  DeployKind,
  type MarkableStepKey,
  type Onboarding,
  type OnboardingCheck,
  type OnboardingCommand,
  type OnboardingHow,
  type OnboardingMarks,
  type OnboardingStatus,
  type OnboardingStep,
  type OnboardingStepKey,
  type ProvingRefine,
  type RepoLimit,
} from "@andy/contracts";
import { BASELINE_FILES } from "./setup-checklist";

/**
 * Onboarding a managed repo (AI-381): every step of runbook `managed-project.md`, each with its
 * one-line instruction, its exact commands (the project's repo filled in), the page where it is
 * done, and a status. Pure: the API reads the facts through the `CodeHost` port and this decides.
 * The runbook stays the source; a test checks every command here is written there. Nothing here
 * runs a step, and no token value is read or shown: steps whose result can't be read are marked
 * done by hand.
 */

/** The workflow a managed repo calls the executor from (ADR-0096). */
export const AGENT_RUN_WORKFLOW = ".github/workflows/agent-run.yml";
/** The ruleset `apply` sets on `main`. */
export const PROTECT_MAIN_RULESET = "protect-main";
/** The environment agent tasks read their token from (runbook agent-environment.md). */
export const AGENT_ENVIRONMENT = "agent";

/** Folders the API lists (one read each, ADR-0028): the limits' files and the baseline's. */
export const ONBOARDING_DIRS = ["", ".github", ".github/workflows", ".claude", "scripts"] as const;
export type OnboardingDir = (typeof ONBOARDING_DIRS)[number];

/** A setting read that can fail without making the step "not yet". */
export type SettingFact<T> = { kind: "read"; value: T } | { kind: "unknown"; error: string };

/** What the API could learn about the project's first repo. */
export type OnboardingRepoFacts =
  | { kind: "no_repo" }
  | { kind: "not_installed"; repo: string }
  | { kind: "error"; repo: string; error: string }
  | {
      kind: "read";
      repo: string;
      private: boolean;
      defaultBranch: string;
      /** File names directly in each folder of `ONBOARDING_DIRS`; null when it is missing. */
      files: Partial<Record<OnboardingDir, string[] | null>>;
      /** Ruleset `protect-main` is active. */
      ruleset: SettingFact<boolean>;
      environment: SettingFact<{ exists: boolean; mainOnly: boolean }>;
      /**
       * Actions settings (AI-446): every action and reusable workflow allowed, and workflows'
       * default token read-only. Unknown until the App may read them (Administration, ADR-0173).
       */
      actions: SettingFact<{ allowed: boolean; readOnly: boolean }>;
      /**
       * A review agent finished a review on one of the repo's recent pull requests (AI-446):
       * proof the reviewer token is set and works. False only means none was seen.
       */
      reviewed: SettingFact<boolean>;
      /**
       * The App's open baseline PR (AI-524), read only while baseline files are missing (null:
       * not read): a registration PR's sha fills in the finish command; an update PR needs none.
       */
      baselinePr: SettingFact<BaselinePrFact | null> | null;
    };

/**
 * The App's registration baseline PR (branch `baseline/<sha7>`), from its branch's
 * `.andy/baseline.json`. Every field is checked by `baselinePrFact` before it reaches a command
 * Andy copies into a terminal.
 */
export interface RegistrationPrFact {
  kind: "registration";
  number: number;
  url: string;
  branch: string;
  sha: string;
  deployKind: DeployKind;
}

/**
 * The App's update PR (ADR-0202, branch `baseline/update-<sha7>`): it writes every missing file,
 * workflows included, so there is nothing to run, only a PR to merge.
 */
export interface UpdatePrFact {
  kind: "update";
  number: number;
  url: string;
}

export type BaselinePrFact = RegistrationPrFact | UpdatePrFact;

/** The registration PR's branch: `baseline/` and the 7-hex sha (not `baseline/update-…`). */
export const REGISTRATION_BRANCH = /^baseline\/([0-9a-f]{7})$/;
/** The App's update PR's branch (ADR-0202). */
const UPDATE_BRANCH = /^baseline\/update-[0-9a-f]{7}$/;

/** An open PR on the App's update branch (ADR-0202), or null for any other branch. */
export function updatePrFact(pr: {
  number: number;
  url: string;
  branch: string;
}): UpdatePrFact | null {
  return UPDATE_BRANCH.test(pr.branch) ? { kind: "update", number: pr.number, url: pr.url } : null;
}

/**
 * Checks a registration PR and its `.andy/baseline.json` text: the branch is `baseline/<sha7>`,
 * the record's version a full sha starting with it, and its deploy kind known. Null otherwise,
 * so nothing unchecked from the repo is ever put into a command.
 */
export function baselinePrFact(
  pr: { number: number; url: string; branch: string },
  record: string | null,
): RegistrationPrFact | null {
  const short = REGISTRATION_BRANCH.exec(pr.branch)?.[1];
  if (!short || record === null) return null;
  let parsed: { version?: unknown; deployKind?: unknown } | null;
  try {
    parsed = JSON.parse(record) as typeof parsed;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const sha = parsed.version;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha) || !sha.startsWith(short)) return null;
  const kind = DeployKind.safeParse(parsed.deployKind ?? "none");
  if (!kind.success) return null;
  return { kind: "registration", ...pr, sha, deployKind: kind.data };
}

export interface OnboardingFacts {
  repoCount: number;
  repo: OnboardingRepoFacts;
  /** Where Andy installs the App on repos; null when the App isn't connected. */
  appInstallUrl: string | null;
  refine: ProvingRefine;
  buildEnabled: boolean;
  /** The project's deploy kind (ADR-0114): `none` has no deploy environments to apply. */
  deployKind: DeployKind;
  /** The project has a succeeded deployment: its environments are applied already. */
  deployed: boolean;
  marks: OnboardingMarks;
  /**
   * The project has its own routing config (AI-439): saved at creation, or once on the setup read
   * for an older project (AI-541), or by Andy in settings. Null when the
   * routing store isn't configured: every task then runs on the built-in routing. `unknown`: the
   * read failed, so the step can't tell (it never fails the whole onboarding read).
   */
  routingConfirmed: SettingFact<boolean> | null;
  readAt: string;
}

export const ONBOARDING_LABELS: Record<OnboardingStepKey, string> = {
  repo_app: "Repo and GitHub App",
  baseline_pr: "Finish the baseline PR",
  repo_settings: "Apply the repo settings",
  deploy_env: "Deploy environments",
  reusable_workflows: "Allow reusable workflows",
  reviewer_token: "Reviewer token",
  agent_environment: "Agent environment",
  model_routing: "Model routing",
  proving_refine: "Prove one refine",
  builds_on: "Turn builds on",
};

const MARKABLE: ReadonlySet<OnboardingStepKey> = new Set<MarkableStepKey>([
  "repo_app",
  "baseline_pr",
  "repo_settings",
  "deploy_env",
  "reusable_workflows",
  "reviewer_token",
  "agent_environment",
  "proving_refine",
]);

export function isMarkable(key: OnboardingStepKey): key is MarkableStepKey {
  return MARKABLE.has(key);
}

/** The baseline CLI, run from GitHub with no checkout, pinned to a tag (AI-409, R-AI-409); equals platform/baseline/files.mjs `BASELINE_CLI` (tested). */
export const BASELINE_CLI = "npx -y github:albernhagen/andy-intelligence#v1.3.0";
const baseline = (cmd: string) => `${BASELINE_CLI} ${cmd}`;
const done = (label: string): OnboardingCheck => ({ label, status: "done", detail: null });
const check = (label: string, ok: boolean, detail: string): OnboardingCheck =>
  ok ? done(label) : { label, status: "not_yet", detail };
const unknown = (label: string, detail: string): OnboardingCheck => ({
  label,
  status: "unknown",
  detail,
});

/** The repo in commands: the project's, or a placeholder before it has one. */
function repoName(facts: OnboardingRepoFacts): string {
  return facts.kind === "no_repo" ? "<owner>/<name>" : facts.repo;
}

/** Why a check on the repo can't be read yet, or null when the repo was read. */
function unreadable(facts: OnboardingRepoFacts): string | null {
  switch (facts.kind) {
    case "read":
      return null;
    case "no_repo":
      return "the project has no repo";
    case "not_installed":
      return "the GitHub App can't see the repo: install it first";
    case "error":
      return `couldn't read the repo: ${facts.error}`;
  }
}

/** The limits a managed repo must meet (runbook "Limits"), each ok, failing or unknown. */
export function repoLimits(facts: OnboardingRepoFacts, repoCount: number): RepoLimit[] {
  const why = unreadable(facts);
  const limit = (
    key: RepoLimit["key"],
    label: string,
    ok: (f: Extract<OnboardingRepoFacts, { kind: "read" }>) => boolean,
    fails: string,
  ): RepoLimit => {
    if (facts.kind !== "read") return { key, label, status: "unknown", detail: why };
    return ok(facts)
      ? { key, label, status: "ok", detail: null }
      : { key, label, status: "fails", detail: fails };
  };
  const root = (f: Extract<OnboardingRepoFacts, { kind: "read" }>) => f.files[""] ?? [];
  return [
    limit(
      "public",
      "Public",
      (f) => !f.private,
      "the repo is private: GitHub Free gives it no rulesets or environments",
    ),
    limit(
      "main",
      "Default branch main",
      (f) => f.defaultBranch === "main",
      `the default branch is ${facts.kind === "read" ? facts.defaultBranch : "?"}: rename it to main`,
    ),
    limit(
      "pnpm_lock",
      "pnpm-lock.yaml",
      (f) => root(f).includes("pnpm-lock.yaml"),
      "no pnpm-lock.yaml at the root: build agents can't install or run the checks",
    ),
    limit(
      "nvmrc",
      ".nvmrc",
      (f) => root(f).includes(".nvmrc"),
      "no .nvmrc at the root: the executor installs Node only when it exists",
    ),
    repoCount <= 1
      ? { key: "one_repo", label: "The project's only repo", status: "ok", detail: null }
      : {
          key: "one_repo",
          label: "The project's only repo",
          status: "fails",
          detail: `the project has ${repoCount} repos; agent tasks run in the first only`,
        },
  ];
}

/** Baseline files not on the default branch, from the folder listings. */
export function missingBaselineFiles(
  files: Partial<Record<OnboardingDir, string[] | null>>,
): string[] {
  return BASELINE_FILES.filter((path) => {
    const cut = path.lastIndexOf("/");
    const dir = (cut < 0 ? "" : path.slice(0, cut)) as OnboardingDir;
    return !(files[dir] ?? []).includes(path.slice(cut + 1));
  });
}

type StepSpec = Omit<OnboardingStep, "status" | "marked" | "label">;

function specs(f: OnboardingFacts): Record<OnboardingStepKey, StepSpec> {
  const repo = repoName(f.repo);
  const gh = (path: string) =>
    f.repo.kind === "no_repo" ? null : `https://github.com/${repo}${path}`;
  const link = (label: string, url: string | null) => (url ? { label, url } : null);
  const why = unreadable(f.repo);
  const r = f.repo.kind === "read" ? f.repo : null;

  const repoChecks: OnboardingCheck[] = [
    f.repo.kind === "no_repo"
      ? { label: "Project has a repo", status: "not_yet", detail: "add the repo in settings" }
      : done("Project has a repo"),
    f.repo.kind === "read"
      ? done("GitHub App installed on the repo")
      : f.repo.kind === "error"
        ? unknown("GitHub App installed on the repo", why!)
        : {
            label: "GitHub App installed on the repo",
            status: "not_yet",
            detail: "install the App on the repo",
          },
  ];

  const missing = r ? missingBaselineFiles(r.files) : [];
  const found = r?.baselinePr?.kind === "read" ? r.baselinePr.value : null;
  const pr = found?.kind === "registration" ? found : null;
  const updatePr = found?.kind === "update" ? found : null;
  // Why the finish command keeps its placeholders, when baseline files are missing (AI-524).
  const prWhy = !r?.baselinePr
    ? null
    : r.baselinePr.kind === "unknown"
      ? `couldn't read the App's baseline PR (${r.baselinePr.error}): copy the line from its description`
      : found
        ? null
        : "no open baseline PR from the App. Already onboarded? Open the App's update PR in project settings → Baseline (it adds workflows too). New repo? Run onboard";
  const baselineChecks: OnboardingCheck[] = r
    ? [
        check(
          "agent-run.yml on main",
          !missing.includes(AGENT_RUN_WORKFLOW),
          "run the PR's finish command, then merge",
        ),
        check(
          "Every baseline file on main",
          missing.length === 0,
          `missing: ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""}`,
        ),
      ]
    : [unknown("Baseline PR merged", why!)];

  const rulesetCheck: OnboardingCheck = !r
    ? unknown(`Ruleset ${PROTECT_MAIN_RULESET} active`, why!)
    : r.ruleset.kind === "unknown"
      ? unknown(`Ruleset ${PROTECT_MAIN_RULESET} active`, r.ruleset.error)
      : check(
          `Ruleset ${PROTECT_MAIN_RULESET} active`,
          r.ruleset.value,
          "run apply after the baseline PR merges",
        );

  const envChecks: OnboardingCheck[] = !r
    ? [unknown(`Environment ${AGENT_ENVIRONMENT}, main only`, why!)]
    : r.environment.kind === "unknown"
      ? [unknown(`Environment ${AGENT_ENVIRONMENT}, main only`, r.environment.error)]
      : [
          check(
            `Environment ${AGENT_ENVIRONMENT} exists`,
            r.environment.value.exists,
            "New environment → agent",
          ),
          check(
            "Deployment branches: main only",
            r.environment.value.exists && r.environment.value.mainOnly,
            "Selected branches and tags → add rule main",
          ),
        ];

  const ACTIONS_LABEL = "All actions and reusable workflows allowed";
  const actionsChecks: OnboardingCheck[] = !r
    ? [unknown(ACTIONS_LABEL, why!)]
    : r.actions.kind === "unknown"
      ? [unknown(ACTIONS_LABEL, r.actions.error)]
      : [
          check(
            ACTIONS_LABEL,
            r.actions.value.allowed,
            "run apply, or set it in Actions → General",
          ),
          check(
            "Workflow permissions: read repository contents",
            r.actions.value.readOnly,
            "run apply, or set it in Actions → General",
          ),
        ];

  // A proof from a recent review, not the token's state now: the secret is never read. No review
  // seen is not a "no": the token may be set with no pull request reviewed yet, or the review's
  // comment may be older than the 30 newest comments read (then Andy marks the step).
  const REVIEW_LABEL = "A review agent ran on a recent pull request";
  const reviewCheck: OnboardingCheck = !r
    ? unknown(REVIEW_LABEL, why!)
    : r.reviewed.kind === "unknown"
      ? unknown(REVIEW_LABEL, r.reviewed.error)
      : r.reviewed.value
        ? done(REVIEW_LABEL)
        : unknown(
            REVIEW_LABEL,
            "none among the repo's 30 newest pull request comments: mark it done once the token is set",
          );

  const refine = f.refine;
  const refineCheck: OnboardingCheck =
    refine.status === "succeeded"
      ? done(`Refine succeeded${refine.ticketKey ? ` on ${refine.ticketKey}` : ""}`)
      : refine.status === "unknown"
        ? {
            label: "A refine task succeeded",
            status: "unknown",
            detail: `more tasks ended and more tickets exist than the app reads${refine.error ? ` (the newest refine seen failed: ${refine.error})` : ""}: mark this done if a refine passed`,
          }
        : {
            label: "A refine task succeeded",
            status: "not_yet",
            detail:
              refine.status === "running"
                ? "a refine task is running"
                : refine.status === "failed"
                  ? `the last refine failed${refine.error ? `: ${refine.error}` : ""}`
                  : "no refine has run in this project yet",
          };

  return {
    repo_app: {
      key: "repo_app",
      instruction:
        "Create the repo if it's new, then run onboard: it sets both Claude tokens, writes the baseline (an existing repo gets a PR it waits on and asks to merge), applies the settings and checks them, so the baseline PR, repo settings, reusable workflows and both token steps are done (mark the ones the app can't read). Then install the GitHub App on the repo.",
      commands: [
        { label: "Create the repo (a new one only)", text: `gh repo create ${repo} --public` },
        { label: "Onboard (new or existing repo)", text: baseline(`onboard ${repo}`) },
      ],
      link: link("Install the GitHub App", f.appInstallUrl),
      how: "live",
      checks: repoChecks,
    },
    baseline_pr: updatePr
      ? {
          key: "baseline_pr",
          instruction: `The baseline moved on since this repo was onboarded. The App's update PR #${updatePr.number} adds the missing files, workflows included: review and merge it. Nothing to run; this step reads done once every file is on main.`,
          commands: [],
          link: link(`Open update PR #${updatePr.number}`, updatePr.url),
          how: "live",
          checks: baselineChecks,
        }
      : {
          key: "baseline_pr",
          instruction: pr
            ? `Run the finish command for baseline PR #${pr.number} (sha filled in), review, merge.`
            : `Ran onboard? It opened and merged the baseline PR: nothing to do. Else, on the App's baseline PR: run its finish command (the description has the line with the sha), review, merge.${prWhy ? ` The command shows placeholders: ${prWhy}.` : ""}`,
          commands: [
            {
              label: "Add what the App left out",
              text: pr
                ? baseline(
                    `finish ${repo} --ref ${pr.sha} --branch ${pr.branch}${pr.deployKind === "none" ? "" : ` --deploy-kind ${pr.deployKind}`}`,
                  )
                : baseline(`finish ${repo} --ref <sha> --branch baseline/<sha7>`),
            },
          ],
          link: pr
            ? link(`Open baseline PR #${pr.number}`, pr.url)
            : link("Open the repo's pull requests", gh("/pulls")),
          how: "live",
          checks: baselineChecks,
        },
    repo_settings: {
      key: "repo_settings",
      instruction:
        "Ran onboard? It applied and checked these after the merge. Else, after the baseline PR merges: preview, apply, then check.",
      commands: [
        { label: "Preview", text: baseline(`apply ${repo} --dry-run`) },
        { label: "Apply", text: baseline(`apply ${repo}`) },
        { label: "Check (exit 0)", text: baseline(`check ${repo}`) },
      ],
      link: link("Open the repo's rulesets", gh("/settings/rules")),
      how: "live",
      checks: [rulesetCheck],
    },
    deploy_env: deployEnvStep(
      f.deployKind,
      f.deployed,
      repo,
      link("Open Actions variables", gh("/settings/variables/actions")),
    ),
    reusable_workflows: {
      key: "reusable_workflows",
      instruction:
        "Apply sets this (Actions → General: all actions and reusable workflows allowed, workflows read-only). The app reads it once the GitHub App has Administration; until then, mark it done after onboard or apply has run.",
      commands: [{ label: "Apply (if it hasn't run)", text: baseline(`apply ${repo}`) }],
      link: link("Open Actions settings", gh("/settings/actions")),
      how: "live",
      checks: actionsChecks,
    },
    reviewer_token: {
      key: "reviewer_token",
      instruction:
        "Repo secret CLAUDE_CODE_OAUTH_TOKEN, which the review agents read. Onboard set it; to set it alone, run token: it reads $CLAUDE_CODE_OAUTH_TOKEN or your Keychain, else runs claude setup-token and asks for the token in a hidden prompt. Never paste it into chat. The app never reads the secret: it counts the step done once a review agent has run on a pull request, and until then you can mark it done.",
      commands: [{ label: "Set the token secrets", text: baseline(`token ${repo}`) }],
      link: link("Open Actions secrets", gh("/settings/secrets/actions")),
      how: "live",
      checks: [reviewCheck],
    },
    agent_environment: {
      key: "agent_environment",
      instruction:
        "Environment agent, deployment branches main only, with its own CLAUDE_CODE_OAUTH_TOKEN: agent runs read it there, so a PR branch can't. Onboard set it up; alone, token creates the environment, allows main only and stores the token.",
      commands: [
        { label: "Set up the environment and its token", text: baseline(`token ${repo}`) },
      ],
      link: link("Open environments", gh("/settings/environments")),
      how: "both",
      checks: envChecks,
    },
    model_routing: {
      key: "model_routing",
      instruction:
        "The model each step uses, in two groups: chat in the web app (Claude API, paid per use) and background agent tasks (Actions or the local runner, on your subscription). A new project saves the global defaults as its own routing, so nothing needs confirming; change it in project settings → Models. A later change to the global defaults doesn't move it.",
      commands: [],
      link: null,
      how: "live",
      checks: [
        f.routingConfirmed === null
          ? done("Built-in routing (routing settings aren't configured)")
          : f.routingConfirmed.kind === "unknown"
            ? unknown("The project has its own routing", f.routingConfirmed.error)
            : check(
                "The project has its own routing",
                f.routingConfirmed.value,
                "save the routing shown, or change it in project settings → Models",
              ),
      ],
    },
    proving_refine: {
      key: "proving_refine",
      instruction:
        "Run one refine: its Actions run's agent job shows environment agent and Check the model credential passes.",
      commands: [],
      link: link("Open the refine's run", refine.url),
      how: "live",
      checks: [refineCheck],
    },
    builds_on: {
      key: "builds_on",
      instruction: "Turn Builds on in the project's settings (in the app only).",
      commands: [],
      link: null,
      how: "live",
      checks: [check("Builds on", f.buildEnabled, "turn Builds on in project settings")],
    },
  };
}

/** The state bucket the template Terraform root's `gcs` backend uses (runbook project-env.md). */
const STATE_BUCKET = "gs://<prod project>-tfstate";

/**
 * Applying the template Terraform root the baseline PR seeds in `infra/` (AI-109: M6.22), then
 * setting the repo variables from its output. Commands run in a clone of the project's repo. A
 * project that doesn't deploy has nothing to apply, so the step reads done. Any kind but `none`
 * seeds a root with a `repo_variables` output (ADR-0114: the release contract), so the commands
 * hold for a later kind too.
 */
function deployEnvStep(
  deployKind: DeployKind,
  deployed: boolean,
  repo: string,
  link: OnboardingStep["link"],
): StepSpec {
  if (deployKind === "none") {
    return {
      key: "deploy_env",
      instruction: "Nothing to apply: this project doesn't deploy (deploy kind none).",
      commands: [],
      link: null,
      how: "live",
      checks: [done("Deploy kind none")],
    };
  }
  // Applied before this step existed: a succeeded deployment proves it; never re-apply.
  if (deployed) {
    return {
      key: "deploy_env",
      instruction: "Already applied: the project has a succeeded deployment. Nothing to run.",
      commands: [],
      link,
      how: "live",
      checks: [done("A deployment succeeded")],
    };
  }
  return {
    key: "deploy_env",
    instruction:
      "Once, for a project not yet deployed (skip if its environments are applied: mark done). After the baseline PR merges, in a clone of the repo: copy infra/terraform.tfvars.example to infra/terraform.tfvars with real values, create the state bucket, plan (expected counts: runbook project-env.md), apply, then set the repo variables from the output.",
    commands: [
      {
        label: "Create the state bucket",
        text: `gcloud storage buckets create ${STATE_BUCKET} --project <prod project> --location us-central1 --uniform-bucket-level-access --public-access-prevention`,
      },
      {
        label: "Keep the last 10 old state versions",
        text: `gcloud storage buckets update ${STATE_BUCKET} --versioning --lifecycle-file=<(echo '{"rule":[{"action":{"type":"Delete"},"condition":{"isLive":false,"numNewerVersions":10}}]}')`,
      },
      {
        label: "Init",
        text: 'terraform -chdir=infra init -backend-config="bucket=<prod project>-tfstate"',
      },
      { label: "Plan", text: "terraform -chdir=infra plan -out=deploy.tfplan" },
      { label: "Apply", text: "terraform -chdir=infra apply deploy.tfplan" },
      {
        label: "Write the repo variables",
        text: "terraform -chdir=infra output -json repo_variables > repo-vars.json",
      },
      {
        label: "Set them (multi-line values intact)",
        text: `jq -r 'keys[]' repo-vars.json | while read -r name; do gh variable set "$name" --repo ${repo} --body "$(jq -r --arg n "$name" '.[$n]' repo-vars.json)"; done && rm repo-vars.json`,
      },
    ],
    link,
    how: "hand",
    checks: [],
  };
}

/** A live part's status: unknown beats not yet, which beats done. */
function liveStatus(checks: readonly OnboardingCheck[]): OnboardingStatus {
  if (checks.some((c) => c.status === "unknown")) return "unknown";
  return checks.every((c) => c.status === "done") ? "done" : "not_yet";
}

/**
 * A step's status: live from its checks; hand from Andy's mark; both needs the live part too. A
 * failed read can't say no, so Andy's mark stands for it (it never overrides a "not yet").
 */
export function stepStatus(
  how: OnboardingHow,
  checks: readonly OnboardingCheck[],
  marked: boolean,
): OnboardingStatus {
  if (how === "hand") return marked ? "done" : "not_yet";
  const live = liveStatus(checks);
  if (live === "not_yet") return "not_yet";
  if (how === "live") return live === "unknown" && marked ? "done" : live;
  return marked ? "done" : live === "done" ? "not_yet" : "unknown";
}

const ORDER = Object.keys(ONBOARDING_LABELS) as OnboardingStepKey[];

/** Every step in the runbook's order, with the repo's limits, decided from the facts. */
export function onboarding(f: OnboardingFacts): Onboarding {
  const all = specs(f);
  const steps: OnboardingStep[] = ORDER.map((key) => {
    const spec = all[key];
    const marked = isMarkable(key) ? (f.marks[key] ?? null) : null;
    return {
      ...spec,
      label: ONBOARDING_LABELS[key],
      marked,
      status: stepStatus(spec.how, spec.checks, marked !== null),
    };
  });
  return {
    repo: f.repo.kind === "no_repo" ? null : f.repo.repo,
    limits: repoLimits(f.repo, f.repoCount),
    steps,
    refine: f.refine,
    complete: steps.every((s) => s.status === "done"),
    readAt: f.readAt,
  };
}

/** Every command the steps show for `repo`, for the runbook test. */
export function onboardingCommands(f: OnboardingFacts): OnboardingCommand[] {
  return onboarding(f).steps.flatMap((s) => s.commands);
}
