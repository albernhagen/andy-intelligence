import { ConfigChange } from "../entities";
import {
  PLATFORM_FEEDBACK_LIMITS,
  PlatformFeedbackDay,
  ProposalLookupCursor,
  ReviewFinding,
  ReviewVerdict,
  type ConfigChangeScope,
} from "../entities/config-proposals";
import { WorkTrackerError } from "../ports";
import { CONFIG_CHANGE_LIST_MAX, GLOBAL_ENTITY_ID } from "../ports/config-changes";
import {
  CONFIG_CHANGE_DECISION_READ_MAX,
  appendedReason,
  rerecorded,
  reopened,
} from "../ports/config-proposals";
import type {
  ConfigChangeDecision,
  ConfigChangeStore,
  CreatePendingOutcome,
  RecentFindingsQuery,
  ReviewFindingLog,
} from "../ports/config-proposals";

const newestFirst = (a: ConfigChange, b: ConfigChange) =>
  b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

/**
 * In-memory ConfigChangeStore. Every method reads and writes without an await in between, so
 * concurrent calls are atomic in one process, like the real store's transactions.
 */
/**
 * What a project's change log lists: its settings and routing changes (AI-239), keyed by
 * `entityId`, and its milestone changes (AI-304), keyed by `projectId` (their `entityId` is the
 * milestone or the epic).
 */
const LOGGED_ENTITIES = ["project", "routing", "baseline"];
const inProjectLog = (c: ConfigChange, projectId: string) =>
  (LOGGED_ENTITIES.includes(c.entity) && c.entityId === projectId) ||
  (c.entity === "milestone" && c.projectId === projectId);

/** The project's problems waiting for Improve (AI-1118). */
const waitingIn = (changes: Map<string, ConfigChange>, projectId: string | null) =>
  [...changes.values()].filter((c) => c.status === "for_improve" && c.projectId === projectId);

/** @public Used by @andy/api, @andy/domain, @andy/web through `exports.gen.ts`, which knip doesn't follow. */
export class InMemoryConfigChangeStore implements ConfigChangeStore {
  private readonly changes = new Map<string, ConfigChange>();
  private readonly cursors = new Map<string, ProposalLookupCursor>();
  private readonly feedbackDays = new Map<string, PlatformFeedbackDay>();

  async createPending(change: ConfigChange, maxPending: number): Promise<CreatePendingOutcome> {
    const parsed = ConfigChange.parse(change);
    if (parsed.status !== "pending") {
      throw new WorkTrackerError("conflict", "only a pending change can be created here");
    }
    const pending = [...this.changes.values()].filter(
      (c) => c.status === "pending" && c.projectId === parsed.projectId,
    );
    const same =
      parsed.dedupeKey === null ? undefined : pending.find((c) => c.dedupeKey === parsed.dedupeKey);
    if (same) return { outcome: "duplicate", change: structuredClone(same) };
    if (pending.length >= maxPending) return { outcome: "capped", change: null };
    if (this.changes.has(parsed.id)) {
      throw new WorkTrackerError("conflict", `config change ${parsed.id} exists`);
    }
    this.changes.set(parsed.id, parsed);
    return { outcome: "created", change: structuredClone(parsed) };
  }

  async get(id: string): Promise<ConfigChange | null> {
    const found = this.changes.get(id);
    return found ? structuredClone(found) : null;
  }

  async append(change: ConfigChange): Promise<ConfigChange> {
    const parsed = ConfigChange.parse(change);
    if (this.changes.has(parsed.id)) {
      throw new WorkTrackerError("conflict", `config change ${parsed.id} exists`);
    }
    this.changes.set(parsed.id, parsed);
    return structuredClone(parsed);
  }

  async listForProject(projectId: string, limit = CONFIG_CHANGE_LIST_MAX): Promise<ConfigChange[]> {
    return [...this.changes.values()]
      .filter((c) => inProjectLog(c, projectId))
      .sort(newestFirst)
      .slice(0, Math.min(limit, CONFIG_CHANGE_LIST_MAX))
      .map((c) => structuredClone(c));
  }

  async listGlobal(entity: string, limit = CONFIG_CHANGE_LIST_MAX): Promise<ConfigChange[]> {
    return [...this.changes.values()]
      .filter((c) => c.entity === entity && c.entityId === GLOBAL_ENTITY_ID)
      .sort(newestFirst)
      .slice(0, Math.min(limit, CONFIG_CHANGE_LIST_MAX))
      .map((c) => structuredClone(c));
  }

  async markReverted(id: string, by: string, at: string): Promise<ConfigChange> {
    const found = this.changes.get(id);
    if (!found) throw new WorkTrackerError("not_found", `config change ${id} not found`);
    if (found.status !== "applied") {
      throw new WorkTrackerError("conflict", `config change ${id} is ${found.status}`);
    }
    const reverted = ConfigChange.parse({
      ...found,
      status: "reverted",
      decidedBy: by,
      decidedAt: at,
    });
    this.changes.set(id, reverted);
    return structuredClone(reverted);
  }

  async listPending(projectId?: string): Promise<ConfigChange[]> {
    return [...this.changes.values()]
      .filter((c) => c.status === "pending")
      .filter((c) => projectId === undefined || c.projectId === projectId)
      .sort(newestFirst)
      .map((c) => structuredClone(c));
  }

  async latestDecision(dedupeKey: string): Promise<ConfigChange | null> {
    // The adapter's cap, taken before the decided filter, as its query reads them.
    const decided = [...this.changes.values()]
      .filter((c) => c.dedupeKey === dedupeKey)
      .slice(0, CONFIG_CHANGE_DECISION_READ_MAX)
      .filter((c) => c.decidedAt !== null);
    const latest = decided.sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""))[0];
    return latest ? structuredClone(latest) : null;
  }

  async listAcceptedForPullRequest(url: string, limit: number): Promise<ConfigChange[]> {
    return [...this.changes.values()]
      .filter((c) => c.status === "accepted" && c.pullRequest?.url === url)
      .sort(newestFirst)
      .slice(0, Math.max(0, limit))
      .map((c) => structuredClone(c));
  }

  async getLookupCursor(projectId: string): Promise<ProposalLookupCursor | null> {
    const cursor = this.cursors.get(projectId);
    return cursor ? structuredClone(cursor) : null;
  }

  async setLookupCursor(cursor: ProposalLookupCursor): Promise<void> {
    const parsed = ProposalLookupCursor.parse(cursor);
    this.cursors.set(parsed.projectId, parsed);
  }

  async decide(
    id: string,
    decision: ConfigChangeDecision,
    by: string,
    at: string,
    pullRequest: ConfigChange["pullRequest"] = null,
  ): Promise<ConfigChange> {
    const found = this.changes.get(id);
    if (!found) throw new WorkTrackerError("not_found", `config change ${id} not found`);
    if (found.status !== "pending") {
      throw new WorkTrackerError("conflict", `config change ${id} is ${found.status}`);
    }
    const decided = ConfigChange.parse({
      ...found,
      status: decision,
      decidedBy: by,
      decidedAt: at,
      pullRequest,
    });
    this.changes.set(id, decided);
    return structuredClone(decided);
  }

  async reopen(id: string, decidedBy: string): Promise<ConfigChange> {
    const found = this.changes.get(id);
    if (!found) throw new WorkTrackerError("not_found", `config change ${id} not found`);
    if (
      (found.status !== "accepted" && found.status !== "rejected") ||
      found.decidedBy !== decidedBy
    ) {
      throw new WorkTrackerError("conflict", `config change ${id} is ${found.status}`);
    }
    const next = ConfigChange.parse(reopened(found));
    this.changes.set(id, next);
    return structuredClone(next);
  }

  async appendReason(id: string, text: string): Promise<ConfigChange> {
    const found = this.changes.get(id);
    if (!found) throw new WorkTrackerError("not_found", `config change ${id} not found`);
    if (found.status !== "pending") {
      throw new WorkTrackerError("conflict", `config change ${id} is ${found.status}`);
    }
    const next = ConfigChange.parse({ ...found, reason: appendedReason(found.reason, text) });
    this.changes.set(id, next);
    return structuredClone(next);
  }

  async setPrOpening(
    id: string,
    prOpening: ConfigChange["prOpening"],
    expectedAt: string | null,
  ): Promise<ConfigChange> {
    return this.transition(
      id,
      "pending",
      (c) => ({ ...c, prOpening }),
      (c) => (c.prOpening?.at ?? null) === expectedAt,
    );
  }

  async setScope(
    id: string,
    scope: ConfigChangeScope,
    reason: string | null,
  ): Promise<ConfigChange> {
    return this.transition(id, "pending", (c) => ({ ...c, scope, scopeReason: reason }));
  }

  async route(id: string, by: string, at: string): Promise<ConfigChange> {
    return this.transition(id, "pending", (c) => ({
      ...c,
      status: "routed",
      scope: "platform",
      decidedBy: by,
      decidedAt: at,
      platformTicket: null,
    }));
  }

  async attachTicket(
    id: string,
    ticket: NonNullable<ConfigChange["platformTicket"]>,
  ): Promise<ConfigChange> {
    return this.transition(
      id,
      "routed",
      (c) => ({ ...c, platformTicket: ticket }),
      (c) => c.platformTicket === null,
    );
  }

  async unroute(
    id: string,
    reason: string,
    scope: ConfigChangeScope = "project",
  ): Promise<ConfigChange> {
    return this.transition(id, "routed", (c) => ({
      ...c,
      status: "pending",
      scope,
      scopeReason: reason,
      decidedBy: null,
      decidedAt: null,
    }));
  }

  async listRouted(projectId: string | undefined, limit: number): Promise<ConfigChange[]> {
    return [...this.changes.values()]
      .filter((c) => c.status === "routed")
      .filter((c) => projectId === undefined || c.projectId === projectId)
      .sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""))
      .slice(0, Math.min(limit, PLATFORM_FEEDBACK_LIMITS.listRouted))
      .map((c) => structuredClone(c));
  }

  async takePlatformFeedbackSlot(projectId: string, day: string, max: number): Promise<boolean> {
    const stored = this.feedbackDays.get(projectId);
    const count = stored?.day === day ? stored.count : 0;
    if (count >= max) return false;
    this.feedbackDays.set(
      projectId,
      PlatformFeedbackDay.parse({ projectId, day, count: count + 1 }),
    );
    return true;
  }

  async releasePlatformFeedbackSlot(projectId: string, day: string): Promise<void> {
    const stored = this.feedbackDays.get(projectId);
    if (stored?.day !== day || stored.count === 0) return;
    this.feedbackDays.set(projectId, { ...stored, count: stored.count - 1 });
  }

  /**
   * Test seam (AI-1118): with `pendingInsteadOfImprove`, `recordForImprove` stores a pending
   * proposal as the sweep did before, so tests of deciding Inbox proposals (pending ones from
   * before AI-1118) can still make them with a sweep. The contract suite runs without it.
   */
  constructor(private readonly options: { pendingInsteadOfImprove?: boolean } = {}) {}

  async recordForImprove(change: ConfigChange, maxWaiting: number): Promise<CreatePendingOutcome> {
    const parsed = ConfigChange.parse(change);
    if (parsed.status !== "for_improve") {
      throw new WorkTrackerError("conflict", "only a for_improve change can be recorded here");
    }
    if (this.options.pendingInsteadOfImprove) {
      const pending = { ...parsed, status: "pending" as const, decidedBy: null, decidedAt: null };
      return this.createPending(pending, maxWaiting);
    }
    // A pending proposal from before AI-1118 already covers the problem: Andy decides that one.
    const pending =
      parsed.dedupeKey === null
        ? undefined
        : [...this.changes.values()].find(
            (c) =>
              c.status === "pending" &&
              c.projectId === parsed.projectId &&
              c.dedupeKey === parsed.dedupeKey,
          );
    if (pending) return { outcome: "duplicate", change: structuredClone(pending) };
    const waiting = waitingIn(this.changes, parsed.projectId);
    const same =
      parsed.dedupeKey === null ? undefined : waiting.find((c) => c.dedupeKey === parsed.dedupeKey);
    if (same) {
      const updated = ConfigChange.parse(rerecorded(same, parsed));
      this.changes.set(same.id, updated);
      return { outcome: "duplicate", change: structuredClone(updated) };
    }
    if (waiting.length >= maxWaiting) return { outcome: "capped", change: null };
    if (this.changes.has(parsed.id)) {
      throw new WorkTrackerError("conflict", `config change ${parsed.id} exists`);
    }
    this.changes.set(parsed.id, parsed);
    return { outcome: "created", change: structuredClone(parsed) };
  }

  async listForImprove(projectId: string): Promise<ConfigChange[]> {
    return waitingIn(this.changes, projectId)
      .sort(newestFirst)
      .map((c) => structuredClone(c));
  }

  async takeForImprove(projectId: string, by: string, at: string): Promise<ConfigChange[]> {
    const taken = waitingIn(this.changes, projectId)
      .sort(newestFirst)
      .map((c) =>
        ConfigChange.parse({ ...c, status: "given_to_improve", decidedBy: by, decidedAt: at }),
      );
    for (const c of taken) this.changes.set(c.id, c);
    return taken.map((c) => structuredClone(c));
  }

  async listAgentFileNotes(projectId: string): Promise<ConfigChange[]> {
    return [...this.changes.values()]
      .filter((c) => c.status === "agent_file_note" && c.projectId === projectId)
      .sort((a, b) => newestFirst(b, a))
      .map((c) => structuredClone(c));
  }

  async settleAgentFileNotes(
    projectId: string,
    ids: readonly string[],
    by: string,
    at: string,
  ): Promise<ConfigChange[]> {
    const settled = (await this.listAgentFileNotes(projectId))
      .filter((c) => ids.includes(c.id))
      .map((c) =>
        ConfigChange.parse({ ...c, status: "given_to_improve", decidedBy: by, decidedAt: at }),
      );
    for (const c of settled) this.changes.set(c.id, c);
    return settled.map((c) => structuredClone(c));
  }

  private transition(
    id: string,
    from: ConfigChange["status"],
    next: (c: ConfigChange) => ConfigChange,
    allowed: (c: ConfigChange) => boolean = () => true,
  ): ConfigChange {
    const found = this.changes.get(id);
    if (!found) throw new WorkTrackerError("not_found", `config change ${id} not found`);
    if (found.status !== from || !allowed(found)) {
      throw new WorkTrackerError("conflict", `config change ${id} is ${found.status}`);
    }
    const changed = ConfigChange.parse(next(found));
    this.changes.set(id, changed);
    return structuredClone(changed);
  }
}

/**
 * In-memory ReviewFindingLog; tests `add` loose findings or record verdicts.
 * @public Used by @andy/api, @andy/domain, @andy/web through `exports.gen.ts`, which knip doesn't follow.
 */
export class InMemoryReviewFindingSource implements ReviewFindingLog {
  private readonly findings: ReviewFinding[] = [];
  private readonly verdicts = new Map<string, ReviewVerdict>();

  add(...findings: ReviewFinding[]): void {
    this.findings.push(...findings.map((f) => ReviewFinding.parse(f)));
  }

  async recordVerdict(verdict: ReviewVerdict, maxPerProject: number): Promise<void> {
    const parsed = ReviewVerdict.parse(verdict);
    this.verdicts.set(verdictKey(parsed), parsed);
    const ofProject = [...this.verdicts.entries()]
      .filter(([, v]) => v.projectId === parsed.projectId)
      .sort(([, a], [, b]) => b.recordedAt.localeCompare(a.recordedAt));
    if (ofProject.length <= maxPerProject) return;
    const keep = maxPerProject - verdictPruneRoom(maxPerProject);
    for (const [key] of ofProject.slice(keep)) this.verdicts.delete(key);
  }

  async forPull(projectId: string, repo: string, pullNumber: number): Promise<ReviewFinding[]> {
    const pull = pullKey({ repo, pullNumber });
    const recorded = [...this.verdicts.values()]
      .filter((v) => v.projectId === projectId && pullKey(v) === pull)
      .flatMap((v) => v.findings);
    return [...this.findings.filter((f) => f.projectId === projectId), ...recorded]
      .filter((f) => pullKey(f) === pull)
      .map((f) => structuredClone(f));
  }

  async recent(projectId: string, query: RecentFindingsQuery): Promise<ReviewFinding[]> {
    const recorded = [...this.verdicts.values()]
      .filter((v) => v.projectId === projectId)
      .flatMap((v) => v.findings);
    return recentFindings(
      [...this.findings.filter((f) => f.projectId === projectId), ...recorded],
      query,
    );
  }
}

/**
 * How far below the cap a full log is pruned (AI-957): a fifth of it, so recording reads the
 * whole project once per that many verdicts. 0 for caps under 5 (each write then prunes).
 */
export const verdictPruneRoom = (maxPerProject: number) => Math.floor(maxPerProject / 5);

/** One stored verdict per project, PR and reviewer; repo names compare case-insensitively. */
export const verdictKey = (
  v: Pick<ReviewVerdict, "projectId" | "repo" | "pullNumber" | "reviewer">,
) => `${v.projectId}~${v.repo.toLowerCase().replace("/", "~")}~${v.pullNumber}~${v.reviewer}`;

/**
 * The `recent` rule shared by the fake and adapters: PRs ordered by their latest finding,
 * the newest `maxPulls` kept, then their findings newest first, capped at `maxFindings`.
 */
export function recentFindings(
  findings: readonly ReviewFinding[],
  query: RecentFindingsQuery,
): ReviewFinding[] {
  const sorted = [...findings].sort(
    (a, b) =>
      b.recordedAt.localeCompare(a.recordedAt) ||
      a.repo.localeCompare(b.repo) ||
      a.pullNumber - b.pullNumber,
  );
  const pulls = new Set<string>();
  for (const f of sorted) {
    if (pulls.size >= query.maxPulls) break;
    pulls.add(pullKey(f));
  }
  return sorted
    .filter((f) => pulls.has(pullKey(f)))
    .slice(0, query.maxFindings)
    .map((f) => structuredClone(f));
}

/** One PR across repos: repo names compare case-insensitively. */
export const pullKey = (f: { repo: string; pullNumber: number }) =>
  `${f.repo.toLowerCase()}#${f.pullNumber}`;
