import {
  AGENT_TOKEN_ENVIRONMENT,
  type DeployKind,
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
import type { AgentTokenFact } from "./agent-token-sync";
import { baselineBranch } from "./baseline-branch";
import { agentTokenSteps } from "./onboarding-agent-token";
import { stepOwner } from "./onboarding-owner";
import { BASELINE_FILES, BASELINE_SOURCE_PATHS, isBaselineSource } from "./setup-checklist";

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
export const AGENT_ENVIRONMENT = AGENT_TOKEN_ENVIRONMENT;

/** Folders the API lists (one read each, ADR-0028): the limits' files and the platform files'. */
export const ONBOARDING_DIRS = [
  "",
  ".github",
  ".github/workflows",
  ".claude",
  "scripts",
  "docs",
] as const;
/**
 * The folders the source repo keeps platform files in (AI-747; `BASELINE_SOURCE_PATHS`' folders,
 * tested), listed only for that repo and only while a file is missing at its managed path.
 */
export const SOURCE_DIRS = [
  "template/.github/workflows",
  "template/.github",
  "platform/procedures",
] as const;

/** Folder listings by folder: `ONBOARDING_DIRS`, plus `SOURCE_DIRS` for the source repo. */
type OnboardingFiles = Partial<
  Record<(typeof ONBOARDING_DIRS)[number] | (typeof SOURCE_DIRS)[number], string[] | null>
>;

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
      files: OnboardingFiles;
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
       * The agent token's secrets (AI-565): set on the repo, on the `agent` environment and
       * (AI-1274) on the `review` environment
       * (false when it has none). Names only: a secret's value can't be read. Unknown until the
       * App holds Secrets and Environments (ADR-0212).
       */
      secrets: SettingFact<{ repo: boolean; environment: boolean; review?: boolean }>;
      /**
       * The App's open platform files PR (AI-524), read only while platform files are missing (null:
       * not read): the step links it, so there is nothing to run, only a PR to merge (AI-563).
       */
      baselinePr: SettingFact<BaselinePrFact | null> | null;
      /**
       * What the App's installation accepted (AI-563), read with `baselinePr`: without
       * `workflows` its PRs leave workflows and agent settings out, and the step links where
       * the permission is accepted.
       */
      appAccess: SettingFact<{ workflows: boolean; acceptUrl: string }> | null;
    };

/**
 * The App's open platform files PR: the registration PR (branch `baseline/<sha7>`, AI-113) or an update
 * PR (branch `baseline/update-<sha7>`, ADR-0202). Both hold every missing platform file, workflows
 * included (AI-563), so either is reviewed and merged with nothing to run.
 */
export interface BaselinePrFact {
  kind: "registration" | "update";
  number: number;
  url: string;
  /**
   * A registration PR opened before AI-563 has no workflows on its branch (`agent-run.yml`
   * missing): merging it leaves them out, so the step adds the update PR after it. Unset: unknown
   * or not a registration PR.
   */
  lacksWorkflows?: boolean;
}

/** The App's open platform files PR among open `baseline/` PRs, a registration PR first; null if none. */
export function baselinePrFact(
  open: readonly { number: number; url: string; branch: string }[],
): BaselinePrFact | null {
  const registration = open.find((p) => baselineBranch(p.branch)?.kind === "registration");
  if (registration)
    return { kind: "registration", number: registration.number, url: registration.url };
  const update = open.find((p) => baselineBranch(p.branch)?.kind === "update");
  return update ? { kind: "update", number: update.number, url: update.url } : null;
}

export interface OnboardingFacts {
  repoCount: number;
  repo: OnboardingRepoFacts;
  /** Where Andy installs the App on repos; null when the App isn't connected. */
  appInstallUrl: string | null;
  refine: ProvingRefine;
  buildEnabled: boolean;
  /** Auto-refine (ADR-0054) starts the first refine on an Up-next ticket on its own (AI-566). */
  autoRefine: boolean;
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
  /**
   * The control plane's Claude token for this repo (AI-565, ADR-0212), from the sync's ledger.
   * Null when the sync isn't configured: the token steps then show the `token` command.
   */
  agentToken: AgentTokenFact | null;
  readAt: string;
}

export const ONBOARDING_LABELS: Record<OnboardingStepKey, string> = {
  repo_app: "Repo and GitHub App",
  baseline_pr: "Merge the platform files PR",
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
export const BASELINE_CLI = "npx -y github:albernhagen/andy-intelligence#v1.10.0";
const baseline = (cmd: string) => `${BASELINE_CLI} ${cmd}`;
const done = (label: string): OnboardingCheck => ({ label, status: "done", detail: null });
const check = (label: string, ok: boolean, detail: string): OnboardingCheck =>
  ok ? done(label) : { label, status: "not_yet", detail };
const unknown = (label: string, detail: string): OnboardingCheck => ({
  label,
  status: "unknown",
  detail,
});

/** AI-564 (ADR-0216): the App sets these up on the platform files PR's merge; nothing to run. */
const APP_APPLIES = "The App applies these when the platform files PR merges:";
const SETTINGS_RETRY =
  "Nothing to run; this step reads done from the repo. If the App can't, Needs-you says why, and merging the next platform files PR retries.";
/** Where Andy grants the App Administration write (runbook github-app.md §8). */
export const ADMIN_GRANT_RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/github-app.md#8-grant-the-settings-permissions-adr-0173";

/** The grant runbook's link while a setting can't be read for lack of the App's permission. */
function adminLink(fact: SettingFact<unknown> | undefined): OnboardingStep["link"] | null {
  return fact?.kind === "unknown" && fact.error.includes("may not read")
    ? { label: "Grant the App Administration (runbook)", url: ADMIN_GRANT_RUNBOOK }
    : null;
}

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
      "no .nvmrc at the root: the platform installs Node only when it exists",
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

/**
 * Baseline files not on the default branch, from the folder listings. In the platform files'
 * source repo (`source`), a file at its manifest source path counts too (AI-747).
 */
export function missingBaselineFiles(files: OnboardingFiles, source = false): string[] {
  const listed = (path: string) => {
    const cut = path.lastIndexOf("/");
    const dir = (cut < 0 ? "" : path.slice(0, cut)) as keyof OnboardingFiles;
    return (files[dir] ?? []).includes(path.slice(cut + 1));
  };
  return BASELINE_FILES.filter((path) => {
    if (listed(path)) return false;
    const from = source ? BASELINE_SOURCE_PATHS[path] : undefined;
    return from === undefined || !listed(from);
  });
}

const prName = (pr: BaselinePrFact) => (pr.kind === "update" ? "update PR" : "platform files PR");

type StepSpec = Omit<OnboardingStep, "status" | "marked" | "label" | "owner">;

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

  const missing = r ? missingBaselineFiles(r.files, isBaselineSource(r.repo)) : [];
  const pr = r?.baselinePr?.kind === "read" ? r.baselinePr.value : null;
  // AI-563: without `workflows` the App's PRs leave workflows out; the step says where to accept it.
  const access = r?.appAccess?.kind === "read" ? r.appAccess.value : null;
  const refused = missing.length > 0 && access !== null && !access.workflows;
  const prWhy =
    r?.baselinePr?.kind === "unknown"
      ? `Couldn't read the App's platform files PR (${r.baselinePr.error}).`
      : "No open platform files PR from the App: open its update PR in project settings → Platform files.";
  const updateNext =
    "then open the App's update PR in project settings → Platform files: it adds the workflows";
  const mergeDetail = pr
    ? pr.lacksWorkflows
      ? `merge the App's ${prName(pr)}, ${updateNext}`
      : `merge the App's ${prName(pr)}`
    : "open the App's update PR in project settings → Platform files, then merge it";
  const baselineChecks: OnboardingCheck[] = r
    ? [
        ...(refused
          ? [
              check(
                "The App may write workflows",
                false,
                "accept the App's workflows permission on its installation page",
              ),
            ]
          : []),
        check("agent-run.yml on main", !missing.includes(AGENT_RUN_WORKFLOW), mergeDetail),
        check(
          "Every platform file on main",
          missing.length === 0,
          `missing: ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""}`,
        ),
      ]
    : [unknown("Platform files PR merged", why!)];

  const rulesetCheck: OnboardingCheck = !r
    ? unknown(`Ruleset ${PROTECT_MAIN_RULESET} active`, why!)
    : r.ruleset.kind === "unknown"
      ? unknown(`Ruleset ${PROTECT_MAIN_RULESET} active`, r.ruleset.error)
      : check(
          `Ruleset ${PROTECT_MAIN_RULESET} active`,
          r.ruleset.value,
          "the App applies it when the platform files PR merges",
        );

  const envChecks: OnboardingCheck[] = !r
    ? [unknown(`Environment ${AGENT_ENVIRONMENT}, main only`, why!)]
    : r.environment.kind === "unknown"
      ? [unknown(`Environment ${AGENT_ENVIRONMENT}, main only`, r.environment.error)]
      : [
          check(
            `Environment ${AGENT_ENVIRONMENT} exists`,
            r.environment.value.exists,
            "the App creates it when the platform files PR merges",
          ),
          check(
            "Deployment branches: main only",
            r.environment.value.exists && r.environment.value.mainOnly,
            "the App adds rule main when the platform files PR merges",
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
            "the App sets it when the platform files PR merges",
          ),
          check(
            "Workflow permissions: read repository contents",
            r.actions.value.readOnly,
            "the App sets it when the platform files PR merges",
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
      // AI-566: Add project picks a repo the App already sees; nothing to run.
      instruction:
        f.repo.kind === "no_repo"
          ? "The project has no repo: add one in project settings, then install the GitHub App on it if Add project's picker didn't list it."
          : f.repo.kind === "error"
            ? `Couldn't read the project's repo (${f.repo.error}). Press Check again; if it keeps failing, the error says what to fix.`
            : f.repo.kind === "not_installed"
              ? "The GitHub App can't see the project's repo: install it on the repo, then this step reads done."
              : "The project's repo, with the GitHub App installed on it. Add project picks it; nothing to run.",
      commands: [],
      // No repo: the fix is in project settings (in the app), so no outside link.
      link:
        // A failed read: the App may well be installed, so no install link.
        f.repo.kind !== "not_installed" ? null : link("Install the GitHub App", f.appInstallUrl),
      how: "live",
      checks: repoChecks,
    },
    baseline_pr: refused
      ? {
          key: "baseline_pr",
          instruction:
            "The App's installation hasn't accepted the workflows permission, so its platform files PRs leave workflows and agent settings out. Accept it on the installation page, then open the App's update PR in project settings → Platform files, review and merge it.",
          commands: [],
          link: link("Accept the App's permissions", access.acceptUrl),
          how: "live",
          checks: baselineChecks,
        }
      : {
          key: "baseline_pr",
          instruction: pr
            ? pr.lacksWorkflows
              ? `Review and merge the App's ${prName(pr)} #${pr.number}, ${updateNext}. This PR was opened before the App's first PR held workflows, so it leaves them out. Nothing to run; this step reads done once every file is on main.`
              : `Review and merge the App's ${prName(pr)} #${pr.number}: it holds every missing platform file, workflows and agent settings included, and never merges on its own. Nothing to run; this step reads done once every file is on main.`
            : `Review and merge the App's platform files PR: it opens when the repo is added and holds every missing platform file, workflows included. Nothing to run.${missing.length > 0 && r?.baselinePr ? ` ${prWhy}` : ""}`,
          commands: [],
          link: pr
            ? link(`Open ${prName(pr)} #${pr.number}`, pr.url)
            : link("Open the repo's pull requests", gh("/pulls")),
          how: "live",
          checks: baselineChecks,
        },
    repo_settings: {
      key: "repo_settings",
      instruction: `${APP_APPLIES} the platform rulesets, labels and security settings. ${SETTINGS_RETRY}`,
      commands: [],
      link: adminLink(r?.ruleset) ?? link("Open the repo's rulesets", gh("/settings/rules")),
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
      instruction: `${APP_APPLIES} the Actions settings: all actions and reusable workflows allowed, workflows read-only. ${SETTINGS_RETRY}`,
      commands: [],
      link: adminLink(r?.actions) ?? link("Open Actions settings", gh("/settings/actions")),
      how: "live",
      checks: actionsChecks,
    },
    ...agentTokenSteps({
      tok: f.agentToken,
      secrets: r?.secrets,
      envExists: r?.environment.kind === "read" && r.environment.value.exists,
      reviewCheck,
      envChecks,
      tokenCommand: baseline(`token ${repo}`),
      secretsLink: link("Open Actions secrets", gh("/settings/secrets/actions")),
      envLink: link("Open environments", gh("/settings/environments")),
    }),
    model_routing: {
      key: "model_routing",
      instruction:
        "The model each step uses, in two groups: chat in the web app (Claude API, paid per use) and background agent tasks (Actions, on your subscription). A new project saves the global defaults as its own routing, so nothing needs confirming; change it in project settings → Models. A later change to the global defaults doesn't move it.",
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
 * Applying the template Terraform root the platform files PR seeds in `infra/` (AI-109: M6.22), then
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
      "Once, for a project not yet deployed (skip if its environments are applied: mark done). After the platform files PR merges, in a clone of the repo: copy infra/terraform.tfvars.example to infra/terraform.tfvars with real values, create the state bucket, plan (expected counts: runbook project-env.md), apply, then set the repo variables from the output.",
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
    const status = stepStatus(spec.how, spec.checks, marked !== null);
    return {
      ...spec,
      label: ONBOARDING_LABELS[key],
      marked,
      status,
      owner: stepOwner({ ...spec, marked, status }, f.refine, f.autoRefine),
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
