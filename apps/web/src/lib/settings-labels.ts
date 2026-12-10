import type {
  DeployKind,
  EnvironmentPolicy,
  ExecutorKind,
  HarnessKey,
  MergeMode,
  PlanApproval,
  ProjectSettings,
  ProviderKey,
  RunStep,
  Size,
  StepMode,
  TierKey,
  UiStep,
  Worker,
} from "@andy/contracts";
import { MERGE_MODE_TEXT, type StepGroup } from "@andy/domain";
import { count } from "@/lib/format";

/**
 * Each project setting's name as the settings page shows it (AI-329). The change log uses the
 * same words, so "autoRefine: false → true" reads "Auto-refine: off → on".
 */
export const SETTING_LABELS: Record<keyof ProjectSettings, string> = {
  buildEnabled: "Builds",
  autoBuild: "Auto-build",
  planApproval: "Plan approval",
  autoRefine: "Auto-refine",
  autoBump: "Auto-bump security fixes",
  autoCatchUp: "Auto manual updates from the platform",
  autopilot: "Autopilot",
  autoPlan: "Auto-plan",
  systemReviews: "Weekly reviews",
  dailyQuestionCap: "Questions per day",
  autoMerge: "Auto-merge",
  mergeMode: "Merge mode",
  runsAtOnce: "Agent tasks at once",
  paused: "Paused",
  milestonesInOrder: "Milestones in order",
  autoBuildMaxSize: "Largest auto-build size",
  defaultWorker: "Default worker",
  executor: "Runs on",
  emailNotifications: "Email notifications",
  environments: "Environments",
  deployKind: "Deploy kind",
  checkCommands: "Agent checks",
  spendCaps: "Spend caps",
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
  epic: {
    label: "Per epic",
    description: MERGE_MODE_TEXT.epic,
    youMerge: "one PR per epic, and tickets with no epic",
  },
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

export const PLAN_APPROVAL_OPTIONS: Record<PlanApproval, SettingOption> = {
  none: { label: "Never", description: "No ticket waits for a plan; builds start straight away." },
  "m-and-l": {
    label: "Medium and large",
    description: "M and L tickets wait for you to approve a plan; S tickets build at once.",
  },
  all: { label: "Every ticket", description: "Every ticket waits for you to approve its plan." },
};

export const WORKER_OPTIONS: Record<Worker, SettingOption> = {
  agent: { label: "Agent", description: "An agent builds the ticket." },
  me: { label: "Me", description: "You build it; it shows as yours." },
  ask: { label: "Ask each ticket", description: "Each ticket waits for you to pick who works it." },
};

export const EXECUTOR_OPTIONS: Record<ExecutorKind, SettingOption> = {
  actions: { label: "GitHub Actions", description: "Agent tasks run in GitHub Actions." },
  local: {
    label: "Your computer (local runner)",
    description:
      "Agent tasks run on your computer (local runner) while it is present, else on Actions.",
  },
};

export const ENVIRONMENT_OPTIONS: Record<EnvironmentPolicy, SettingOption> = {
  "prod-only": { label: "Prod only", description: "Releases go to prod, with PR previews." },
  "dev-and-prod": {
    label: "Dev and prod",
    description: "Releases go to dev first, then a promote to prod.",
  },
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

/** Each picker setting's options, so the change log shows the same names as the page. */
const OPTION_LABELS: Partial<Record<keyof ProjectSettings, Record<string, SettingOption>>> = {
  mergeMode: MERGE_MODE_OPTIONS,
  planApproval: PLAN_APPROVAL_OPTIONS,
  defaultWorker: WORKER_OPTIONS,
  executor: EXECUTOR_OPTIONS,
  environments: ENVIRONMENT_OPTIONS,
  deployKind: DEPLOY_KIND_OPTIONS,
  autoBuildMaxSize: AUTO_BUILD_SIZE_OPTIONS,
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
    description: "Small tickets, refine, review, post-deploy checks, model checks and summaries.",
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
export const STEP_LABELS: Record<RunStep, RoutingLabel> = {
  refine: {
    name: "Refine",
    description:
      "Ticket in Up next → Ready ticket (Ready checklist filled), questions for you, or child tickets if too big",
  },
  plan: {
    name: "Plan",
    description: "Ready ticket → build plan you approve before its build starts",
  },
  build: { name: "Build", description: "Ticket → code and an open PR" },
  review: { name: "Review", description: "Open PR → adversarial and security review findings" },
  verify: {
    name: "Post-deploy check",
    description: "Deployed release → pass or fail per ticket; a pass moves the ticket to Done",
  },
  scout: {
    name: "Model check",
    description: "Provider model lists and agent task outcomes → weekly tier change proposal",
  },
  sync: { name: "Update from main", description: "Agent PR behind main → main merged into it" },
  fix: { name: "Fix", description: "Agent PR with failed required checks → fix commits" },
  "plan-project": {
    name: "Plan project",
    description: "Brief → project plan: milestones in order, each with its epic",
  },
  ideate: { name: "Shape an idea", description: "Idea → epic in Ideas and a spec draft PR" },
  summarize: { name: "Summarize", description: "A day's tickets and PRs → the digest's summary" },
  "plan-epic": {
    name: "Plan epic",
    description: "Epic → epic breakdown (draft child tickets) for your approval",
  },
  "draft-brief": { name: "Draft brief", description: "Your notes → draft brief" },
  "brief-chat": { name: "Brief chat", description: "Chat turn on the brief → updated draft brief" },
  "plan-chat": {
    name: "Plan chat",
    description: "Chat turn on the project plan → updated draft milestones",
  },
  "ideate-chat": {
    name: "Shape an idea chat",
    description: "Chat turn on an idea → updated draft epic and spec",
  },
  "milestone-chat": {
    name: "Milestone interview",
    description: "Chat turn on an approved milestone → draft epics and their child tickets",
  },
  "refine-chat": {
    name: "Refine chat",
    description: "Chat turn on a ticket in Up next → proposed ticket changes",
  },
  "epic-chat": {
    name: "Epic draft",
    description: "Epic → epic breakdown in one Claude turn (Draft tickets, Redraft, Send back)",
  },
  // AI-770: retired (never listed on Models); kept so older tasks still have a name.
  "milestone-review": {
    name: "Milestone review (retired)",
    description: "Finished milestone → findings; the weekly reviews cover this now",
  },
  "architecture-review": {
    name: "Weekly architecture review",
    description: "Code vs architecture docs, ADRs and agent rules → weekly findings",
  },
  "design-review": {
    name: "Weekly design review",
    description: "Web UI → weekly design findings",
  },
  "product-review": {
    name: "Weekly product review",
    description: "What shipped vs the brief → weekly product findings",
  },
  "summary-chat": {
    name: "Weekly summary",
    description: "The week's review findings → state-of-the-system summary, in one Claude turn",
  },
  chat: {
    name: "Chat with Andy Intelligence",
    description: "One turn of the chat you open from any item or the project",
  },
};

/** The two step groups (AI-439): where each runs and what pays for it. */
export const STEP_GROUP_LABELS: Record<StepGroup, RoutingLabel> = {
  chat: {
    name: "Chat in the web app",
    description:
      "A turn you wait on: one model call, on your Claude subscription when its chat switch is on, else the Claude API, paid per use and held by the spend caps. The model is the tier's first Claude route.",
  },
  background: {
    name: "Background steps",
    description:
      "Agent tasks on GitHub Actions or the local runner, and jobs nobody waits on. On your subscription by default, held by quota.",
  },
};

/**
 * The UI steps that run inline or as an agent task (AI-531): what each is, and what its agent
 * task does instead of the inline chat.
 */
export const UI_STEP_LABELS: Record<UiStep, RoutingLabel> = {
  brief: {
    name: "Project brief",
    description:
      "Inline: chat drafts the brief. Agent: a draft-brief task researches and drafts it.",
  },
  plan: {
    name: "Project plan",
    description: "Inline: chat plans the milestones. Agent: a plan-project task drafts them.",
  },
  ideate: {
    name: "Shape an idea",
    description: "Inline: chat shapes an idea into an epic. Agent: an agent task drafts it.",
  },
  refine: {
    name: "Refine (by hand)",
    description:
      "A ticket's Refine. Inline: chat proposes the changes. Agent: a refine task edits it. Auto-refine always runs as an agent.",
  },
  epic: {
    name: "Epic breakdown",
    description:
      "Draft tickets, Redraft and Send back. Inline: one Claude turn drafts the epic's tickets. Agent: a plan-epic task drafts them. Auto-plan always runs as an agent.",
  },
  chat: {
    name: "Chat with Andy Intelligence",
    description:
      "The chat you open from any item or the project. Inline: one model call answers in seconds. Agent: a read-only task on the repo answers in minutes (Agent isn't built yet, so it turns the chat off).",
  },
};

/** Inline or agent, as the Models page's toggle shows them. */
export const STEP_MODE_LABELS: Record<StepMode, RoutingLabel> = {
  inline: { name: "Inline", description: "A single Claude call; answers in seconds." },
  agent: {
    name: "Agent",
    description: "An agent task on Actions or the local runner; can read the repo, takes minutes.",
  },
};

/** Providers: who serves the model and how it is paid for. */
export const PROVIDER_LABELS: Record<ProviderKey, RoutingLabel & { paid: boolean }> = {
  "claude-sub": {
    name: "Claude subscription",
    description: "Claude through your plan; held by quota levels",
    paid: false,
  },
  "google-sub": {
    name: "Google subscription",
    description: "Gemini through your plan; held by quota and a daily task limit",
    paid: false,
  },
  openrouter: {
    name: "OpenRouter",
    description: "Many models, paid per use; counts against spend caps",
    paid: true,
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
  jules: { name: "Jules", description: "Google's coding agent, in its own cloud" },
  opencode: { name: "OpenCode", description: "An open coding agent for any provider's models" },
  direct: { name: "Direct call", description: "One model call, no agent; for summaries" },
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
