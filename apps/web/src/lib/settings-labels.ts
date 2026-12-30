import type {
  Confidence,
  DeployKind,
  EnvironmentPolicy,
  HarnessKey,
  MergeMode,
  ProjectPriority,
  ProjectSettings,
  ProviderKey,
  Risk,
  RoutedStep,
  Size,
  TierKey,
  DefaultWorker,
} from "@andy/contracts";
import { MERGE_MODE_TEXT, type StepGroup } from "@andy/domain";
import { count } from "@/lib/format";

/**
 * Each project setting's name as the settings page shows it (AI-329). The change log uses the
 * same words, so "autoRefine: false → true" reads "Auto-refine: off → on".
 */
export const SETTING_LABELS: Record<keyof ProjectSettings, string> = {
  // AI-1347, AI-1375: set in Defaults or over MCP; the change log shows it by this name.
  alertIdentity: "Alert identity",
  autoBuild: "Auto-build",
  // AI-1015: the size part of the Tolerance, which also limits what auto-build starts.
  autoBuildMaxSize: "Tolerance: size",
  autoBump: "Auto-bump security fixes",
  autoCatchUp: "Auto manual updates from the platform",
  autoMerge: "Auto-merge",
  autoPlan: "Auto-plan",
  autoRefine: "Auto-refine",
  autopilot: "Autopilot",
  buildEnabled: "Builds",
  checkCommands: "Agent checks",
  dailyQuestionCap: "Questions per day",
  defaultWorker: "Default worker",
  deployKind: "Deploy kind",
  dispatchPriority: "Project priority",
  e2eCommand: "E2E command",
  emailNotifications: "Email notifications",
  environments: "Environments",
  epicRunsAtOnce: "Runs at once per epic",
  mergeMode: "Merge mode",
  milestonesInOrder: "Milestones in order",
  parallelBuilds: "Parallel builds",
  paused: "Paused",
  runsAtOnce: "Agent tasks at once",
  spendCaps: "Spend caps",
  systemReviews: "Weekly reviews",
  toleranceConfidence: "Tolerance: confidence",
  toleranceRisk: "Tolerance: risk",
};

/** A setting's name for people; an unknown field keeps its own name. */
export const settingLabel = (field: string) =>
  (SETTING_LABELS as Record<string, string>)[field] ?? field;

/** One choice of a picker: its plain name and one line on what it does (AI-372). */
export interface SettingOption {
  label: string;
  description: string;
}

/** Merge modes by plain name, strictest first, with what still waits for Andy (ADR-0124). */
export const MERGE_MODE_OPTIONS: Record<MergeMode, SettingOption & { youMerge: string }> = {
  manual: { label: "Manual", description: MERGE_MODE_TEXT.manual, youMerge: "every PR" },
  "low-risk": {
    label: "Low risk",
    description: MERGE_MODE_TEXT["low-risk"],
    youMerge: "high-risk PRs",
  },
  "all-clean": {
    label: "Merge when green",
    description: MERGE_MODE_TEXT["all-clean"],
    youMerge: "owner-merge files only",
  },
};

export const WORKER_OPTIONS: Record<DefaultWorker, SettingOption> = {
  agent: { label: "Agent", description: "An agent builds the ticket." },
  me: { label: "Me", description: "You build it; it shows as yours." },
  ask: { label: "Ask each ticket", description: "Each ticket waits for you to pick who works it." },
};

export const ENVIRONMENT_OPTIONS: Record<EnvironmentPolicy, SettingOption> = {
  "prod-only": { label: "Prod only", description: "Releases go to prod, with PR previews." },
  "dev-and-prod": {
    label: "Dev and prod",
    description: "Releases go to dev first, then a promote to prod.",
  },
};

/** Who gets a freed agent task slot first when slots across projects are short (AI-1061). */
export const PROJECT_PRIORITY_OPTIONS: Record<ProjectPriority, SettingOption> = {
  high: { label: "High", description: "Takes a free slot before normal and low projects." },
  normal: { label: "Normal", description: "Takes turns with other normal projects." },
  low: { label: "Low", description: "Waits for high and normal projects, at most 30 minutes." },
};

/** How a project ships (ADR-0114); not a Deployment record's kind (deploy, promote, rollback). */
export const DEPLOY_KIND_OPTIONS: Record<DeployKind, SettingOption> = {
  none: { label: "No deploys", description: "This project does not deploy; only PRs and merges." },
  "cloud-run": {
    label: "Cloud Run",
    description: "Releases ship to Cloud Run on GCP, to the environments below.",
  },
};

/**
 * The largest ticket size auto-build starts (AI-725). The picker's "any" is the stored null; the
 * change log names null the same way (`settingValue`).
 */
export const AUTO_BUILD_SIZE_OPTIONS: Record<"any" | Size, SettingOption> = {
  any: { label: "Any size", description: "Auto-build starts every Ready ticket, sized or not." },
  S: {
    label: "Small only",
    description: "Only S tickets start on their own; M, L and unsized ones wait for you.",
  },
  M: {
    label: "Small and medium",
    description: "S and M tickets start on their own; L and unsized ones wait for you.",
  },
  L: {
    label: "Any sized ticket",
    description: "Every sized ticket starts on its own; unsized ones wait for you.",
  },
};

/** The Tolerance's risk part (AI-1015): the highest risk Autopilot answers questions at. */
export const TOLERANCE_RISK_OPTIONS: Record<Risk, SettingOption> = {
  low: {
    label: "Low risk only",
    description: "Medium and high risk tickets' questions wait for you.",
  },
  medium: {
    label: "Up to medium risk",
    description: "Only high risk tickets' questions wait for you.",
  },
  high: { label: "Any risk", description: "Risk never makes a question wait for you." },
};

/** The Tolerance's confidence part (AI-1015): the lowest confidence Autopilot answers at. */
export const TOLERANCE_CONFIDENCE_OPTIONS: Record<Confidence, SettingOption> = {
  high: {
    label: "Confident only",
    description: "Questions wait for you unless refine is confident.",
  },
  medium: {
    label: "Fairly confident or better",
    description: "Questions wait for you when refine is not confident.",
  },
  low: { label: "Any confidence", description: "Confidence never makes a question wait for you." },
};

/** Each picker setting's options, so the change log shows the same names as the page. */
const OPTION_LABELS: Partial<Record<keyof ProjectSettings, Record<string, SettingOption>>> = {
  mergeMode: MERGE_MODE_OPTIONS,
  defaultWorker: WORKER_OPTIONS,
  environments: ENVIRONMENT_OPTIONS,
  deployKind: DEPLOY_KIND_OPTIONS,
  dispatchPriority: PROJECT_PRIORITY_OPTIONS,
  autoBuildMaxSize: AUTO_BUILD_SIZE_OPTIONS,
  toleranceRisk: TOLERANCE_RISK_OPTIONS,
  toleranceConfidence: TOLERANCE_CONFIDENCE_OPTIONS,
};

/**
 * A setting's value for people: on/off, numbers with separators, "not set" for none, and a
 * picker's value by its option name ("low-risk" reads "Low risk") when `field` is given.
 */
export function settingValue(v: unknown, field?: string): string {
  if (v === true) return "on";
  if (v === false) return "off";
  // AI-725: no auto-build size limit is stored as null.
  if (v === null && field === "autoBuildMaxSize") return AUTO_BUILD_SIZE_OPTIONS.any.label;
  // AI-1375: a never-set alert identity uses the prod GCP project's default.
  if (v === null && field === "alertIdentity") return "default";
  if (v === null || v === undefined) return "not set";
  if (typeof v === "number") return count(v);
  if (typeof v === "string") {
    const options = field
      ? (OPTION_LABELS as Record<string, Record<string, SettingOption>>)[field]
      : undefined;
    return options?.[v]?.label ?? v;
  }
  // Switches by name (AI-588: weekly reviews): "architecture on, design off".
  if (
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === "boolean")
  ) {
    return Object.entries(v as Record<string, boolean>)
      .map(([k, on]) => `${k} ${on ? "on" : "off"}`)
      .join(", ");
  }
  return JSON.stringify(v);
}

/** A routing option's plain name and what it is for (AI-376: Models), keyed by its id. */
export interface RoutingLabel {
  name: string;
  description: string;
}

/** Tiers: what each is for. Sizes map S → Fast, M and L → Strong by default (`sizeTiers`, AI-634). */
export const TIER_LABELS: Record<TierKey, RoutingLabel> = {
  frontier: {
    name: "Frontier",
    description: "The most capable model (Fable by default), for work a step or ticket pins here.",
  },
  strong: {
    name: "Strong",
    description: "Medium and large tickets, project plans and shaping ideas.",
  },
  fast: {
    name: "Fast",
    description: "Small tickets, refine, review, post-deploy checks and summaries.",
  },
  cheap: {
    name: "Cheap",
    description: "The lowest cost (Haiku by default), for steps you move here.",
  },
};

/**
 * Steps (AI-635): what each reads → what it produces, in glossary terms only
 * (docs/architecture/glossary/).
 */
export const STEP_LABELS: Record<RoutedStep, RoutingLabel> = {
  "architecture-review": {
    name: "Weekly architecture review",
    description: "Code vs architecture docs, ADRs and agent rules → weekly findings",
  },
  "brief-chat": { name: "Brief chat", description: "Chat turn on the brief → updated draft brief" },
  build: { name: "Build", description: "Ticket → code and an open PR" },
  chat: {
    name: "Chat with Andy Intelligence",
    description: "One turn of the chat you open from any item or the project",
  },
  "design-review": {
    name: "Weekly design review",
    description: "Web UI → weekly design findings",
  },
  "draft-brief": { name: "Draft brief", description: "Your notes → draft brief" },
  "epic-chat": {
    name: "Epic draft",
    description: "Epic → epic breakdown in one Claude turn (Draft tickets, Redraft, Send back)",
  },
  "first-fill": {
    name: "First fill",
    description: "The repo → drafts of empty product and architecture sections",
  },
  fix: { name: "Fix", description: "Agent PR with failed required checks → fix commits" },
  ideate: { name: "Shape an idea", description: "Idea → epic in Ideas and a spec draft PR" },
  "ideate-chat": {
    name: "Shape an idea chat",
    description: "Chat turn on an idea → updated draft epic and spec",
  },
  improve: {
    name: "Weekly Improve run",
    description: "The week's repeated problems → at most 3 proposed fixes",
  },
  integrate: {
    name: "Integrator",
    description: "Epic whose tickets all merged → its e2e command's result on the epic",
  },
  "merged-pr-audit": {
    name: "Weekly merged PR audit",
    description: "A few of the week's merged PRs vs their tickets → tickets in Ideas",
  },
  "milestone-chat": {
    name: "Milestone interview",
    description: "Chat turn on an approved milestone → draft epics and their child tickets",
  },
  // AI-770: retired (never listed on Models); kept so older tasks still have a name.
  "milestone-review": {
    name: "Milestone review (retired)",
    description: "Finished milestone → findings; the weekly reviews cover this now",
  },
  plan: {
    name: "Plan",
    description: "Ready ticket → build plan you approve before its build starts",
  },
  "plan-chat": {
    name: "Plan chat",
    description: "Chat turn on the project plan → updated draft milestones",
  },
  "plan-epic": {
    name: "Plan epic",
    description: "Epic → epic breakdown (draft child tickets) for your approval",
  },
  "plan-project": {
    name: "Plan project",
    description: "Brief → project plan: milestones in order, each with its epic",
  },
  "preview-check": {
    name: "Preview check",
    description: "Agent PR's preview → pass, fail or skipped per acceptance criterion",
  },
  "product-review": {
    name: "Weekly product review",
    description: "What shipped vs the brief → weekly product findings",
  },
  refine: {
    name: "Refine",
    description:
      "Ticket in Up next → Ready ticket (Ready checklist filled), questions for you, or child tickets if too big",
  },
  "refine-chat": {
    name: "Refine chat",
    description: "Chat turn on a ticket in Up next → proposed ticket changes",
  },
  review: { name: "Review", description: "Open PR → adversarial and security review findings" },
  summarize: { name: "Summarize", description: "A day's tickets and PRs → the digest's summary" },
  "summary-chat": {
    name: "Weekly summary",
    description: "The week's review findings → state-of-the-system summary, in one Claude turn",
  },
  sync: { name: "Update from main", description: "Agent PR behind main → main merged into it" },
  verify: {
    name: "Post-deploy check",
    description: "Deployed release → pass or fail per ticket; a pass moves the ticket to Done",
  },
};

/** The step groups (AI-777, AI-1046): what each covers. Each has one tier on Models. */
export const STEP_GROUP_LABELS: Record<StepGroup, RoutingLabel> = {
  building: {
    name: "Building",
    description: "Build, fix and update from main. By size: the ticket's size picks the tier.",
  },
  chat: {
    name: "Chat",
    description:
      "The chat box and refining a new ticket. One Claude API call per turn, paid per use and held by the spend caps.",
  },
  planning: {
    name: "Planning",
    description:
      "Plan changes, briefs, epic breakdowns and tickets for the next epic; refine in the background.",
  },
  reviewing: {
    name: "Reviewing",
    description: "PR review, post-deploy checks, the integrator and the daily digest summary.",
  },
  "weekly-reviews": {
    name: "Weekly reviews",
    description:
      "The weekly architecture, design, product and system security reviews, and their summary. Frontier by default: they run once a week and look across the whole system.",
  },
};

/** Providers: who serves the model and how it is paid for. */
export const PROVIDER_LABELS: Record<ProviderKey, RoutingLabel & { paid: boolean }> = {
  "claude-sub": {
    name: "Claude subscription",
    description: "Claude through your plan; held by quota levels",
    paid: false,
  },
  "claude-api": {
    name: "Claude API",
    description: "Claude through an API key, paid per use; counts against spend caps",
    paid: true,
  },
};

/** Harnesses: the program that runs the model. */
export const HARNESS_LABELS: Record<HarnessKey, RoutingLabel> = {
  "claude-code": { name: "Claude Code", description: "Anthropic's coding agent" },
  direct: { name: "Direct call", description: "One Claude API call, no agent; for chat turns" },
};

/** Claude Code's model aliases, offered as quick picks on a Claude route (AI-471). */
export const CLAUDE_MODEL_PICKS: readonly { model: string; description: string }[] = [
  { model: "opus", description: "Opus 5.5: the default for hard work" },
  { model: "sonnet", description: "Sonnet 5.5: fast, everyday work" },
  { model: "haiku", description: "Haiku 5.5: the cheapest" },
  { model: "fable", description: "Fable 5.2: the most capable, about twice Opus's price" },
];

/** A model id as a name: "opus" reads "Opus", "gemini-2.5-flash" reads "Gemini 2.5 flash". */
export const modelName = (model: string) =>
  model.length === 0 ? "No model" : (model[0]!.toUpperCase() + model.slice(1)).replace(/-/g, " ");
