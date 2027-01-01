import {
  MERGE_QUEUE_MAX_ENTRIES,
  WorkTrackerError,
  type CodeHost,
  type GateReason,
  type MergeQueueEntry,
  type MergeQueueKind,
  type MergeQueueState,
  type MergeQueueStore,
  type MergeWaitReason,
} from "@andy/contracts";
import type { MainFixer } from "./main-fixes";
import { withMerge } from "./merge-batch";
import { RerunRounds, type MainRerunner } from "./main-reruns";
import type { MergeVerdict } from "./merge-verdict";
import { reorderQueue as reorder, waitsOnBlocker, type QueueTicketFacts } from "./queue-order";

/**
 * Merge queue per repo (AI-110, ADR-0150). Every control-plane merge into a repo's default branch
 * (the gate's and MCP `merge_pr`'s) goes through it, so two merges can't be judged on the same
 * default branch:
 *
 * - **Order**: oldest clean first. A PR joins when it is clean or clean but conflicting, and keeps its
 *   place. The queue judges entries in order. A pending entry (waiting on its checks) is passed
 *   over for that pass, so the next one may merge first (AI-1251: one PR whose checks never settle
 *   held every clean PR behind it for its whole hold, every hour); an entry parked on a sync it
 *   asked for is passed over until an event about it arrives, so a sync that never comes can't
 *   block the repo.
 * - **Lease**: judging and merging happens under a lease on the repo's queue record, taken by
 *   compare-and-set, so it holds across API instances, and renewed just before each merge call
 *   (a lost lease aborts the merge). A lease expires (`MERGE_QUEUE_LEASE_MS`), so a crashed
 *   holder can't block the repo; the next one takes it over.
 * - **Merge as is, sync only a conflict** (AI-607, ADR-0222): a clean head merges pinned to the
 *   judged head, whether or not it contains the latest default branch, so a merge never makes the
 *   other PRs re-sync. A head GitHub reports as conflicting gets one sync round per head (sync
 *   tasks for agent PRs, GitHub's update-branch with the App's identity for the rest); the queue
 *   waits for the new head's checks and reviews, re-judges it and merges. A combination of two PRs
 *   that breaks main is caught by main's own checks: the hold and re-run below.
 * - **Drop**: failed checks, a cap, or a PR that stops being clean leaves the queue; failed checks
 *   and caps flag its ticket (Andy's Needs-you inbox), a PR no longer clean gets a ticket comment.
 * - **Hold** (AI-382, ADR-0154): while a required check has failed on the default branch's head
 *   (`main_red` in the verdict), the head entry waits and nothing merges or syncs; its own hold
 *   cap is paused, and the next entry is judged (AI-596, ADR-0219: a PR that contains the red tip
 *   and passes every red check fixes main and merges through the hold). The repo's record keeps when the hold began; past `MAX_MAIN_RED_HOLD_MS` one
 *   Needs-you note names the failing checks. The first judgement with main not red releases it,
 *   from a check-run event (main's checks finishing) or a push: no polling.
 * - **Re-run once** (AI-595, ADR-0220): before holding, the queue re-runs main's failed required
 *   checks once per tip commit (`mainRerun`). While the re-run has no verdict nothing merges onto
 *   that tip. Red again: the hold above. Green: the queue moves on and a ticket asks for the
 *   check to be made deterministic; the re-run never counts as a fix.
 *
 * The queue moves on events (webhooks, `merge_pr` calls): no polling job. The hold cap is checked
 * on the next event in its repo.
 */

/** Sync rounds per PR while queued (ADR-0028); one more drops it with a Needs-you note. */
export const MAX_SYNCS_PER_PR = 3;
/** How long a PR may be judged without merging (ADR-0028) before it is dropped. */
export const MAX_HEAD_HOLD_MS = 60 * 60_000;
/**
 * How long a red default branch may hold a repo's queue (ADR-0028) before one Needs-you note is
 * raised (AI-382). Long enough for a flaky check's re-run, short enough that a real break in a
 * project with no coordinator reaches Andy within the hour.
 */
export const MAX_MAIN_RED_HOLD_MS = 30 * 60_000;
/** A stored check name's longest: longer names are cut so the record always parses. */
const MAX_CHECK_NAME = 256;
/** A lease covers one judge-and-merge; a holder gone longer than this is taken over. */
export const MERGE_QUEUE_LEASE_MS = 90_000;
/** Heads one advance handles at most (each costs host reads, ADR-0028). */
export const MAX_STEPS_PER_ADVANCE = 5;
/** Compare-and-set retries per write before giving up (logged, the next event retries). */
const MAX_WRITE_RETRIES = 5;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "merge-queue", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 2000);

/** What an entry point found for a queued PR's current head. */
export type QueueJudgement =
  /** Closed, merged, or no longer one of ours. */
  | { state: "gone"; detail: string }
  /** Clean and contains `baseSha`, the default branch's tip it was judged on. */
  | ({ state: "merge"; headSha: string; baseRef: string; baseSha: string } & MainRedFix)
  /** Clean except that it lacks the default branch's tip. */
  | { state: "behind"; headSha: string }
  /** Clean or not, it can't merge: a required check failed on the default branch's head. */
  | { state: "held"; headSha: string; checks: string[]; mainSha: string | null }
  /** Checks, reviews or a sync still running, or a fact not readable yet. */
  | ({ state: "pending"; headSha: string; reasons: string[] } & MainRedFix)
  /** A check failed. */
  | ({ state: "failed"; headSha: string; reasons: string[] } & MainRedFix)
  /** Not clean for another reason (mode, label, owner-merge file, ticket stage, a veto). */
  | ({ state: "ineligible"; headSha: string; reasons: string[] } & MainRedFix);

/**
 * AI-596 (ADR-0219): main is red but this head fixes it, so its verdict has no `main_red`. Such a
 * judgement never releases the hold, whatever else it waits on: main is still red.
 */
interface MainRedFix {
  fixesMainRed?: boolean;
}

export type QueueMergeResult =
  { merged: true; sha: string | null } | { merged: false; error: string };

/** One entry point's side of the queue: the gate's or `merge_pr`'s. */
export interface QueueJudge {
  judge(repo: string, entry: MergeQueueEntry): Promise<QueueJudgement>;
  /** Merges pinned to `headSha` and records it; a host refusal is returned, not thrown. */
  merge(repo: string, entry: MergeQueueEntry, headSha: string): Promise<QueueMergeResult>;
  /**
   * Merges the default branch into the PR, or asks the existing path to. `conflict` (AI-388): it
   * can't merge cleanly, so the PR leaves the queue with a Needs-you note.
   */
  requestSync(repo: string, entry: MergeQueueEntry, headSha: string): Promise<void | "conflict">;
  /**
   * Records why the queue dropped the PR on its ticket; `flag` also puts it in Andy's Needs-you
   * inbox (failed checks, caps), otherwise a comment only (no longer clean).
   */
  needsYou(
    repo: string,
    entry: MergeQueueEntry,
    reason: string,
    flag: boolean,
    /** `held` (AI-382): the PR stays queued; the note must not say it was dropped. */
    note?: "dropped" | "held",
  ): Promise<void>;
}

export interface QueueOffer {
  projectId: string;
  number: number;
  kind: MergeQueueKind;
  /** Who asked: `system` for the gate, the caller for `merge_pr`. */
  actor: string;
  headSha: string;
  /**
   * AI-388 (ADR-0157): Andy's own ask from the web app, with the PR's diff he approved. Set only by
   * the owner route; an offer with it replaces an entry's earlier approval.
   */
  approval?: { by: "owner"; diff: string };
  /** AI-851: the PR's ticket facts for the queue's order (blockers, urgent, then board order). */
  ticket?: QueueTicketFacts;
}

/** What happened to one PR in an advance. */
export type QueueOutcome =
  | { number: number; outcome: "merged"; sha: string | null; headSha: string }
  | { number: number; outcome: "dropped"; reason: string }
  | { number: number; outcome: "waiting"; reason: string };

export type OfferResult =
  | { result: "merged"; sha: string | null; headSha: string }
  | { result: "dropped"; reason: string }
  | { result: "queued"; position: number; reason: string };

/** How a judgement is reached from a verdict: shared by the gate and `merge_pr`. */
const PENDING_VERDICT: readonly MergeWaitReason[] = [
  "up_to_date_unknown",
  "labels_unknown",
  "review_findings_unknown",
  "main_checks_unknown",
];
const PENDING_GATE: readonly GateReason[] = ["checks_pending", "checks_incomplete", "sync_pending"];

/**
 * The queue's reading of a merge verdict and the gate's reasons: `merge`, `behind` (clean but
 * conflicts with the default branch, AI-607: it needs a sync), `held` (main is red: it waits in the queue, never dropped, synced or
 * merged), `pending`, `failed` (a check failed) or `ineligible`. A reason it doesn't know is
 * `ineligible`: the queue never merges past it. `held` comes before `failed`: a PR's checks may
 * fail only because the red main was synced into it.
 */
export function queueStateOf(
  verdict: Pick<MergeVerdict, "verdict" | "reasons">,
  gateReasons: readonly string[],
): "merge" | "behind" | "held" | "pending" | "failed" | "ineligible" {
  if (verdict.verdict === "merge") return "merge";
  let failed = false;
  let pending = false;
  let behind = false;
  let held = false;
  for (const reason of verdict.reasons) {
    if (reason === "main_red") {
      held = true;
      continue;
    }
    // AI-607 (ADR-0222): only a conflict asks for a sync; being behind main is not a reason.
    if (reason === "conflicts_with_default_branch") {
      behind = true;
      continue;
    }
    if (PENDING_VERDICT.includes(reason)) {
      pending = true;
      continue;
    }
    if (reason !== "gate_not_clean") return "ineligible";
    // Not clean with no reason given: never read as clean.
    if (gateReasons.length === 0) return "ineligible";
    for (const g of gateReasons) {
      if (g === "checks_failed") failed = true;
      else if ((PENDING_GATE as readonly string[]).includes(g)) pending = true;
      else return "ineligible";
    }
  }
  if (held) return "held";
  if (failed) return "failed";
  if (pending) return "pending";
  return behind ? "behind" : "ineligible";
}

/** After a step: `rescan` from the first entry (merged, dropped, base moved), `skip` to the next (parked on its sync), or `stop`. */
type Then = "rescan" | "skip" | "stop";
type Step =
  | { kind: "remove"; outcome: QueueOutcome; then: Then }
  | { kind: "keep"; outcome: QueueOutcome; patch: Partial<MergeQueueEntry>; then: Then };

/** A judgement that shows the default branch isn't red: releases a hold (AI-382). */
const mainNotRed = (j: QueueJudgement) =>
  j.state !== "gone" &&
  j.state !== "held" &&
  !("fixesMainRed" in j && j.fixesMainRed) &&
  !("reasons" in j && j.reasons.some((r) => r === "main_red" || r === "main_checks_unknown"));

/** Log fields of a hold: since when and on which checks. */
const held = (q: Pick<MergeQueueState, "mainRed">, now: Date) =>
  q.mainRed
    ? {
        since: q.mainRed.since,
        checks: q.mainRed.checks,
        heldMs: now.getTime() - Date.parse(q.mainRed.since),
      }
    : {};

/** Parked: waiting on a sync it asked for, with no newer head seen. */
const parked = (e: MergeQueueEntry) =>
  e.syncRequestedSha !== null && e.syncRequestedSha === e.headSha;

export class MergeQueue {
  private readonly judges = new Map<MergeQueueKind, QueueJudge>();
  private readonly rounds: RerunRounds | null;

  constructor(
    private readonly store: MergeQueueStore,
    private readonly host: Pick<CodeHost, "branchSha">,
    private readonly now: () => Date = () => new Date(),
    /** Test seam: a new lease holder ID per advance. */
    // Web Crypto, not node:crypto: @andy/domain is also bundled for the browser (UI e2e).
    private readonly newHolder: () => string = () => globalThis.crypto.randomUUID(),
    /** AI-595: re-runs a red main's failed checks once; null: holds at once, as before. */
    reruns: MainRerunner | null = null,
    /** AI-615: a re-run that fails again starts main's fix task; null: holds only. */
    fixer: MainFixer | null = null,
  ) {
    this.rounds = reruns ? new RerunRounds(reruns, store, now, fixer) : null;
  }

  /** Each entry point registers its judge once, at startup. */
  register(kind: MergeQueueKind, judge: QueueJudge): void {
    this.judges.set(kind, judge);
  }

  /** The repo's queue, for reads and tests. */
  state(repo: string): Promise<MergeQueueState> {
    return this.store.get(repo);
  }

  /**
   * Queues a clean (or clean but conflicting) PR, or keeps its place, then advances the repo's queue.
   * Resolves with what happened to this PR.
   */
  async offer(repo: string, offer: QueueOffer): Promise<OfferResult> {
    const key = repo.toLowerCase();
    const fields = { repo: key, pr: offer.number, kind: offer.kind };
    const added = await this.write(key, (q) => {
      const at = q.entries.findIndex((e) => e.number === offer.number);
      if (at >= 0) {
        const entries = [...q.entries];
        const was = entries[at]!;
        const approval = offer.approval
          ? { approval: offer.approval.by, approvedDiff: offer.approval.diff }
          : {};
        // ADR-0223: a caller's ask (merge_pr, Andy's Merge) takes over an entry the control plane
        // queued on its own, so the merge is checked and recorded as theirs.
        const takeOver =
          was.kind === "merge_pr" && was.enqueuedBy === "system" && offer.actor !== "system"
            ? { enqueuedBy: offer.actor }
            : {};
        const same =
          was.headSha === offer.headSha &&
          !("enqueuedBy" in takeOver) &&
          (!offer.approval ||
            (was.approval === offer.approval.by && was.approvedDiff === offer.approval.diff));
        const facts = offer.ticket ?? {};
        const sameFacts =
          !offer.ticket ||
          (was.ticketKey === offer.ticket.ticketKey &&
            was.rank === offer.ticket.rank &&
            (was.urgent ?? false) === offer.ticket.urgent &&
            JSON.stringify(was.blockedBy ?? []) === JSON.stringify(offer.ticket.blockedBy));
        if (same && sameFacts) return { next: null, result: "kept" as const };
        entries[at] = { ...was, headSha: offer.headSha, ...approval, ...takeOver, ...facts };
        return { next: { ...q, entries: reorder(entries) }, result: "kept" as const };
      }
      if (q.entries.length >= MERGE_QUEUE_MAX_ENTRIES)
        return { next: null, result: "full" as const };
      const entry = this.entryOf(offer);
      // AI-851: blockers first, then urgent (AI-1152), then board order, then oldest first.
      const entries = reorder([...q.entries, entry]);
      return { next: { ...q, entries }, result: "added" as const };
    });
    if (added === "full") {
      const reason = `the merge queue of ${key} is full (${MERGE_QUEUE_MAX_ENTRIES} PRs)`;
      log("WARNING", "merge queue drop", { ...fields, reason });
      await this.notify(key, this.entryOf(offer), reason, true);
      return { result: "dropped", reason };
    }
    if (added === "added") log("INFO", "merge queue enqueue", fields);

    // AI-1251: the offered PR is named, so it is judged even behind pending entries.
    const outcomes = await this.advance(key, [offer.number]);
    const mine = outcomes.findLast((o) => o.number === offer.number);
    if (mine?.outcome === "merged") {
      return { result: "merged", sha: mine.sha, headSha: mine.headSha };
    }
    if (mine?.outcome === "dropped") return { result: "dropped", reason: mine.reason };
    const q = await this.store.get(key);
    const position = q.entries.findIndex((e) => e.number === offer.number);
    if (position < 0) return { result: "dropped", reason: "left the queue" };
    const reason = mine?.reason ?? "waiting its turn";
    return { result: "queued", position: position + 1, reason };
  }

  /**
   * Advances the queue for a webhook: when the default branch moved, when the event is about a
   * queued PR (its checks, a push, a close), when a queued PR is past its hold cap (so any event
   * in the repo drops a stuck one), and while the queue is held for a red main (AI-382): on a
   * check run completed on the red tip (`completedCheckSha`; main's own checks name no PR), or
   * once the hold is past its cap. A check run on any other commit doesn't wake it, so pushing
   * branches can't buy judgements. Other events cost one store read and no host reads.
   * AI-574: a check finishing on a queued PR's last-seen head while other required checks there
   * still run (`checksRunning`, one shared read per delivery) re-judges nothing: only the last
   * check can change the verdict, and a judgement costs a dozen host reads.
   */
  async advanceFor(
    repo: string,
    prNumbers: readonly number[],
    defaultBranchMoved: boolean,
    completedCheckSha: string | null = null,
    checksRunning: (() => Promise<boolean>) | null = null,
  ) {
    const q = await this.store.get(repo);
    if (q.entries.length === 0) return [];
    const named = q.entries.filter((e) => prNumbers.includes(e.number));
    const held =
      (q.mainRed !== null && (this.onRedTip(q, completedCheckSha) || this.redPastCap(q))) ||
      (q.mainRerun?.outcome === "running" && q.mainRerun.sha === completedCheckSha);
    const stale = q.entries.some((e) => this.stale(e));
    if (!defaultBranchMoved && named.length === 0 && !held && !stale) return [];
    const onlyNamedChecks =
      !defaultBranchMoved &&
      !held &&
      !stale &&
      completedCheckSha !== null &&
      checksRunning !== null &&
      named.every((e) => e.headSha === completedCheckSha);
    if (onlyNamedChecks && (await checksRunning())) {
      log("INFO", "merge queue skip: required checks still running", {
        repo: repo.toLowerCase(),
        prs: named.map((e) => e.number),
      });
      return [];
    }
    return this.advance(repo, prNumbers);
  }

  /**
   * Judges queued PRs in order under the lease, and merges, syncs, waits or drops each: after a
   * merge or drop it starts again from the first; an entry parked on its sync is passed over
   * unless `wake` names it or it is past its hold cap; a pending entry is passed over for the rest
   * of the pass (AI-1251); any other wait stops it. At most `MAX_STEPS_PER_ADVANCE` judgements,
   * plus one per PR `wake` names once those are used. Another live holder means it returns at
   * once (that holder carries on). Never throws: a failure is logged and the next event retries.
   */
  async advance(repo: string, wake: readonly number[] = []): Promise<QueueOutcome[]> {
    const key = repo.toLowerCase();
    const holder = this.newHolder();
    const outcomes: QueueOutcome[] = [];
    const passed = new Set<number>();
    try {
      // AI-1251: past the step cap, each PR the event names still gets a judgement, so pending
      // entries passed over ahead of it can't use up every step.
      for (let i = 0; i < MAX_STEPS_PER_ADVANCE + wake.length; i++) {
        const late = i >= MAX_STEPS_PER_ADVANCE;
        const due = (e: MergeQueueEntry) => !late && (!parked(e) || this.stale(e));
        const entry = await this.takeLease(
          key,
          holder,
          (e) => !passed.has(e.number) && (wake.includes(e.number) || due(e)),
        );
        if (!entry) break;
        let step: Step;
        try {
          step = await this.step(key, holder, entry);
        } catch (err) {
          log("ERROR", "merge queue step failed", {
            repo: key,
            pr: entry.number,
            error: errorText(err),
          });
          step = {
            kind: "keep",
            patch: {},
            then: "stop",
            outcome: { number: entry.number, outcome: "waiting", reason: "error" },
          };
        }
        outcomes.push(step.outcome);
        await this.finish(key, holder, entry.number, step);
        if (step.then === "stop") break;
        if (step.then === "skip") passed.add(entry.number);
        else passed.clear();
      }
    } catch (err) {
      log("ERROR", "merge queue advance failed", { repo: key, error: errorText(err) });
    }
    return outcomes;
  }

  /** A check run completed on the tip the hold was judged on (any commit when that isn't known). */
  private onRedTip(q: MergeQueueState, completedCheckSha: string | null): boolean {
    if (completedCheckSha === null || q.mainRed === null) return false;
    return q.mainRed.sha === null || q.mainRed.sha === completedCheckSha;
  }

  /** Held for a red main past the cap with no Needs-you note raised yet. */
  private redPastCap(q: MergeQueueState): boolean {
    return (
      q.mainRed !== null &&
      q.mainRed.raisedAt === null &&
      this.now().getTime() - Date.parse(q.mainRed.since) > MAX_MAIN_RED_HOLD_MS
    );
  }

  private stale(e: MergeQueueEntry): boolean {
    return (
      e.judgedSince !== null && this.now().getTime() - Date.parse(e.judgedSince) > MAX_HEAD_HOLD_MS
    );
  }

  /** The first eligible entry with the lease now ours, or null (none, or another live holder). */
  private async takeLease(
    repo: string,
    holder: string,
    eligible: (e: MergeQueueEntry) => boolean,
  ): Promise<MergeQueueEntry | null> {
    const now = this.now();
    type Taken =
      { busy: string } | { entry: MergeQueueEntry; takenOver: MergeQueueState["lease"] } | null;
    const taken = await this.write<Taken>(repo, (q) => {
      // AI-851: a PR whose blocker is queued ahead of it waits, even when the blocker is passed over;
      // its hold cap restarts, since waiting behind a blocker isn't being stuck.
      const waiting = q.entries.map((_, i) => waitsOnBlocker(q.entries, i));
      const at = q.entries.findIndex((e, i) => eligible(e) && !waiting[i]);
      if (at < 0) return { next: null, result: null };
      const lease = q.lease;
      const live = lease && lease.holder !== holder && Date.parse(lease.until) > now.getTime();
      if (live) return { next: null, result: { busy: lease.holder } };
      const found = q.entries[at]!;
      const entry = { ...found, judgedSince: found.judgedSince ?? now.toISOString() };
      const entries = q.entries.map((e, i) =>
        waiting[i] && e.judgedSince !== null ? { ...e, judgedSince: null } : e,
      );
      entries[at] = entry;
      const until = new Date(now.getTime() + MERGE_QUEUE_LEASE_MS).toISOString();
      return {
        next: { ...q, entries, lease: { holder, until } },
        result: { entry, takenOver: lease && lease.holder !== holder ? lease : null },
      };
    });
    if (!taken) return null;
    if ("busy" in taken) {
      log("INFO", "merge queue busy", { repo, holder: taken.busy });
      return null;
    }
    if (taken.takenOver) {
      log("WARNING", "merge queue lease takeover", {
        repo,
        pr: taken.entry.number,
        from: taken.takenOver.holder,
        expired: taken.takenOver.until,
      });
    }
    return taken.entry;
  }

  /**
   * Extends our lease just before a merge call; false when another holder took it over (our step
   * ran past the lease), so the merge is not made.
   */
  private async renewLease(repo: string, holder: string): Promise<boolean> {
    const until = new Date(this.now().getTime() + MERGE_QUEUE_LEASE_MS).toISOString();
    return this.write(repo, (q) => {
      if (q.lease?.holder !== holder) return { next: null, result: false };
      return { next: { ...q, lease: { holder, until } }, result: true };
    });
  }

  /** Applies a step to the entry (if still queued) and releases our lease (if still ours). */
  private async finish(repo: string, holder: string, number: number, step: Step): Promise<void> {
    await this.write(repo, (q) => {
      const entries = q.entries.flatMap((e) =>
        e.number !== number ? [e] : step.kind === "remove" ? [] : [{ ...e, ...step.patch }],
      );
      const lease = q.lease?.holder === holder ? null : q.lease;
      // An empty queue holds nothing: a red main no PR waits on is not a hold.
      if (entries.length === 0 && q.mainRed) {
        log("INFO", "merge queue release main_red", {
          repo,
          why: "queue empty",
          ...held(q, this.now()),
        });
      }
      const mainRed = entries.length === 0 ? null : q.mainRed;
      // AI-1578: our merge joins its batch at once, so no update from main starts before the
      // webhook about it arrives.
      const merged = step.outcome.outcome === "merged";
      const batch = merged ? { mergeBatch: withMerge(q.mergeBatch, this.now()) } : {};
      return { next: { ...q, entries, lease, mainRed, ...batch }, result: undefined };
    });
  }

  /**
   * Holds the queue for a red main (AI-382): records when the hold began (logged once), pauses
   * every entry's own hold cap, and past `MAX_MAIN_RED_HOLD_MS` writes one note on the head
   * entry's ticket naming the checks. A comment, not a Needs-you flag (AI-505): a red default
   * branch is the repo's, not the ticket's, so What's next shows it instead (`MergeHoldReader`).
   */
  private async hold(
    repo: string,
    head: MergeQueueEntry,
    checks: string[],
    sha: string | null,
  ): Promise<void> {
    const now = this.now();
    const named = checks.length > 0 ? checks.join(", ") : "a required check";
    const change = await this.write(repo, (q) => {
      const since = q.mainRed?.since ?? now.toISOString();
      const pastCap = now.getTime() - Date.parse(since) > MAX_MAIN_RED_HOLD_MS;
      const raise = pastCap && !q.mainRed?.raisedAt;
      const mainRed = {
        since,
        checks: checks.slice(0, 20).map((c) => c.slice(0, MAX_CHECK_NAME)),
        raisedAt: raise ? now.toISOString() : (q.mainRed?.raisedAt ?? null),
        sha,
      };
      const same =
        q.mainRed !== null &&
        !raise &&
        q.mainRed.sha === sha &&
        q.mainRed.checks.join("\n") === mainRed.checks.join("\n");
      // Every entry's own hold cap is paused while held: none is dropped as stuck on a red main.
      const entries = q.entries.map((e) => (e.judgedSince ? { ...e, judgedSince: null } : e));
      const paused = entries.some((e, i) => e !== q.entries[i]);
      return {
        next: same && !paused ? null : { ...q, entries, mainRed },
        result: { started: q.mainRed === null, raise, since },
      };
    });
    if (change.started) {
      log("WARNING", "merge queue hold main_red", { repo, pr: head.number, checks });
    }
    if (change.raise) {
      const minutes = MAX_MAIN_RED_HOLD_MS / 60_000;
      log("WARNING", "merge queue main_red past cap", {
        repo,
        pr: head.number,
        checks,
        since: change.since,
      });
      await this.notify(
        repo,
        head,
        `the default branch of ${repo} has been red for over ${minutes} minutes (failing: ${named}), so every merge into it is held; fixing or re-running ${named} on the default branch releases it`,
        false,
        "held",
      );
    }
  }

  /** Clears a hold once a judgement shows main isn't red (AI-382); logged with how long it held. */
  private async release(repo: string): Promise<void> {
    const was = await this.write(repo, (q) =>
      q.mainRed
        ? { next: { ...q, mainRed: null }, result: q.mainRed }
        : { next: null, result: null },
    );
    if (was)
      log("INFO", "merge queue release main_red", {
        repo,
        why: "main not red",
        ...held({ mainRed: was }, this.now()),
      });
  }

  private async step(repo: string, holder: string, head: MergeQueueEntry): Promise<Step> {
    const fields = { repo, pr: head.number, kind: head.kind };
    const wait = (
      reason: string,
      patch: Partial<MergeQueueEntry> = {},
      then: Then = "stop",
    ): Step => {
      log("INFO", "merge queue wait", { ...fields, reason });
      return {
        kind: "keep",
        // What it waits for, shown to Andy (AI-388).
        patch: { ...patch, lastNote: reason.slice(0, 500) },
        then,
        outcome: { number: head.number, outcome: "waiting", reason },
      };
    };
    /** `note`: none (closed), a ticket comment (no longer clean), or a Needs-you flag. */
    const drop = async (reason: string, note: "none" | "comment" | "flag"): Promise<Step> => {
      log(note === "flag" ? "WARNING" : "INFO", "merge queue drop", { ...fields, reason });
      if (note !== "none") await this.notify(repo, head, reason, note === "flag");
      return {
        kind: "remove",
        then: "rescan",
        outcome: { number: head.number, outcome: "dropped", reason },
      };
    };

    const judge = this.judges.get(head.kind);
    if (!judge) {
      log("ERROR", "merge queue has no judge", fields);
      return wait("no judge registered");
    }
    if (this.stale(head)) {
      // AI-1251: name what it last waited on, so the next stall can be read from the ticket.
      const last = head.lastNote ? `; it last waited on ${head.lastNote}` : "";
      return drop(
        `it was in the merge queue for over ${MAX_HEAD_HOLD_MS / 60_000} minutes without becoming clean (an update from main that never came, or checks that never finished)${last}`,
        "flag",
      );
    }

    const j = await judge.judge(repo, head);
    if (mainNotRed(j)) await this.release(repo);
    switch (j.state) {
      case "held": {
        const rerun = await this.rounds?.start(repo, j.checks, j.mainSha, head.projectId);
        if (rerun) return wait(`main_rerun: ${rerun.join(", ")}`, { headSha: j.headSha });
        await this.hold(repo, head, j.checks, j.mainSha);
        // Paused while held: the head's own hold cap starts again once main is green. AI-596
        // (ADR-0219): the next entry is judged too, so a fix queued behind it can merge.
        return wait(
          `main_red: ${j.checks.join(", ") || "a required check failed"}`,
          { headSha: j.headSha, judgedSince: null },
          "skip",
        );
      }
      case "gone":
        return drop(j.detail, "none");
      case "failed":
        return drop(
          `its checks failed on ${j.headSha.slice(0, 12)}: ${j.reasons.join(", ")}`,
          "flag",
        );
      case "ineligible":
        return drop(`no longer clean: ${j.reasons.join(", ")}`, "comment");
      case "pending":
        // AI-1251: the next entry is judged too, so a clean PR behind a pending one merges now.
        return wait(`pending: ${j.reasons.join(", ")}`, { headSha: j.headSha }, "skip");
      case "behind": {
        // Parked on its sync: the next entry may go first.
        if (head.syncRequestedSha === j.headSha) {
          return wait("waiting for its update from main", { headSha: j.headSha }, "skip");
        }
        if (head.syncs >= MAX_SYNCS_PER_PR) {
          return drop(
            `it still conflicts with the default branch after ${MAX_SYNCS_PER_PR} updates from main in the merge queue`,
            "flag",
          );
        }
        log("INFO", "merge queue sync", { ...fields, headSha: j.headSha, syncs: head.syncs + 1 });
        if ((await judge.requestSync(repo, head, j.headSha)) === "conflict") {
          return drop(
            `it conflicts with the default branch at ${j.headSha.slice(0, 12)}: resolve the conflict on its branch, then merge it again`,
            "flag",
          );
        }
        return wait(
          "update from main requested",
          { headSha: j.headSha, syncs: head.syncs + 1, syncRequestedSha: j.headSha },
          "skip",
        );
      }
      case "merge": {
        // Only control-plane merges hold the lease: a merge by hand may still have moved it.
        const tip = await this.host.branchSha(repo, j.baseRef);
        if (tip !== j.baseSha) {
          log("INFO", "merge queue base moved", { ...fields, judged: j.baseSha, tip });
          return wait("base moved", { headSha: j.headSha }, "rescan");
        }
        const settled = (await this.rounds?.settled(repo, head.projectId, j.baseSha)) ?? "go";
        if (settled !== "go") return wait(settled, { headSha: j.headSha });
        if (!j.fixesMainRed) await this.rounds?.recovered(repo, j.baseSha);
        if (!(await this.renewLease(repo, holder))) {
          log("WARNING", "merge queue lease lost before merging", fields);
          return wait("lease lost", { headSha: j.headSha });
        }
        const merged = await judge.merge(repo, head, j.headSha);
        if (merged.merged) {
          log("INFO", "merge queue merge", { ...fields, headSha: j.headSha, sha: merged.sha });
          return {
            kind: "remove",
            then: "rescan",
            outcome: {
              number: head.number,
              outcome: "merged",
              sha: merged.sha,
              headSha: j.headSha,
            },
          };
        }
        // A push between judging and merging leaves a new head to judge; else it is Andy's.
        const again = await judge.judge(repo, head);
        if (again.state === "gone") return drop(again.detail, "none");
        if (again.headSha !== j.headSha) return wait("head moved", { headSha: again.headSha });
        // AI-607: GitHub found a conflict it hadn't computed when judged: sync it, don't drop it.
        if (again.state === "behind") return wait("conflict found on merge", {}, "rescan");
        // The entry point already recorded the refusal on the ticket.
        return drop(`the merge was refused: ${merged.error}`, "none");
      }
    }
  }

  private entryOf(offer: QueueOffer): MergeQueueEntry {
    return {
      projectId: offer.projectId,
      number: offer.number,
      kind: offer.kind,
      enqueuedAt: this.now().toISOString(),
      enqueuedBy: offer.actor,
      headSha: offer.headSha,
      syncs: 0,
      syncRequestedSha: null,
      judgedSince: null,
      approval: offer.approval?.by ?? null,
      approvedDiff: offer.approval?.diff ?? null,
      lastNote: null,
      ...(offer.ticket ?? {}),
    };
  }

  /** Needs-you note through the entry's judge; a failure is logged, never thrown. */
  private async notify(
    repo: string,
    entry: MergeQueueEntry,
    reason: string,
    flag: boolean,
    note: "dropped" | "held" = "dropped",
  ): Promise<void> {
    try {
      await this.judges.get(entry.kind)?.needsYou(repo, entry, reason, flag, note);
    } catch (err) {
      log("ERROR", "merge queue needs-you note failed", {
        repo,
        pr: entry.number,
        error: errorText(err),
      });
    }
  }

  /** Read, change, compare-and-set; retried on a conflicting write. */
  private async write<T>(
    repo: string,
    change: (q: MergeQueueState) => { next: MergeQueueState | null; result: T },
  ): Promise<T> {
    for (let i = 0; i < MAX_WRITE_RETRIES; i++) {
      const q = await this.store.get(repo);
      const { next, result } = change(q);
      if (!next) return result;
      try {
        await this.store.put(next, q.version);
        return result;
      } catch (err) {
        if (err instanceof WorkTrackerError && err.code === "conflict") continue;
        throw err;
      }
    }
    throw new Error(
      `the merge queue of ${repo} kept changing: gave up after ${MAX_WRITE_RETRIES} tries`,
    );
  }
}
