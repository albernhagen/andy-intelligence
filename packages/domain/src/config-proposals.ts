import {
  AGENT_CONFIG_ENTITY,
  CONFIG_PROPOSAL_MAX_EXAMPLES,
  CONFIG_PROPOSAL_MAX_PRS,
  ConfigChange,
  configChangeId,
  FindingProposalDiff,
  pullKey,
  type FindingImpact,
  ConfigProposalDiff,
  PLATFORM_FEEDBACK_LIMITS,
  type ConfigChangeScope,
  type ConfigChangeDecision,
  type ConfigChangeStore,
  type ConfigDecisionResult,
  type ConfigProposalSweep,
  type EventActor,
  type ReviewFinding,
  type ReviewFindingSource,
  type Run,
  type RunStore,
  type WatchdogQueue,
  type WorkTracker,
  prOpeningState,
} from "@andy/contracts";
import {
  isAgentTask,
  proposeFromTasks,
  repeatedTaskKinds,
  TASK_PROPOSAL_LIMITS,
  taskProposalKey,
  tasksByKind,
  type TaskProposal,
  type TaskProposalLimits,
  type TaskTicket,
} from "./config-proposals-tasks";
import { EXAMPLES_HEADING } from "./config-proposals-pr";
import { findingImpact, findingRule } from "./config-proposals-impact";
import {
  CATCH_ALL_KIND,
  openRulesPr,
  type RulesCodeHost,
  type RulesPrResult,
} from "./config-proposals-open-pr";
import { claimAccept, finishAccept, type QueuedAcceptOutcome } from "./config-proposals-queued";
import { DomainError } from "./errors";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import { PlatformFeedback, type PlatformFeedbackOptions } from "./platform-feedback-router";

/**
 * Repeated review findings become a pending ConfigChange (ADR-0040 row 5, ADR-0097): a finding
 * kind seen on `minPulls` or more of a project's recent PRs yields one proposal to add a rule to
 * the project's `AGENTS.md`. Nothing here applies a change: Andy accepts or rejects it, and
 * applying an accepted one is M4 config editing. Finding text is untrusted (an agent wrote it after reading PR content): only the
 * kind slug and PR numbers shape the proposal; titles appear as flattened examples.
 *
 * A second source (AI-459): causes repeated on a project's ended agent tasks, in
 * `config-proposals-tasks.ts`. One sweep reads both.
 */

/** Caps and the threshold (ADR-0028; the ticket's assumption: 3 PRs). */
export const CONFIG_PROPOSAL_LIMITS = {
  /** A kind must appear on this many distinct PRs. */
  minPulls: 3,
  /** Only the project's most recently reviewed PRs count. */
  recentPulls: 20,
  /** Findings read per sweep. */
  maxFindings: 500,
  /** New proposals one sweep writes. */
  maxNewPerSweep: 5,
  /** Pending proposals per project; a sweep writes none past it. */
  maxPendingPerProject: 10,
  /** Characters kept of each example title. */
  exampleChars: 120,
  /** A project's sweeps are this far apart at least, per instance (max 2 instances). */
  minSweepIntervalMs: 60_000,
  /**
   * Kinds per sweep whose last decision is looked up (one read each). With more repeated kinds,
   * a stored cursor pages through them by name, so each is looked up within
   * ceil(kinds / this) sweeps; the rest wait, undecided (AI-137).
   */
  maxDecisionLookups: 20,
  /**
   * Automatic sweeps (AI-515), started when a review verdict is recorded or an agent task ends:
   * at most one per project this far apart, per instance (max 2 instances; ADR-0191 cap). Short,
   * so evidence landing just after a sweep is still swept by the next event; reads stay bounded
   * by the per-sweep caps above.
   */
  autoSweepIntervalMs: 10 * 60_000,
  /** An automatic sweep's caller waits this long at most; the sweep then counts as failed. */
  autoSweepTimeoutMs: 5_000,
  /** AI-717: the step after a sweep (Autopilot's pass) is waited on this long at most. */
  afterSweepTimeoutMs: 60_000,
  /** After a failed or timed-out automatic sweep, the next one waits this long at least. */
  autoSweepRetryMs: 60_000,
} as const;

export type ConfigProposalLimits = { [K in keyof typeof CONFIG_PROPOSAL_LIMITS]: number };

/** The file proposals target in the project's repo (v1: always the agent rules). */
export const PROPOSAL_TARGET_FILE = "AGENTS.md";

/** A reject's PR step: none. */
const NO_PR: RulesPrResult = { pullRequest: null, links: new Map() };

// What accepting needs of the code host (AI-540): the App opens the rules PR.
export type { RulesCodeHost } from "./config-proposals-open-pr";

export interface FindingProposal {
  dedupeKey: string;
  diff: FindingProposalDiff;
  reason: string;
}

/** One pending proposal per project, target file and kind. */
export function proposalKey(projectId: string, file: string, kind: string): string {
  return `review-findings:${projectId}:${file}:${kind}`;
}

/** URLs and bare `www.` hosts, removed from untrusted text before anything else. */
const URL_LIKE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/giu;
/** Everything but letters, digits, spaces and plain punctuation: no markup survives. */
const NOT_PLAIN = /[^\p{L}\p{N} .,:;'?%+/-]/gu;

/**
 * Untrusted text as one short plain line: URLs become "link removed"; then every character
 * outside a small allow-list (letters, digits, spaces, `. , : ; ' ? % + / -`) becomes a space,
 * so no Markdown (links, emphasis, headings, code, quotes), HTML, mention or control character
 * reaches proposed text.
 */
export function flattenUntrusted(text: string, max: number): string {
  const flat = text
    .replace(URL_LIKE, " link removed ")
    .replace(NOT_PLAIN, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The pure rule: groups findings by kind over distinct PRs and proposes one change per kind
 * seen on `minPulls`+ PRs, most widespread first, at most `maxNewPerSweep`. `decidedAt` maps a
 * kind to Andy's last decision on its proposal: only findings recorded after it count, so an
 * accepted or rejected kind comes back only when it recurs on `minPulls` new PRs.
 */
export function proposeFromFindings(
  projectId: string,
  findings: readonly ReviewFinding[],
  limits: ConfigProposalLimits = CONFIG_PROPOSAL_LIMITS,
  decidedAt: ReadonlyMap<string, string> = new Map(),
  /** The project's ended agent tasks, for the impact's task numbers (AI-631). */
  runs: readonly Run[] = [],
  /** Kinds not proposed this sweep (decision not looked up, AI-137); still in the denominator. */
  skip: ReadonlySet<string> = new Set(),
): FindingProposal[] {
  const mine = findings.filter((f) => f.projectId === projectId);
  const pullsWithFindings = new Set(mine.map((f) => pullKey(f))).size;
  return [...pullsByKind(projectId, findings, decidedAt).entries()]
    .filter(([kind]) => !skip.has(kind))
    .filter(([, pulls]) => pulls.size >= limits.minPulls)
    .sort(([ka, a], [kb, b]) => b.size - a.size || ka.localeCompare(kb))
    .slice(0, limits.maxNewPerSweep)
    .map(([kind, pulls]) => {
      const counted = countedFindings(mine, kind, decidedAt);
      const impact = findingImpact(kind, counted, pullsWithFindings, runs);
      return proposal(projectId, kind, [...pulls.values()], limits.exampleChars, impact);
    });
}

/** Every finding of `kind` recorded after Andy's last decision on it (all of one PR's too). */
function countedFindings(
  findings: readonly ReviewFinding[],
  kind: string,
  decidedAt: ReadonlyMap<string, string>,
): ReviewFinding[] {
  const decided = decidedAt.get(kind);
  return findings.filter(
    (f) =>
      f.kind === kind && (decided === undefined || Date.parse(f.recordedAt) > Date.parse(decided)),
  );
}

/** Kinds seen on `minPulls`+ distinct PRs, ignoring decisions: the ones whose decisions matter. */
export function repeatedKinds(
  projectId: string,
  findings: readonly ReviewFinding[],
  minPulls: number,
): string[] {
  return [...pullsByKind(projectId, findings, new Map()).entries()]
    .filter(([, pulls]) => pulls.size >= minPulls)
    .map(([kind]) => kind)
    .sort();
}

/**
 * The kinds one sweep looks up (AI-137): up to `max` of the sorted `kinds`, starting after
 * `lastKind` by name and wrapping to the start, so consecutive sweeps cover every kind.
 */
export function lookupPage(
  kinds: readonly string[],
  lastKind: string | null,
  max: number,
): string[] {
  if (kinds.length <= max) return [...kinds];
  const after = lastKind === null ? 0 : kinds.findIndex((k) => k > lastKind);
  const start = after === -1 ? 0 : after;
  return Array.from({ length: max }, (_, i) => kinds[(start + i) % kinds.length]!);
}

function pullsByKind(
  projectId: string,
  findings: readonly ReviewFinding[],
  decidedAt: ReadonlyMap<string, string>,
): Map<string, Map<string, ReviewFinding>> {
  const byKind = new Map<string, Map<string, ReviewFinding>>();
  for (const f of findings) {
    if (f.projectId !== projectId || f.kind === CATCH_ALL_KIND) continue;
    const decided = decidedAt.get(f.kind);
    if (decided !== undefined && Date.parse(f.recordedAt) <= Date.parse(decided)) continue;
    const pulls = byKind.get(f.kind) ?? new Map<string, ReviewFinding>();
    // The first finding seen per PR is its example; callers pass findings newest first.
    if (!pulls.has(pullKey(f))) pulls.set(pullKey(f), f);
    byKind.set(f.kind, pulls);
  }
  return byKind;
}

function proposal(
  projectId: string,
  kind: string,
  perPull: ReviewFinding[],
  exampleChars: number,
  impact: FindingImpact,
): FindingProposal {
  const pulls = perPull
    .slice(0, CONFIG_PROPOSAL_MAX_PRS)
    .map((f) => ({ repo: f.repo, number: f.pullNumber }));
  const examples = perPull
    .map((f) => flattenUntrusted(f.title, exampleChars))
    .filter((t) => t.length > 0)
    .slice(0, CONFIG_PROPOSAL_MAX_EXAMPLES);
  const refs = pulls.map((p) => `${p.repo}#${p.number}`).join(", ");
  const proposedText = [
    `## Review lesson: ${kind}`,
    "",
    `PR reviews flagged \`${kind}\` findings on ${perPull.length} recent PRs (${refs}). ${findingRule(kind)}`,
    ...(examples.length > 0 ? ["", EXAMPLES_HEADING, ...examples.map((e) => `- "${e}"`)] : []),
  ].join("\n");
  return {
    dedupeKey: proposalKey(projectId, PROPOSAL_TARGET_FILE, kind),
    diff: FindingProposalDiff.parse({
      file: PROPOSAL_TARGET_FILE,
      kind,
      proposedText,
      pulls,
      examples,
      impact,
    }),
    reason: impact.problem,
  };
}

function emptySweep(projectId: string): ConfigProposalSweep {
  return {
    projectId,
    throttled: false,
    findingsRead: 0,
    tasksRead: 0,
    created: [],
    alreadyPending: [],
    heldByCap: 0,
    routed: [],
  };
}

/** `value` as JSON with object keys sorted, so equal values compare equal whatever their key order. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/** `a[0], b[0], a[1], b[1], …`, then what is left of the longer one. */
export function interleave<T>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]!);
    if (i < b.length) out.push(b[i]!);
  }
  return out;
}

/** Resolves with `work`, or rejects with "timed out" after `ms`; the timer is always cleared. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function log(message: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({ severity: "INFO", message, component: "config-proposals", ...fields }),
  );
}

/** Sweeps for proposals, lists pending ones, and records Andy's decision. Never applies one. */
export class ConfigProposals {
  private readonly lastSweep = new Map<string, number>();
  private readonly lastAutoSweep = new Map<string, number>();
  /** Projects whose step after the sweep (Autopilot's pass) is running. */
  private readonly passing = new Set<string>();
  /** Projects with an automatic sweep still running (a timed-out one included). */
  private readonly autoSweeping = new Set<string>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "getTicket" | "listProjects">,
    private readonly findings: ReviewFindingSource,
    private readonly changes: ConfigChangeStore,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
    private readonly limits: ConfigProposalLimits = CONFIG_PROPOSAL_LIMITS,
    /** The agent task records (AI-459); null: the sweep reads findings only. */
    private readonly runs: Pick<RunStore, "listEndedBetween"> | null = null,
    private readonly taskLimits: TaskProposalLimits = TASK_PROPOSAL_LIMITS,
    /** AI-540: the App's code host, which opens an accepted proposal's PR; null: accept refused. */
    private readonly codeHost: RulesCodeHost | null = null,
    /** AI-567: platform feedback; null: no scopes, no routing. */
    platform: PlatformFeedbackOptions | null = null,
  ) {
    this.feedback = platform ? new PlatformFeedback(tracker, changes, platform, now) : null;
  }

  private readonly feedback: PlatformFeedback | null;

  /** AI-717 (ADR-0247): run after every sweep, so Autopilot decides what it left pending. */
  private afterSweep: ((projectId: string) => Promise<unknown>) | null = null;

  /** AI-897 (ADR-0300): where Andy's accept queues its PR's opening; null opens it inline. */
  private queue: Pick<WatchdogQueue, "scheduleCheck"> | null = null;

  /** Sets the queue Andy's accepts open their PR from (AI-897). */
  queueAcceptsOn(queue: Pick<WatchdogQueue, "scheduleCheck"> | null): void {
    this.queue = queue;
  }

  /** Sets the step run after every sweep (Autopilot's pass); it must never throw. */
  onSwept(step: (projectId: string) => Promise<unknown>): void {
    this.afterSweep = step;
  }

  /**
   * The automatic sweep (AI-515): new evidence landed for the project (a review verdict was
   * recorded, an agent task ended), so sweep it, at most once per `autoSweepIntervalMs` and for
   * `autoSweepTimeoutMs` at most. Never throws: the caller's own work (the review callback, the
   * run's end) must not fail on it. Evidence landing inside the interval is swept by the next
   * event's sweep (sweeps read stored records); a project that goes quiet has the button.
   */
  async autoSweep(projectId: string): Promise<ConfigProposalSweep | null> {
    const nowMs = this.now().getTime();
    const last = this.lastAutoSweep.get(projectId);
    if (last !== undefined && nowMs - last < this.limits.autoSweepIntervalMs) return null;
    // One at a time per project: a hung sweep (past its timeout) holds the next ones off.
    if (this.autoSweeping.has(projectId)) return null;
    this.lastAutoSweep.set(projectId, nowMs);
    this.autoSweeping.add(projectId);
    const sweeping = this.run(projectId).finally(() => this.autoSweeping.delete(projectId));
    // AI-717: Autopilot's pass runs once the sweep is done, outside the sweep's time box and
    // lock, so a slow pass never fails or holds the sweep, and a sweep that outlasts the time box
    // still gets its pass. A failed sweep has no pass (its failure is logged below).
    const passed = sweeping.then(
      () => this.passAfterSweep(projectId),
      () => undefined,
    );
    let swept: ConfigProposalSweep;
    try {
      swept = await within(sweeping, this.limits.autoSweepTimeoutMs);
    } catch (err) {
      // A failed sweep holds the project for `autoSweepRetryMs` only, not the whole interval.
      this.lastAutoSweep.set(
        projectId,
        nowMs - this.limits.autoSweepIntervalMs + this.limits.autoSweepRetryMs,
      );
      log("automatic config proposal sweep failed", { projectId, error: String(err) });
      return null;
    }
    // The caller waits on the pass for what is left of the time box only; a longer pass keeps going.
    const left = Math.max(0, this.limits.autoSweepTimeoutMs - (this.now().getTime() - nowMs));
    await within(passed, left).catch(() => undefined);
    return swept;
  }

  /** Autopilot's pass (AI-717): one per project, `afterSweepTimeoutMs` at most (its slots are
   * transactional, so a late pass can't double-act); never throws, failures are logged. */
  private async passAfterSweep(projectId: string): Promise<void> {
    const step = this.afterSweep;
    if (!step || this.passing.has(projectId)) return;
    this.passing.add(projectId);
    try {
      await within(step(projectId), this.limits.afterSweepTimeoutMs);
    } catch (err) {
      log("step after the sweep failed", { projectId, error: String(err) });
    } finally {
      this.passing.delete(projectId);
    }
  }

  /**
   * Reads the project's recent findings and ended agent tasks, and writes a pending proposal
   * per repeated finding kind and per repeated task cause (at most `maxNewPerSweep` each). A
   * second sweep of the project within `minSweepIntervalMs` reads nothing (`throttled`).
   */
  async sweep(projectId: string): Promise<ConfigProposalSweep> {
    const nowMs = this.now().getTime();
    const last = this.lastSweep.get(projectId);
    if (last !== undefined && nowMs - last < this.limits.minSweepIntervalMs) {
      return { ...emptySweep(projectId), throttled: true };
    }
    this.lastSweep.set(projectId, nowMs);
    const swept = await this.run(projectId);
    await this.passAfterSweep(projectId);
    return swept;
  }

  /** One sweep, unthrottled: the button's (above) and the automatic one share it. */
  private async run(projectId: string): Promise<ConfigProposalSweep> {
    if (!(await this.tracker.getProject(projectId))) {
      throw new DomainError("invalid_reference", `project ${projectId} not found`);
    }
    const result = emptySweep(projectId);

    const findings = await this.findings.recent(projectId, {
      maxPulls: this.limits.recentPulls,
      maxFindings: this.limits.maxFindings,
    });
    result.findingsRead = findings.length;
    const { decidedAt, deferred } = await this.lastDecisions(projectId, findings);
    // Deferred kinds weren't looked up: they wait for their page rather than risk re-proposing
    // a kind Andy decided (AI-137).
    const runs = await this.endedTasks(projectId);
    // AI-1041: the first `maxNewPerSweep` kinds per source are written; the rest score old ones.
    const max = this.limits.maxNewPerSweep;
    const allTasks = await this.taskProposals(projectId, runs);
    const allFindings = proposeFromFindings(
      projectId,
      findings,
      { ...this.limits, maxNewPerSweep: Number.MAX_SAFE_INTEGER },
      decidedAt,
      runs,
      deferred,
    );
    result.tasksRead = runs.length;
    // Alternated, so neither source takes every slot left under the pending cap.
    const proposals = interleave<FindingProposal | TaskProposal>(
      allFindings.slice(0, max),
      allTasks.slice(0, max),
    );
    const elsewhere =
      this.feedback && proposals.length > 0
        ? await this.feedback.lessonsElsewhere(projectId)
        : null;
    for (const p of proposals) {
      const verdict = elsewhere ? this.feedback?.classify(projectId, p.diff, elsewhere) : null;
      // The store checks duplicates and the pending cap in one transaction.
      const written = await this.changes.createPending(
        ConfigChange.parse({
          id: this.newId(),
          entity: AGENT_CONFIG_ENTITY,
          entityId: p.diff.file,
          diff: p.diff,
          actor: "agent",
          reason: p.reason,
          status: "pending",
          createdAt: this.now().toISOString(),
          appliedAt: null,
          projectId,
          dedupeKey: p.dedupeKey,
          scope: verdict?.scope ?? "project",
          scopeReason: verdict?.reason ?? null,
          scopeLocked: verdict?.locked ?? false,
        }),
        this.limits.maxPendingPerProject,
      );
      if (written.outcome === "created") {
        result.created.push(written.change.id);
        if (
          written.change.scope === "platform" &&
          (await this.feedback?.autoRoute(written.change))
        ) {
          result.routed.push(written.change.id);
        }
      } else if (written.outcome === "duplicate") {
        result.alreadyPending.push(written.change.id);
        await this.refresh(written.change, p.diff);
      } else result.heldByCap += 1;
    }
    // AI-1041: a pending proposal with no impact (pre-AI-631) whose kind has evidence past
    // `maxNewPerSweep` gets it, and so its recommendation; one capped read of the pending ones.
    const rest = new Map(
      [...allFindings.slice(max), ...allTasks.slice(max)].map((p) => [p.dedupeKey, p.diff]),
    );
    for (const change of rest.size > 0 ? await this.changes.listPending(projectId) : []) {
      const diff = rest.get(change.dedupeKey ?? "");
      if (diff && ConfigProposalDiff.safeParse(change.diff).data?.impact === null)
        await this.refresh(change, diff);
    }
    log("config proposal sweep", { ...result });
    return result;
  }

  /**
   * A pending proposal's evidence, refreshed (AI-631): the sweep proposed the same kind again, so
   * its impact numbers, PRs or tasks and examples are brought up to date; its proposed rule text
   * is kept. Unchanged (compared key-order-insensitively, as a store may reorder keys): no write. Decided
   * meanwhile or a store error: logged and skipped; the sweep goes on.
   */
  private async refresh(existing: ConfigChange, fresh: ConfigProposalDiff): Promise<void> {
    const stored = ConfigProposalDiff.safeParse(existing.diff);
    if (!stored.success || stored.data.source !== fresh.source) return;
    // The rule text stays the one Andy may already have read: Accept opens a PR with it.
    const diff = { ...fresh, proposedText: stored.data.proposedText };
    if (canonical(stored.data) === canonical(diff)) return;
    try {
      await this.changes.refreshDiff(existing.id, diff);
    } catch (err) {
      log("config proposal not refreshed", { id: existing.id, error: String(err) });
    }
  }

  /**
   * The project's agent tasks that ended in the last `windowDays` days (AI-459): one capped query
   * of at most `maxTasks`; empty when no task store is wired. Chat turns are left out.
   */
  private async endedTasks(projectId: string): Promise<Run[]> {
    if (!this.runs) return [];
    const to = this.now();
    const from = new Date(to.getTime() - this.taskLimits.windowDays * 86_400_000);
    const read = await this.runs.listEndedBetween(
      projectId,
      from.toISOString(),
      to.toISOString(),
      this.taskLimits.maxTasks,
    );
    return read.runs.filter((r) => r.projectId === projectId && isAgentTask(r));
  }

  /**
   * Proposals from the project's ended agent tasks (AI-459). Reads are capped: `maxTicketReads`
   * tickets (key and size), and one decision per repeated kind (`taskLimits.maxDecisionLookups`
   * covers every possible kind, so none is left out). No model call.
   */
  private async taskProposals(projectId: string, runs: readonly Run[]): Promise<TaskProposal[]> {
    if (runs.length === 0) return [];
    const ticketIds = [...new Set(runs.flatMap((r) => (r.ticketId ? [r.ticketId] : [])))].slice(
      0,
      this.taskLimits.maxTicketReads,
    );
    const tickets = new Map<string, TaskTicket>();
    for (const id of ticketIds) {
      const ticket = await this.tracker.getTicket(projectId, id);
      if (ticket) tickets.set(id, { key: ticket.key, size: ticket.size });
    }
    const kinds = repeatedTaskKinds(
      tasksByKind(projectId, runs, tickets, this.taskLimits),
      this.taskLimits.minTasks,
    ).slice(0, this.taskLimits.maxDecisionLookups);
    const decidedAt = new Map<string, string>();
    for (const kind of kinds) {
      const last = await this.changes.latestDecision(
        taskProposalKey(projectId, PROPOSAL_TARGET_FILE, kind),
      );
      if (last?.decidedAt) decidedAt.set(kind, last.decidedAt);
    }
    return proposeFromTasks(
      projectId,
      PROPOSAL_TARGET_FILE,
      runs,
      tickets,
      Number.MAX_SAFE_INTEGER, // AI-1041: every kind; `run` slices
      this.taskLimits,
      decidedAt,
      new Set(kinds),
    );
  }

  /**
   * When Andy last decided each repeated kind, at most `maxDecisionLookups` reads. With more
   * kinds than that, the stored cursor picks this sweep's page and advances past it; the kinds
   * left out are `deferred`: undecided, and not proposed this sweep (AI-137).
   */
  private async lastDecisions(
    projectId: string,
    findings: readonly ReviewFinding[],
  ): Promise<{ decidedAt: Map<string, string>; deferred: Set<string> }> {
    const decidedAt = new Map<string, string>();
    const kinds = repeatedKinds(projectId, findings, this.limits.minPulls);
    let page = kinds;
    if (kinds.length > this.limits.maxDecisionLookups) {
      const cursor = await this.changes.getLookupCursor(projectId);
      page = lookupPage(kinds, cursor?.lastKind ?? null, this.limits.maxDecisionLookups);
      await this.changes.setLookupCursor({
        projectId,
        lastKind: page.at(-1)!,
        updatedAt: this.now().toISOString(),
      });
      log("config proposal lookups paged", {
        projectId,
        kinds: kinds.length,
        from: page[0],
        to: page.at(-1),
      });
    }
    for (const kind of page) {
      const last = await this.changes.latestDecision(
        proposalKey(projectId, PROPOSAL_TARGET_FILE, kind),
      );
      if (last?.decidedAt) decidedAt.set(kind, last.decidedAt);
    }
    const inPage = new Set(page);
    return { decidedAt, deferred: new Set(kinds.filter((k) => !inPage.has(k))) };
  }

  /** Every pending change (of one project when given), newest first. */
  async listPending(projectId?: string): Promise<ConfigChange[]> {
    if (projectId !== undefined && !(await this.tracker.getProject(projectId))) {
      throw new DomainError("invalid_reference", `project ${projectId} not found`);
    }
    return this.changes.listPending(projectId);
  }

  /**
   * Andy's accept or reject of one change (owner only, under the project-settings rule: a config
   * change is a project setting). Accepting opens the PR that adds its text (AI-540); see
   * `decideMany`. `invalid_reference` when unknown; a decided change: conflict.
   */
  async decide(
    id: string,
    decision: ConfigChangeDecision,
    actor: EventActor,
  ): Promise<ConfigChange> {
    const result = await this.decideMany([id], decision, actor);
    const [change] = result.changes;
    if (!change) {
      // Only after a PR opened: the mark failed, so say so with the PR rather than "not found".
      const pr = result.pullRequest;
      throw new DomainError(
        "not_acceptable",
        `config change ${id} stays pending: PR #${pr?.number ?? "?"} (${pr?.url ?? "unknown"}) opened with its rule, but marking it accepted failed; reject it once that PR is merged or closed`,
      );
    }
    return change;
  }

  /**
   * Andy's decision on pending changes of one project and one file (AI-540: Accept all, Reject
   * all). Accept: the App appends each change's rule to the file on a new `agent-rules/` branch
   * (named from the batch's ids) and opens one PR (a kept path: Andy merges it), then marks each accepted with the PR. The PR
   * opens first, so a failure leaves every change pending. Rules already in the file, or added by
   * an open `agent-rules/` PR (AI-1043: that PR is linked instead), are not added twice; when all
   * are, no PR opens. Nothing is applied here (`appliedAt` stays null).
   */
  async decideMany(
    ids: readonly string[],
    decision: ConfigChangeDecision,
    actor: EventActor,
  ): Promise<ConfigDecisionResult> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) throw new DomainError("invalid_field", "no config change named");
    const found = await Promise.all(unique.map((id) => this.changes.get(id)));
    const changes: ConfigChange[] = [];
    for (const [i, change] of found.entries()) {
      if (!change)
        throw new DomainError("invalid_reference", `config change ${unique[i]} not found`);
      changes.push(change);
    }
    const projectId = changes[0]?.projectId ?? null;
    if (changes.some((c) => c.projectId !== projectId)) {
      throw new DomainError("invalid_field", "one decision covers one project's changes");
    }
    requireCan(actor, "decide_config_change", projectId);
    const notPending = changes.find((c) => c.status !== "pending");
    if (notPending) {
      throw new DomainError(
        "not_acceptable",
        `config change ${notPending.id} is ${notPending.status}`,
      );
    }
    const opening = changes.find((c) => prOpeningState(c, this.now()) === "opening");
    if (opening) {
      throw new DomainError("not_acceptable", `config change ${opening.id}'s PR is being opened`);
    }

    if (decision === "accepted" && changes.some((c) => c.scope === "platform")) {
      if (changes.some((c) => c.scope !== "platform")) {
        throw new DomainError(
          "invalid_field",
          "one accept covers project rules or platform feedback, not both",
        );
      }
      if (!this.feedback) throw new DomainError("not_acceptable", "platform feedback isn't set up");
      return this.feedback.routeMany(changes, actor);
    }
    // AI-897 (ADR-0300): Andy's accept opens its PR in the background; Autopilot's runs inline.
    // No GitHub connection: inline, which refuses it at once.
    if (decision === "accepted" && this.queue && this.codeHost && actor !== AUTOPILOT_ACTOR) {
      const at = this.now().toISOString();
      const queued = await claimAccept(this.changes, this.queue, changes, actor, at);
      if (queued) return queued;
    }
    const opened =
      decision === "accepted"
        ? await openRulesPr(
            this.tracker,
            this.codeHost,
            changes,
            actor === AUTOPILOT_ACTOR ? "Autopilot" : "Andy",
          )
        : NO_PR;
    return this.mark(changes, decision, actor, opened);
  }

  /**
   * Marks each change decided, with the PR an accept opened, or the open PR that already adds its
   * rule (AI-1043).
   */
  private async mark(
    changes: readonly ConfigChange[],
    decision: ConfigChangeDecision,
    actor: EventActor,
    { pullRequest, links }: RulesPrResult,
  ): Promise<ConfigDecisionResult> {
    const at = this.now().toISOString();
    // Each change on its own: once the PR is open, one failed mark (decided meanwhile, a store
    // error) must not hide the PR or leave the rest unmarked. Failures are logged and left out.
    const decided: ConfigChange[] = [];
    const failed: string[] = [];
    for (const change of changes) {
      try {
        const link = links.get(change.id) ?? pullRequest;
        decided.push(await this.changes.decide(change.id, decision, actor, at, link));
      } catch (err) {
        // Only once a PR is open: before that (a reject, or nothing new) a failure fails the call.
        if (pullRequest === null) throw err;
        failed.push(change.id);
        log("config change not marked", { id: change.id, error: String(err) });
      }
    }
    log("config change decided", {
      ids: changes.map((c) => c.id),
      projectId: changes[0]?.projectId ?? null,
      decision,
      actor,
      failed,
      pullRequest: pullRequest?.number ?? null,
    });
    return { changes: decided, pullRequest, failed };
  }

  /** AI-897: the queued accept's callback (`config-proposals-queued.ts`). */
  async finishAccept(projectId: string, changeId: string): Promise<QueuedAcceptOutcome> {
    return finishAccept(this.changes, projectId, changeId, async (changes, by) =>
      this.mark(
        changes,
        "accepted",
        by,
        await openRulesPr(this.tracker, this.codeHost, changes, "Andy"),
      ),
    );
  }

  /** One change (AI-897: the card's PR link once its background accept finished). */
  async get(id: string): Promise<ConfigChange> {
    const change = await this.changes.get(id);
    if (!change) throw new DomainError("invalid_reference", `config change ${id} not found`);
    return change;
  }

  /** Recently routed changes (of one project when given), newest first (AI-567). */
  async listRouted(projectId?: string): Promise<ConfigChange[]> {
    if (projectId !== undefined && !(await this.tracker.getProject(projectId))) {
      throw new DomainError("invalid_reference", `project ${projectId} not found`);
    }
    return this.changes.listRouted(projectId, PLATFORM_FEEDBACK_LIMITS.listRouted);
  }

  /** Andy's switch of a change's scope from its Inbox card (AI-567): `PlatformFeedback`. */
  async setScope(id: string, scope: ConfigChangeScope, actor: EventActor): Promise<ConfigChange> {
    if (!this.feedback) throw new DomainError("not_acceptable", "platform feedback isn't set up");
    return this.feedback.setScope(id, scope, actor);
  }
}
