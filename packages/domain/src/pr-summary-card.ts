import {
  ACTIVE_RUN_STATUSES,
  type ChangedFile,
  type CodeHost,
  type CodeHostEvent,
  type Milestone,
  type MilestoneStore,
  type Project,
  type Run,
  type RunStore,
  type TaskEvalRun,
  type TaskEvalStore,
  TASK_EVAL_LIMITS,
  type Stage,
  type Ticket,
  type WorkTracker,
  type Listing,
} from "@andy/contracts";
import { ticketCost } from "./cost";
import { attention, attentionBreakdown, attentionLabel, type AttentionTicket } from "./scores";
import { ticketKeyFor } from "./pull-requests";
import { isNonTestSource } from "./release-notes";
import { redactTokens } from "./private-text";

/**
 * The summary card on every pull request linked to a ticket (AI-665, ADR-0238): one renderer,
 * written by the control plane into the description of PRs in every registered repo, so build,
 * App and session PRs here and in managed projects show the same facts: the ticket deep-linked
 * to the web UI, its epic and milestone, the model and tier of its agent tasks, what they cost,
 * net non-test source lines (AI-825), Attention (AI-1048) and acceptance criteria. Rewritten
 * when a PR opens, reopens, turns ready or merges, so stage and cost are current at review and
 * final at merge; pushes and edits only restore it.
 *
 * Text from tickets and milestones is untrusted: every piece is escaped (`cell`) so it can't
 * break the table, ping anyone, reference or close an issue, link out, add HTML or read as a
 * release-note label. Anyone who can read the PR sees the card; only people with push access
 * choose its ticket, since fork PRs get none (R-AI-665).
 */

/** Opens the card. Text between the markers belongs to the control plane and is replaced. */
export const PR_CARD_START =
  "<!-- andy-intelligence:pr-summary v1 (written by Andy Intelligence; edits inside are replaced) -->";
export const PR_CARD_END = "<!-- /andy-intelligence:pr-summary -->";
/** The start marker's stable prefix: a later version still finds and replaces an older card. */
const START_PREFIX = "<!-- andy-intelligence:pr-summary";

const ZWSP = "\u200b";
/** Most agent tasks the card lists, newest first; the totals still count every one. */
export const PR_CARD_MAX_TASKS = 10;
/** Most acceptance criteria the card lists. */
export const PR_CARD_MAX_CRITERIA = 12;
/** Most characters of one untrusted text cell. */
const CELL_MAX = 200;
/** Parent hops walked to find the top-level epic (as `topLevelOf`'s cycle guard). */
const MAX_PARENT_HOPS = 5;
/**
 * Longest description the card is written into (GitHub refuses bodies over 65,536 characters).
 * A longer one is left alone rather than cut.
 */
export const PR_BODY_MAX = 60_000;

const STAGE_TEXT: Record<Stage, string> = {
  backlog: "Backlog",
  ready: "Ready",
  in_progress: "In progress",
  ready_for_review: "In review",
  verifying: "Post-deploy check",
  done: "Done",
  cancelled: "Cancelled",
};

const TYPE_TEXT: Record<NonNullable<Ticket["type"]>, string> = {
  epic: "Epic",
  feature: "Feature",
  chore: "Chore",
  bug: "Bug",
  spike: "Spike",
};

export type PrCardTicket = Pick<
  Ticket,
  "key" | "title" | "type" | "size" | "stage" | "acceptanceCriteria"
> &
  Partial<AttentionTicket>;

/** The PR's non-test source lines (AI-825): what it adds and removes, over how many files. */
export interface NetCodeLines {
  added: number;
  removed: number;
  files: number;
  /** False when the PR has more files than the host lists: the counts cover the listed ones. */
  complete: boolean;
}

/**
 * Net code lines from the PR's changed files: source files only, tests and docs left out
 * (`isNonTestSource`). Null when a source file's line counts weren't read: a partial sum would
 * read as the whole.
 */
export function netCodeLines(listing: Listing<ChangedFile>): NetCodeLines | null {
  const source = listing.items.filter((f) => isNonTestSource(f.path));
  let added = 0;
  let removed = 0;
  for (const f of source) {
    if (f.additions === undefined || f.deletions === undefined) return null;
    added += f.additions;
    removed += f.deletions;
  }
  return { added, removed, files: source.length, complete: listing.complete };
}

export interface PrCardInput {
  /** The web UI's origin, e.g. https://ai.andybernhagen.com (no trailing slash). */
  appUrl: string;
  projectId: string;
  ticket: PrCardTicket;
  epic: Pick<Ticket, "key" | "title"> | null;
  milestone: Pick<Milestone, "id" | "name"> | null;
  /** The ticket's agent tasks, newest first (`RunStore.listForTicket`). */
  runs: readonly Pick<
    Run,
    "step" | "route" | "modelVersion" | "tier" | "status" | "costUsd" | "costIsEstimate" | "usage"
  >[];
  /** Absent or null: not read, and the card leaves the row out. */
  code?: NetCodeLines | null;
  /** AI-886: the PR's newest task eval run; absent or null: it has none, and the card has no Eval row. */
  evalRun?: PrCardEvalRun | null;
}

/** What the Eval row reads from a task eval run. */
export type PrCardEvalRun = Pick<TaskEvalRun, "status" | "verdict" | "stopReason">;

/**
 * AI-886: "Passed: 80% pass rate · $0.42 per passed case · main run 85%, $0.40". The verdict is
 * the run's own (AI-701): against the newest main run on the same models, it fails when the pass
 * rate drops over 10 points or cost per passed case rises over 25%. Text is system-written, but
 * escaped like all card text.
 */
function evalText(run: PrCardEvalRun, link: string): string {
  const v = run.verdict;
  if (run.status === "running") return `Running · [run](${link})`;
  if (!v) {
    const why = run.stopReason ? `: ${cell(run.stopReason)}` : "";
    return `No result, the run ${run.status}${why} · [run](${link})`;
  }
  const label = { passed: "Passed", failed: "Failed", no_baseline: "No main run to compare" }[
    v.state
  ];
  const baseline =
    v.baselinePassRate === null
      ? null
      : `main run ${v.baselinePassRate}%${
          v.baselineCostPerCompletedUsd === null ? "" : `, ${usd(v.baselineCostPerCompletedUsd)}`
        }`;
  return [
    label,
    `${v.passRate}% pass rate`,
    v.costPerCompletedUsd === null
      ? "no case passed"
      : `${usd(v.costPerCompletedUsd)} per passed case`,
    baseline,
    ...v.reasons.map(cell),
    `[run](${link})`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * One line of untrusted text, safe in a table cell or list item: whitespace collapsed, tokens
 * redacted, capped, markdown and HTML specials escaped; mentions, issue references and URLs broken
 * with a zero-width space.
 */
export function cell(text: string | null | undefined): string {
  // Redacted before the cap, which would otherwise leave the start of a token behind.
  let s = redactTokens((text ?? "").replace(/\s+/g, " ").trim());
  if (s.length > CELL_MAX) s = `${s.slice(0, CELL_MAX - 1)}…`;
  return (
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/([\\`*_[\]|~!])/g, "\\$1")
      // No mentions, issue references ("#5", "o/r#5": a closing keyword before one closes it on
      // merge) or links (a full URL is a reference too, and a phishing risk): each broken with a
      // zero-width space.
      .replace(/([@#])(?=\w)/g, `$1${ZWSP}`)
      .replace(/:\/\//g, `:/${ZWSP}/`)
      .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`)
      // "GH-5" is a reference too; closing keywords themselves are broken as a second guard.
      .replace(/\bGH-(?=\d)/gi, (m) => `${m.charAt(0)}${ZWSP}${m.slice(1)}`)
      .replace(/\b(close|fix|resolve)(s|d|ed)?\b/gi, (m) => `${m.charAt(0)}${ZWSP}${m.slice(1)}`)
  );
}

/** Agent task steps that write the PR's code; without one, the code came from a session. */
const CODE_STEPS: readonly string[] = ["build", "sync", "fix"];

const usd = (n: number) => `$${n.toFixed(2)}`;

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const count = (n: number) => n.toLocaleString("en-US");

/** "+120 net non-test source lines · 130 added, 10 removed in 4 files"; informs, never judges. */
function codeText(code: NetCodeLines): string {
  const net = code.added - code.removed;
  const sign = net > 0 ? "+" : net < 0 ? "-" : "";
  return [
    `${sign}${count(Math.abs(net))} net non-test source lines`,
    `${count(code.added)} added, ${count(code.removed)} removed in ${plural(code.files, "file")}`,
    code.complete ? null : "the PR has more files than were listed: counts cover the listed ones",
  ]
    .filter(Boolean)
    .join(" · ");
}

const ticketUrl = (appUrl: string, projectId: string, key: string) =>
  `${appUrl}/p/${encodeURIComponent(projectId)}/t/${encodeURIComponent(key)}`;

const capitalised = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The Attention row (AI-1048): the level, then each part with its escaped reason, "High
 * attention · Size M: two screens · Risk high: touches auth"; null with no Attention.
 */
function attentionText(ticket: Partial<AttentionTicket>): string | null {
  const level = attention({
    risk: ticket.risk ?? null,
    confidence: ticket.confidence ?? null,
    productImpact: ticket.productImpact ?? null,
    architectureImpact: ticket.architectureImpact ?? null,
  });
  if (!level) return null;
  const parts = attentionBreakdown(ticket).map(
    (p) => `${p.label} ${p.value}${p.reason ? `: ${cell(p.reason)}` : ""}`,
  );
  return [capitalised(attentionLabel(level)), ...parts].join(" · ");
}

/** The card, markers included. Pure: the same input always renders the same text. */
export function renderPrCard(input: PrCardInput): string {
  const { appUrl, projectId, ticket, epic, milestone, runs, code, evalRun } = input;
  const facts = [
    ticket.type ? TYPE_TEXT[ticket.type] : null,
    ticket.size ? `Size ${ticket.size}` : null,
    STAGE_TEXT[ticket.stage],
  ].filter(Boolean);
  const rows: [string, string][] = [];

  rows.push([
    "Epic",
    epic
      ? `[${cell(`${epic.key}: ${epic.title}`)}](${ticketUrl(appUrl, projectId, epic.key)})`
      : "None",
  ]);
  rows.push([
    "Milestone",
    milestone
      ? `[${cell(milestone.name)}](${appUrl}/p/${encodeURIComponent(projectId)}/m/${encodeURIComponent(milestone.id)})`
      : "None",
  ]);

  const latest = runs[0];
  rows.push([
    "Model",
    latest
      ? `${cell(latest.modelVersion ?? latest.route.model)} · ${latest.tier ? `${latest.tier} tier` : "pinned model"} · latest agent task: ${latest.step}`
      : "No agent task yet: written in a session or by hand",
  ]);

  const cost = ticketCost(runs as Run[]);
  const running = runs.filter((r) => ACTIVE_RUN_STATUSES.includes(r.status)).length;
  const costParts = [
    usd(cost.estimatedCostUsd),
    cost.paidCostUsd > 0 && cost.subscriptionCostUsd > 0
      ? `${usd(cost.paidCostUsd)} paid, ${usd(cost.subscriptionCostUsd)} subscription at API rates`
      : cost.subscriptionCostUsd > 0
        ? "subscription use at API rates"
        : cost.paidCostUsd > 0
          ? "paid"
          : null,
    plural(cost.completedRuns, "agent task"),
    cost.tokensIn + cost.tokensOut > 0
      ? `${tokens(cost.tokensIn)} tokens in, ${tokens(cost.tokensOut)} out`
      : null,
    cost.unknownRuns > 0 ? `${cost.unknownRuns} with unknown cost` : null,
    running > 0 ? `${running} still running` : null,
  ].filter(Boolean);
  // AI-745: thread sessions and hand work report no cost, so $0 there would mislead.
  const built = runs.some((r) => CODE_STEPS.includes(r.step));
  rows.push([
    "Cost",
    runs.length === 0
      ? "Not tracked: no agent tasks (built in a session or by hand, which reports no cost)"
      : built
        ? costParts.join(" · ")
        : `${costParts.join(" · ")} · agent tasks only: the code was not built by one, so its cost is not tracked`,
  ]);

  if (code) rows.push(["Code", codeText(code)]);

  if (evalRun) rows.push(["Eval", evalText(evalRun, `${appUrl}/settings/models`)]);

  const attentionRow = attentionText(ticket);
  if (attentionRow) rows.push(["Attention", attentionRow]);

  const lines = [
    PR_CARD_START,
    `| [${cell(`${ticket.key}: ${ticket.title}`)}](${ticketUrl(appUrl, projectId, ticket.key)}) | ${facts.join(" · ")} |`,
    "| --- | --- |",
    ...rows.map(([name, value]) => `| **${name}** | ${value} |`),
  ];

  const shownRuns = runs.slice(0, PR_CARD_MAX_TASKS);
  const criteria = ticket.acceptanceCriteria.slice(0, PR_CARD_MAX_CRITERIA);
  if (shownRuns.length > 0 || criteria.length > 0) {
    const summary = [
      shownRuns.length > 0 ? `Agent tasks (${runs.length})` : null,
      criteria.length > 0 ? `acceptance criteria (${ticket.acceptanceCriteria.length})` : null,
    ]
      .filter(Boolean)
      .join(" and ");
    lines.push("", `<details><summary>${capitalised(summary)}</summary>`, "");
    if (shownRuns.length > 0) {
      lines.push(
        "| Agent task | Model | Tier | Status | Cost |",
        "| --- | --- | --- | --- | --- |",
      );
      for (const r of shownRuns) {
        const c =
          r.costUsd === null ? "unknown" : `${usd(r.costUsd)}${r.costIsEstimate ? " (est.)" : ""}`;
        lines.push(
          `| ${r.step} | ${cell(r.modelVersion ?? r.route.model)} | ${r.tier ?? "pinned"} | ${r.status} | ${c} |`,
        );
      }
      if (runs.length > shownRuns.length) {
        lines.push("", `…and ${runs.length - shownRuns.length} older; the ticket lists every one.`);
      }
    }
    if (criteria.length > 0) {
      // Numbered, never "- ": a criterion starting "What changed:" must not read as a label.
      lines.push(
        "",
        "**Acceptance criteria**",
        "",
        ...criteria.map((c, i) => `${i + 1}. ${cell(c)}`),
      );
      if (ticket.acceptanceCriteria.length > criteria.length) {
        lines.push(
          `${criteria.length + 1}. …and ${ticket.acceptanceCriteria.length - criteria.length} more on the ticket.`,
        );
      }
    }
    lines.push("", "</details>");
  }
  lines.push(PR_CARD_END);
  return lines.join("\n");
}

/**
 * Where the first paragraph that says something ends (its first line as `descriptionFirstLine`
 * finds it: leading blank lines, HTML comments and a "_Requested by …_" line skipped; then up to
 * the next blank line, so a wrapped first line, such as a release-note label, stays whole), or
 * -1 when there is none.
 */
function firstLineEnd(body: string): number {
  let i = 0;
  for (let skipped = 0; skipped <= 8; skipped++) {
    while (i < body.length && /\s/.test(body.charAt(i))) i++;
    if (i >= body.length) return -1;
    if (body.startsWith("<!--", i)) {
      const end = body.indexOf("-->", i + 4);
      if (end < 0) return -1;
      i = end + 3;
      continue;
    }
    const nl = body.indexOf("\n", i);
    const end = nl < 0 ? body.length : nl;
    if (body.slice(i, end).startsWith("_Requested by ")) {
      i = end;
      continue;
    }
    return paragraphEnd(body, end);
  }
  return -1;
}

/** The end of the line block that ends at `from`'s line: before the next blank line, or the end. */
function paragraphEnd(body: string, from: number): number {
  let end = from;
  while (end < body.length) {
    const next = body.indexOf("\n", end + 1);
    const lineEnd = next < 0 ? body.length : next;
    if (body.slice(end + 1, lineEnd).trim() === "") return end;
    end = lineEnd;
  }
  return end;
}

/**
 * `body` with `card` in it: an existing card (any version) replaced in place; else the card
 * right after the first paragraph that says something, so ticket linking (which reads that line) and
 * the release-note check are unchanged; else appended.
 */
export function withPrCard(body: string, card: string): string {
  const start = body.indexOf(START_PREFIX);
  if (start >= 0) {
    const end = body.indexOf(PR_CARD_END, start);
    if (end >= 0) return body.slice(0, start) + card + body.slice(end + PR_CARD_END.length);
  }
  const at = firstLineEnd(body);
  if (at < 0) return body.trim() ? `${body.trimEnd()}\n\n${card}\n` : `${card}\n`;
  return `${body.slice(0, at)}\n\n${card}\n${body.slice(at)}`;
}

/** PR actions that rewrite the card: the ones that change what it shows (merges too). */
const REFRESH_ACTIONS = ["opened", "reopened", "ready_for_review"];
/**
 * Frequent actions that only restore a missing card (an edit removed it, or an earlier write
 * failed): one GitHub read, and no store read while the card is there (AI-710's read budget).
 */
const RESTORE_ACTIONS = ["synchronize", "edited"];

export interface PrCardResult {
  result: "written" | "unchanged" | "ignored";
  reason?: "action" | "fork" | "no_key" | "no_ticket" | "missing" | "skipped" | "present";
  ticket?: string;
}

export interface PrCardDeps {
  tracker: Pick<WorkTracker, "getTicketByKey" | "getTicket">;
  runs: Pick<RunStore, "listForTicket">;
  milestones: Pick<MilestoneStore, "get"> | null;
  codeHost: Pick<CodeHost, "editPullRequestBody" | "getPullRequestDetails" | "listChangedFiles">;
  appUrl: string;
  /** AI-886: the task eval runs and the platform repo they test PRs of; null: no Eval row. */
  evals?: { store: Pick<TaskEvalStore, "listRecent">; repo: string } | null;
}

/**
 * Writes the card on PR events (AI-665). Reads: the ticket, its parents, milestone, runs, the PR's
 * changed files (AI-825: line counts), its eval run (AI-886), body. Only when the card is written, never while it's there.
 */
export class PrSummaryCards {
  constructor(private readonly deps: PrCardDeps) {}

  /** Whether `record` is a delivery the card follows. */
  static follows(record: CodeHostEvent): boolean {
    if (record.kind !== "pull_request") return false;
    const pr = record.pullRequest;
    if (record.action === "closed") return pr.state === "merged";
    return [...REFRESH_ACTIONS, ...RESTORE_ACTIONS].includes(record.action) && pr.state === "open";
  }

  async refresh(record: CodeHostEvent, project: Project): Promise<PrCardResult> {
    if (record.kind !== "pull_request" || !PrSummaryCards.follows(record)) {
      return { result: "ignored", reason: "action" };
    }
    const pr = record.pullRequest;
    if (pr.fromFork) return { result: "ignored", reason: "fork" };
    const key = ticketKeyFor(project.key, pr);
    if (!key) return { result: "ignored", reason: "no_key" };
    if (RESTORE_ACTIONS.includes(record.action)) {
      const details = await this.deps.codeHost.getPullRequestDetails(record.repo, pr.number);
      if (!details) return { result: "ignored", reason: "missing", ticket: key };
      if (details.body.includes(START_PREFIX)) {
        return { result: "ignored", reason: "present", ticket: key };
      }
    }
    const ticket = await this.deps.tracker.getTicketByKey(project.id, key);
    if (!ticket) return { result: "ignored", reason: "no_ticket", ticket: key };

    const [chain, runs, code, evalRun] = await Promise.all([
      this.parents(project.id, ticket),
      this.deps.runs.listForTicket(project.id, ticket.id),
      this.codeLines(record.repo, pr.number),
      this.evalRun(record.repo, pr.number),
    ]);
    const top = chain.at(-1) ?? ticket;
    const milestoneId = top.type === "epic" ? (top.milestoneId ?? null) : null;
    const milestone =
      milestoneId && this.deps.milestones
        ? await this.deps.milestones.get(project.id, milestoneId)
        : null;
    const card = renderPrCard({
      appUrl: this.deps.appUrl,
      projectId: project.id,
      ticket,
      epic: chain[0] ?? null,
      milestone,
      runs,
      code,
      evalRun,
    });
    const outcome = await this.deps.codeHost.editPullRequestBody(record.repo, pr.number, (body) =>
      body.length > PR_BODY_MAX ? null : withPrCard(body, card),
    );
    if (outcome === "missing" || outcome === "skipped") {
      return { result: "ignored", reason: outcome, ticket: key };
    }
    return { result: outcome, ticket: key };
  }

  /** AI-886: the platform PR's newest eval run (`listRecent` is newest first); null if none. */
  private async evalRun(repo: string, number: number): Promise<TaskEvalRun | null> {
    const evals = this.deps.evals;
    if (!evals || repo.toLowerCase() !== evals.repo.toLowerCase()) return null;
    try {
      const recent = await evals.store.listRecent(TASK_EVAL_LIMITS.listed);
      return recent.find((r) => r.pullRequest === number) ?? null;
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "PR card written without its eval row: eval runs not read",
          component: "pr-summary-card",
          repo,
          number,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return null;
    }
  }

  /** The PR's net code lines; null when the file list can't be read, so the card still writes. */
  private async codeLines(repo: string, number: number): Promise<NetCodeLines | null> {
    try {
      return netCodeLines(await this.deps.codeHost.listChangedFiles(repo, number));
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "PR card written without its code row: changed files not read",
          component: "pr-summary-card",
          repo,
          number,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return null;
    }
  }

  /** The ticket's parents, nearest first, at most `MAX_PARENT_HOPS`, stopping at a cycle. */
  private async parents(projectId: string, ticket: Ticket): Promise<Ticket[]> {
    const chain: Ticket[] = [];
    const seen = new Set([ticket.id]);
    let next = ticket.parentId;
    while (next && !seen.has(next) && chain.length < MAX_PARENT_HOPS) {
      seen.add(next);
      const parent = await this.deps.tracker.getTicket(projectId, next);
      if (!parent) break;
      chain.push(parent);
      next = parent.parentId;
    }
    return chain;
  }
}
