import { z } from "zod";

export const Id = z.string().min(1);
export type Id = z.infer<typeof Id>;

/**
 * A question's id as callers send it (URL path, MCP tool input). Two forms exist: a UUID for
 * questions Andy or the system asked, and `<runId>-q<n>` for questions an agent run asked
 * (`runQuestionId`). Letters, digits and `-` only, so it is safe in a storage path (no `/`, no
 * `.`, and never Firestore's reserved `__name__` form); capped.
 */
export const QuestionId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "Invalid question id");
export type QuestionId = z.infer<typeof QuestionId>;

export const Timestamp = z.iso.datetime({ offset: true });

/**
 * Workflow stages (ARCHITECTURE §4.1). Needs-you is a flag, not a stage. Done and Cancelled are
 * terminal; only Andy cancels, and a cancelled ticket reopens to Backlog. Verifying (AI-181,
 * ADR-0114) sits between Ready for review and Done for projects that deploy; it is dormant until
 * the verify task ships (`VERIFYING_SWITCH` in @andy/domain). Added value: no SCHEMA_VERSION bump.
 */
export const Stage = z.enum([
  "backlog",
  "ready",
  "in_progress",
  "ready_for_review",
  "verifying",
  "done",
  "cancelled",
]);
export type Stage = z.infer<typeof Stage>;

/**
 * ADR-0058: Ticket model. Type changes readiness, refine and build; an epic never runs. A spike
 * (AI-99) answers a question in a findings doc under `docs/`: no product code.
 */
export const TicketType = z.enum(["epic", "feature", "chore", "bug", "spike"]);
export type TicketType = z.infer<typeof TicketType>;

export const Size = z.enum(["S", "M", "L"]);
export type Size = z.infer<typeof Size>;

export const TierKey = z.enum(["frontier", "strong", "fast", "cheap"]);
export type TierKey = z.infer<typeof TierKey>;

/**
 * Who serves the model and how it is paid for: the Claude subscription, or the Claude API with a
 * key, paid per use (ADR-0273: the Google subscription and OpenRouter were never used and are gone).
 */
export const ProviderKey = z.enum(["claude-sub", "claude-api"]);
export type ProviderKey = z.infer<typeof ProviderKey>;

/**
 * The program that runs the model: Claude Code for agent tasks, or `direct`, one Claude API call
 * with no tools (chat turns only, never a tier's route). Jules and OpenCode are gone (ADR-0273);
 * the `Executor` port stays so another can be added back.
 */
export const HarnessKey = z.enum(["claude-code", "direct"]);
export type HarnessKey = z.infer<typeof HarnessKey>;

/**
 * Agent-task steps. `plan-project` (AI-134) was project-level, with no ticket; retired (AI-961). The executor runs only the read-only steps it lists, build and sync, and refuses others.
 * `summarize` (AI-323) wrote the project digest's summary until AI-1535 (ADR-0781); retired, as
 * `summary-chat` below.
 * `plan-epic` (AI-383, ADR-0155) drafts an epic's child tickets; its runs are on the epic.
 * `draft-brief` (AI-412, ADR-0167) drafted the brief from Andy's notes and `brief-chat` (AI-423,
 * ADR-0171) was one chat turn on the brief step; both are retired (AI-960): the Product page
 * writes the brief. Chat steps are direct Claude API calls, never agent tasks, and their runs have
 * no ticket. `plan-chat` (AI-432, ADR-0179) was one turn on the plan step (removed, AI-961), `milestone-chat` (AI-434, ADR-0181) was a milestone's interview (removed, AI-959), and `refine-chat` (AI-436, ADR-0187) on a
 * ticket (its runs carry no ticket either, as every chat step's).
 * `milestone-review` (AI-483, ADR-0200) is retired (AI-770, ADR-0271): the weekly reviews cover a
 * finished milestone. Nothing starts it; it stays so runs and routing configs stored before still
 * read (domain `RETIRED_STEPS`; `LIVE_STEPS` leaves it out). `ideate` and `ideate-chat` (Shape an
 * idea, AI-134, AI-433) are retired the same way (AI-779): Plan this change replaced them.
 * `summary-chat` (AI-593) wrote the weekly summary; retired the same way (AI-1536, ADR-0772).
 * `epic-chat` (AI-527, ADR-0205) drafts an epic's tickets in one direct Claude turn (the
 * breakdown panel's Draft, Redraft and Send back); unlike other chat steps its run carries the epic.
 * `fix` (AI-443, ADR-0178) fixes failed required checks on an open agent PR; an editing step like sync.
 * `architecture-review`, `design-review` and `product-review` (AI-588, ADR-0221) are the weekly
 * system reviews: read-only, project-level (no ticket); one step per review type, so each loads its
 * own procedure and has its own tier. `merged-pr-audit` (AI-1068) joined them: it reads a sample
 * of the week's merged PRs against their tickets.
 * `chat` (AI-644, ADR-0234) is one turn of Chat with Andy Intelligence, the drawer opened from any
 * item or the project; its runs carry no ticket, as every chat step's.
 * `first-fill` (AI-741, ADR-0297) is project-level and read-only: it drafts every empty product
 * and architecture section; its drafts are stored as pending section changes.
 * `integrate` (AI-857, ADR-0352) is the integrator: once every ticket of an epic has merged, it
 * runs the project's e2e command on the latest default branch; read-only, its run is on the epic.
 * `preview-check` (AI-878, AI-879, ADR-0424, ADR-0458) checks an agent PR's preview against its
 * ticket's acceptance criteria in a headless browser; read-only, its run is on the ticket.
 * `live-check` (AI-1468, ADR-0733) judges a ticket's criteria from evidence in its prompt; read-only,
 * its run is on the ticket and opens no PR.
 */
export const RunStep = z.enum([
  "refine",
  /** History only: the ticket plan step was removed (AI-769). Old runs carry it; nothing starts one. */
  "plan",
  "build",
  "review",
  "verify",
  /** History only: the removed weekly model check (ADR-0273). Old runs carry it; nothing starts one. */
  "scout",
  "sync",
  /** History only: the project plan was removed (AI-961); Plan this change replaced it. */
  "plan-project",
  /** History only: Shape an idea was removed (AI-779). Old runs carry it; nothing starts one. */
  "ideate",
  "plan-epic",
  "summarize",
  /** History only: drafting the brief from notes was removed (AI-960). */
  "draft-brief",
  /** History only: the brief chat was removed (AI-960). */
  "brief-chat",
  /** History only: the plan chat was removed (AI-961). */
  "plan-chat",
  /** History only: the Shape an idea chat was removed (AI-779). */
  "ideate-chat",
  /** History only: the milestone interview was removed (AI-959). */
  "milestone-chat",
  "fix",
  "refine-chat",
  "milestone-review",
  "epic-chat",
  "architecture-review",
  "design-review",
  "product-review",
  /** History only: the weekly summary was removed (AI-1536). */
  "summary-chat",
  "chat",
  "first-fill",
  "integrate",
  "merged-pr-audit",
  "preview-check",
  /** AI-1117: the weekly Improve task (ADR-0513, ADR-0520): proposes up to 3 fixes per project. */
  "improve",
  /** AI-1468 (ADR-0733): answers a live check ticket from evidence the control plane read. */
  "live-check",
]);
export type RunStep = z.infer<typeof RunStep>;

/** The steps routing and settings offer: every step but history-only `scout` (ADR-0273). */
export const RoutedStep = RunStep.exclude(["scout"]);
export type RoutedStep = z.infer<typeof RoutedStep>;

export const Urgency = z.enum(["low", "normal", "high"]);
export type Urgency = z.infer<typeof Urgency>;

export const PolicyScope = z.enum(["global", "project", "epic", "ticket"]);
export type PolicyScope = z.infer<typeof PolicyScope>;

/**
 * `scout`: the weekly model refresh (AI-477), which moves model aliases; the removed model check
 * (ADR-0273) also proposed config changes as it, and those stored decisions still parse.
 */
export const Actor = z.enum(["andy", "ui", "agent", "scout"]);
export type Actor = z.infer<typeof Actor>;

/**
 * How much a Claude model thinks and works before it answers (AI-675): the API's
 * `output_config.effort`, Claude Code's `--effort`. Unset: the model's own default.
 */
export const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof Effort>;

/**
 * A (harness, provider, model) triple — one entry in a tier's ordered route list — with an
 * optional effort level (AI-675; Claude routes only, `routeProblem`).
 */
export const Route = z.object({
  harness: HarnessKey,
  provider: ProviderKey,
  model: z.string().min(1),
  effort: Effort.optional(),
});
export type Route = z.infer<typeof Route>;
