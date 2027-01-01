import type { Firestore } from "@google-cloud/firestore";
import {
  CONFIG_CHANGE_DECISION_READ_MAX,
  CONFIG_CHANGE_LIST_MAX,
  GLOBAL_ENTITY_ID,
  PLATFORM_FEEDBACK_LIMITS,
  appendedReason,
  reopened,
  rerecorded,
  ConfigChange,
  PlatformFeedbackDay,
  ProposalLookupCursor,
  WorkTrackerError,
  type ConfigChangeDecision,
  type ConfigChangeScope,
  type ConfigChangeStore,
  type CreatePendingOutcome,
} from "@andy/contracts";
import { collections, typedCollection } from "./firestore";
import { warnIfCapped } from "./read-cap";

/**
 * A guard on one pending read (ADR-0028). Pending changes are capped per project on write, so
 * this is never reached in practice; if it is, the read logs an error rather than hiding it.
 */
export const CONFIG_CHANGE_PENDING_READ_MAX = 1_000;

/** A guard on one project's log read (ADR-0028, M4.11). */
export const CONFIG_CHANGE_LOG_READ_MAX = 1_000;

const newestFirst = (a: ConfigChange, b: ConfigChange) =>
  b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

/**
 * ConfigChangeStore on Firestore (ADR-0097): `configChanges/{id}`. The duplicate check, the
 * pending cap and decisions run inside transactions (serializable, queries included), so
 * concurrent proposals can't both pass. Queries use equality filters only: no composite index.
 * Each project's lookup cursor (AI-137) is one document in `proposalLookupCursors/{projectId}`,
 * and its automatic platform-feedback count for the day (AI-1213) one in `config`.
 */
export class FirestoreConfigChangeStore implements ConfigChangeStore {
  constructor(private readonly db: Firestore) {}

  private changes() {
    return typedCollection(this.db, collections.configChanges.path(), ConfigChange);
  }

  async createPending(change: ConfigChange, maxPending: number): Promise<CreatePendingOutcome> {
    const parsed = ConfigChange.parse(change);
    if (parsed.status !== "pending") {
      throw new WorkTrackerError("conflict", "only a pending change can be created here");
    }
    return this.db.runTransaction(async (tx): Promise<CreatePendingOutcome> => {
      const pending = (
        await tx.get(
          this.changes()
            .where("projectId", "==", parsed.projectId)
            .where("status", "==", "pending")
            .limit(CONFIG_CHANGE_PENDING_READ_MAX),
        )
      ).docs.map((d) => d.data());
      const same =
        parsed.dedupeKey === null
          ? undefined
          : pending.find((c) => c.dedupeKey === parsed.dedupeKey);
      if (same) return { outcome: "duplicate", change: same };
      if (pending.length >= maxPending) return { outcome: "capped", change: null };
      // `create` fails if the id exists, so a reused id can't overwrite a decided change.
      tx.create(this.changes().doc(parsed.id), parsed);
      return { outcome: "created", change: parsed };
    });
  }

  /** M4.11: `create` refuses an existing id, so an append never overwrites a change. */
  async append(change: ConfigChange): Promise<ConfigChange> {
    const parsed = ConfigChange.parse(change);
    try {
      await this.changes().doc(parsed.id).create(parsed);
    } catch (err) {
      // gRPC ALREADY_EXISTS (6): the id is taken.
      if ((err as { code?: number }).code === 6) {
        throw new WorkTrackerError("conflict", `config change ${parsed.id} exists`);
      }
      throw err;
    }
    return parsed;
  }

  /**
   * Equality filters only, sorted in memory (no composite index). Settings changes are rare, so
   * the read guard is far off; reaching it logs an error, as the newest may be missed.
   */
  async listForProject(projectId: string, limit = CONFIG_CHANGE_LIST_MAX): Promise<ConfigChange[]> {
    // Settings, routing (AI-239) and platform files configuration (AI-586) changes by `entityId`, milestone changes (AI-304) by
    // `projectId` (their `entityId` is the milestone or epic): one equality query each, merged.
    const snaps = await Promise.all([
      ...["project", "routing", "baseline"].map((entity) =>
        this.changes()
          .where("entity", "==", entity)
          .where("entityId", "==", projectId)
          .limit(CONFIG_CHANGE_LOG_READ_MAX)
          .get(),
      ),
      this.changes()
        .where("entity", "==", "milestone")
        .where("projectId", "==", projectId)
        .limit(CONFIG_CHANGE_LOG_READ_MAX)
        .get(),
    ]);
    const read = snaps.reduce((n, s) => n + s.size, 0);
    if (snaps.some((s) => s.size >= CONFIG_CHANGE_LOG_READ_MAX)) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "config changes reached the read guard; the newest may be missing",
          component: "config-change-store",
          projectId,
          read,
        }),
      );
    }
    return snaps
      .flatMap((s) => s.docs.map((d) => d.data()))
      .sort(newestFirst)
      .slice(0, Math.min(limit, CONFIG_CHANGE_LIST_MAX));
  }

  /**
   * AI-275: one entity's global changes. Equality filters only, sorted in memory (no composite
   * index); the same read guard as `listForProject` (ADR-0126: bounded reads).
   */
  async listGlobal(entity: string, limit = CONFIG_CHANGE_LIST_MAX): Promise<ConfigChange[]> {
    const snap = await this.changes()
      .where("entity", "==", entity)
      .where("entityId", "==", GLOBAL_ENTITY_ID)
      .limit(CONFIG_CHANGE_LOG_READ_MAX)
      .get();
    if (snap.size >= CONFIG_CHANGE_LOG_READ_MAX) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "config changes reached the read guard; the newest may be missing",
          component: "config-change-store",
          entity,
          read: snap.size,
        }),
      );
    }
    return snap.docs
      .map((d) => d.data())
      .sort(newestFirst)
      .slice(0, Math.min(limit, CONFIG_CHANGE_LIST_MAX));
  }

  /** M4.12: in a transaction, so two reverts can't both mark it. */
  async markReverted(id: string, by: string, at: string): Promise<ConfigChange> {
    const ref = this.changes().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.data() : undefined;
      if (!current) throw new WorkTrackerError("not_found", `config change ${id} not found`);
      if (current.status !== "applied") {
        throw new WorkTrackerError("conflict", `config change ${id} is ${current.status}`);
      }
      const reverted = ConfigChange.parse({
        ...current,
        status: "reverted",
        decidedBy: by,
        decidedAt: at,
      });
      tx.set(ref, reverted);
      return reverted;
    });
  }

  async get(id: string): Promise<ConfigChange | null> {
    const snap = await this.changes().doc(id).get();
    return snap.exists ? (snap.data() ?? null) : null;
  }

  async listPending(projectId?: string): Promise<ConfigChange[]> {
    let query = this.changes().where("status", "==", "pending");
    if (projectId !== undefined) query = query.where("projectId", "==", projectId);
    const snap = await query.limit(CONFIG_CHANGE_PENDING_READ_MAX).get();
    if (snap.size >= CONFIG_CHANGE_PENDING_READ_MAX) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "pending config changes reached the read guard; the list may be incomplete",
          component: "config-change-store",
          projectId: projectId ?? null,
          read: snap.size,
        }),
      );
    }
    return snap.docs.map((d) => d.data()).sort(newestFirst);
  }

  async latestDecision(dedupeKey: string): Promise<ConfigChange | null> {
    // One key's history: a change per proposal, each decided once, so small; sorted in memory.
    const snap = await this.changes()
      .where("dedupeKey", "==", dedupeKey)
      .limit(CONFIG_CHANGE_DECISION_READ_MAX)
      .get();
    warnIfCapped(
      "config-change-store",
      "latestDecision",
      snap.size,
      CONFIG_CHANGE_DECISION_READ_MAX,
      {
        dedupeKey,
      },
    );
    const decided = snap.docs.map((d) => d.data()).filter((c) => c.decidedAt !== null);
    decided.sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""));
    return decided[0] ?? null;
  }

  async listAcceptedForPullRequest(url: string, limit: number): Promise<ConfigChange[]> {
    const n = Math.max(0, limit);
    if (n === 0) return [];
    // Equality filters only (no composite index); sorted here.
    const snap = await this.changes()
      .where("pullRequest.url", "==", url)
      .where("status", "==", "accepted")
      .limit(n)
      .get();
    return snap.docs.map((d) => d.data()).sort(newestFirst);
  }

  private cursors() {
    return typedCollection(this.db, collections.proposalLookupCursors.path(), ProposalLookupCursor);
  }

  /** One document read: `proposalLookupCursors/{projectId}`. */
  async getLookupCursor(projectId: string): Promise<ProposalLookupCursor | null> {
    const snap = await this.cursors().doc(projectId).get();
    return snap.exists ? (snap.data() ?? null) : null;
  }

  async setLookupCursor(cursor: ProposalLookupCursor): Promise<void> {
    const parsed = ProposalLookupCursor.parse(cursor);
    await this.cursors().doc(parsed.projectId).set(parsed);
  }

  async decide(
    id: string,
    decision: ConfigChangeDecision,
    by: string,
    at: string,
    pullRequest: ConfigChange["pullRequest"] = null,
  ): Promise<ConfigChange> {
    const ref = this.changes().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.data() : undefined;
      if (!current) throw new WorkTrackerError("not_found", `config change ${id} not found`);
      if (current.status !== "pending") {
        throw new WorkTrackerError("conflict", `config change ${id} is ${current.status}`);
      }
      const decided = ConfigChange.parse({
        ...current,
        status: decision,
        decidedBy: by,
        decidedAt: at,
        pullRequest,
      });
      tx.set(ref, decided);
      return decided;
    });
  }

  async reopen(id: string, decidedBy: string): Promise<ConfigChange> {
    const ref = this.changes().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.data() : undefined;
      if (!current) throw new WorkTrackerError("not_found", `config change ${id} not found`);
      if (
        (current.status !== "accepted" && current.status !== "rejected") ||
        current.decidedBy !== decidedBy
      ) {
        throw new WorkTrackerError("conflict", `config change ${id} is ${current.status}`);
      }
      const next = ConfigChange.parse(reopened(current));
      tx.set(ref, next);
      return next;
    });
  }

  async appendReason(id: string, text: string): Promise<ConfigChange> {
    const ref = this.changes().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.data() : undefined;
      if (!current) throw new WorkTrackerError("not_found", `config change ${id} not found`);
      if (current.status !== "pending") {
        throw new WorkTrackerError("conflict", `config change ${id} is ${current.status}`);
      }
      const next = ConfigChange.parse({ ...current, reason: appendedReason(current.reason, text) });
      tx.set(ref, next);
      return next;
    });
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

  /**
   * Equality filters only, sorted in memory (no composite index). Routed changes grow by at most
   * Andy's own Send and Accept (automatic filings are capped per day, AI-1213, and file tickets
   * without a routed change); the read guard logs when reached.
   */
  async listRouted(projectId: string | undefined, limit: number): Promise<ConfigChange[]> {
    let query = this.changes().where("status", "==", "routed");
    if (projectId !== undefined) query = query.where("projectId", "==", projectId);
    const snap = await query.limit(CONFIG_CHANGE_PENDING_READ_MAX).get();
    if (snap.size >= CONFIG_CHANGE_PENDING_READ_MAX) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "routed config changes reached the read guard; the newest may be missing",
          component: "config-change-store",
          projectId: projectId ?? null,
          read: snap.size,
        }),
      );
    }
    return snap.docs
      .map((d) => d.data())
      .sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""))
      .slice(0, Math.min(limit, PLATFORM_FEEDBACK_LIMITS.listRouted));
  }

  /** AI-1213 (ADR-0214): one document per project, `config/platformFeedback-{projectId}`. */
  async takePlatformFeedbackSlot(projectId: string, day: string, max: number): Promise<boolean> {
    const ref = this.feedbackSlot(projectId);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data();
      const count = stored?.day === day ? stored.count : 0;
      if (count >= max) return false;
      tx.set(ref, PlatformFeedbackDay.parse({ projectId, day, count: count + 1 }));
      return true;
    });
  }

  /** AI-1213: gives back a slot whose ticket create failed, in a transaction like the take. */
  async releasePlatformFeedbackSlot(projectId: string, day: string): Promise<void> {
    const ref = this.feedbackSlot(projectId);
    await this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data();
      if (stored?.day !== day || stored.count === 0) return;
      tx.set(ref, PlatformFeedbackDay.parse({ ...stored, count: stored.count - 1 }));
    });
  }

  private feedbackSlot(projectId: string) {
    return typedCollection(this.db, collections.config.path(), PlatformFeedbackDay).doc(
      `platformFeedback-${projectId}`,
    );
  }

  /** AI-1118: the waiting check and cap run in one transaction, like `createPending`. */
  async recordForImprove(change: ConfigChange, maxWaiting: number): Promise<CreatePendingOutcome> {
    const parsed = ConfigChange.parse(change);
    if (parsed.status !== "for_improve") {
      throw new WorkTrackerError("conflict", "only a for_improve change can be recorded here");
    }
    return this.db.runTransaction(async (tx): Promise<CreatePendingOutcome> => {
      // A pending proposal from before AI-1118 already covers the problem: Andy decides that one.
      if (parsed.dedupeKey !== null) {
        const pending = (
          await tx.get(
            this.changes()
              .where("projectId", "==", parsed.projectId)
              .where("status", "==", "pending")
              .limit(CONFIG_CHANGE_PENDING_READ_MAX),
          )
        ).docs.map((d) => d.data());
        const older = pending.find((c) => c.dedupeKey === parsed.dedupeKey);
        if (older) return { outcome: "duplicate", change: older };
      }
      const waiting = (await tx.get(this.waitingQuery(parsed.projectId))).docs.map((d) => d.data());
      const same =
        parsed.dedupeKey === null
          ? undefined
          : waiting.find((c) => c.dedupeKey === parsed.dedupeKey);
      if (same) {
        const updated = ConfigChange.parse(rerecorded(same, parsed));
        tx.set(this.changes().doc(same.id), updated);
        return { outcome: "duplicate", change: updated };
      }
      if (waiting.length >= maxWaiting) return { outcome: "capped", change: null };
      tx.create(this.changes().doc(parsed.id), parsed);
      return { outcome: "created", change: parsed };
    });
  }

  async listForImprove(projectId: string): Promise<ConfigChange[]> {
    // bounded-by: `waitingQuery` has `.limit`, and `recordForImprove` caps waiting problems.
    const snap = await this.waitingQuery(projectId).get();
    return snap.docs.map((d) => d.data()).sort(newestFirst);
  }

  /** One transaction: a second run's take waits for this one and finds nothing left. */
  async takeForImprove(projectId: string, by: string, at: string): Promise<ConfigChange[]> {
    return this.db.runTransaction(async (tx) => {
      const waiting = (await tx.get(this.waitingQuery(projectId))).docs.map((d) => d.data());
      const taken = waiting
        .sort(newestFirst)
        .map((c) =>
          ConfigChange.parse({ ...c, status: "given_to_improve", decidedBy: by, decidedAt: at }),
        );
      for (const c of taken) tx.set(this.changes().doc(c.id), c);
      return taken;
    });
  }

  /** Equality filters only (no composite index); the waiting cap keeps it small. */
  private waitingQuery(projectId: string | null) {
    return this.changes()
      .where("projectId", "==", projectId)
      .where("status", "==", "for_improve")
      .limit(CONFIG_CHANGE_PENDING_READ_MAX);
  }

  async listAgentFileNotes(projectId: string): Promise<ConfigChange[]> {
    // bounded-by: `notesQuery` has `.limit`, and the writer caps waiting notes.
    const snap = await this.notesQuery(projectId).get();
    return snap.docs.map((d) => d.data()).sort((a, b) => newestFirst(b, a));
  }

  async settleAgentFileNotes(
    projectId: string,
    ids: readonly string[],
    by: string,
    at: string,
  ): Promise<ConfigChange[]> {
    return this.db.runTransaction(async (tx) => {
      const waiting = (await tx.get(this.notesQuery(projectId))).docs.map((d) => d.data());
      const settled = waiting
        .filter((c) => ids.includes(c.id))
        .sort((a, b) => newestFirst(b, a))
        .map((c) =>
          ConfigChange.parse({ ...c, status: "given_to_improve", decidedBy: by, decidedAt: at }),
        );
      for (const c of settled) tx.set(this.changes().doc(c.id), c);
      return settled;
    });
  }

  /** Equality filters only (no composite index). */
  private notesQuery(projectId: string) {
    return this.changes()
      .where("projectId", "==", projectId)
      .where("status", "==", "agent_file_note")
      .limit(CONFIG_CHANGE_PENDING_READ_MAX);
  }

  /** One status move in a transaction: `conflict` unless the change is in `from`. */
  private async transition(
    id: string,
    from: ConfigChange["status"],
    next: (c: ConfigChange) => ConfigChange,
    allowed: (c: ConfigChange) => boolean = () => true,
  ): Promise<ConfigChange> {
    const ref = this.changes().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.data() : undefined;
      if (!current) throw new WorkTrackerError("not_found", `config change ${id} not found`);
      if (current.status !== from || !allowed(current)) {
        throw new WorkTrackerError("conflict", `config change ${id} is ${current.status}`);
      }
      const changed = ConfigChange.parse(next(current));
      tx.set(ref, changed);
      return changed;
    });
  }
}
