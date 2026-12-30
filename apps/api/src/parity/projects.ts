import type { ParityEntry } from "./types";
import { P } from "./paths";

/**
 * Projects: create, list, settings, logo, setup and onboarding, the architecture foundation,
 * platform files, and who is signed in. Part of the parity registry (`../parity.ts`, AI-300).
 */

export const PROJECT_PARITY: readonly ParityEntry[] = [
  {
    action: "Create a project",
    routes: ["POST /api/projects"],
    tools: ["create_project"],
  },
  {
    action:
      "Add project's repo picker: repos the GitHub App can see, with suggested name and key (AI-562)",
    routes: ["GET /api/github/repos"],
    tools: ["list_installed_repos"],
  },
  {
    action: "Project list and settings",
    routes: ["GET /api/projects", `GET ${P}`, `PATCH ${P}`, `PUT ${P}/autonomy`],
    tools: ["list_projects", "get_project_settings", "set_setting"],
    settings: [
      "alertIdentity",
      "autonomy",
      "autoBuild",
      "autoBuildMaxSize",
      "toleranceRisk",
      "toleranceConfidence",
      "autoBump",
      "autopilot",
      "autoCatchUp",
      "autoPlan",
      "autoRefine",
      "dailyQuestionCap",
      "checkCommands",
      "e2eCommand",
      "systemReviews",
      "defaultWorker",
      "deployKind",
      "dispatchPriority",
      "emailNotifications",
      "environments",
      "mergeMode",
      "milestonesInOrder",
      "parallelBuilds",
      "paused",
      "epicRunsAtOnce",
      "runsAtOnce",
      "spendCaps",
    ],
    note: "Except Builds: web only, ADR-0063 (Builds is set only in the app). Over MCP `mergeMode` and `autonomy` never loosen merge mode (ADR-0124, AI-776). `spendCaps` is also its own route, below.",
  },
  {
    action: "Upload, read or remove a project's logo (AI-393)",
    routes: [`GET ${P}/logo`, `PUT ${P}/logo`, `DELETE ${P}/logo`],
    tools: ["get_project_logo", "set_project_logo", "remove_project_logo"],
  },
  {
    action: "Project setup checklist",
    routes: [`GET ${P}/setup`],
    tools: ["project_setup"],
  },
  {
    action: "Onboarding steps: read, mark a hand step done (AI-381)",
    routes: [`GET ${P}/onboarding`, `POST ${P}/onboarding/marks`],
    tools: ["project_setup"],
    note: "`project_setup` returns the steps as `onboarding` and marks with `mark`.",
  },
  {
    action: "Architecture foundation: read what the repo has, open the PR (AI-494)",
    routes: [`GET ${P}/architecture`, `POST ${P}/architecture`],
    tools: ["architecture_status", "seed_architecture"],
  },
  {
    action:
      "Platform files version and out-of-date files per repo; open the App's update PR (AI-496); each platform change's rollout across projects (AI-1057)",
    routes: [
      `GET ${P}/baseline`,
      "GET /api/baseline/rollouts",
      `POST ${P}/baseline/update`,
      `POST ${P}/baseline/settings`,
    ],
    tools: ["baseline_status", "open_baseline_update", "apply_baseline_settings"],
    note: "`baseline_status` without `project` returns the rollouts (GET /api/baseline/rollouts).",
  },
  {
    action:
      "Configure a project's platform files: each item follow, off or keep local with a reason; skip a manual update (AI-586); the project's own required checks (AI-795)",
    routes: [
      `GET ${P}/baseline-config`,
      `PUT ${P}/baseline-config/items`,
      `PUT ${P}/baseline-config/required-checks`,
      `PUT ${P}/baseline-config/catch-up-skips`,
    ],
    tools: ["get_baseline_config", "set_setting"],
    settings: ["baselineItem", "requiredChecks", "catchUpSkip"],
  },
  {
    action: "Who am I",
    routes: ["GET /api/me"],
    tools: ["status"],
  },
];
