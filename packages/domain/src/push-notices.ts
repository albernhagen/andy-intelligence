import type {
  AutopilotAskReason,
  NeedsYouCause,
  NotifyFlushQueue,
  PushGroupItem,
  PushSender,
  PushSubscription,
  PushSubscriptionStore,
  Question,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { isHaltingTicket } from "./critical-blockers";
import { isHandCheck } from "./hand-checks";
import { onlyToMerge } from "./needs-you-reason";
import type { EmailNotifications } from "./notify-email";
import {
  addToGroup,
  buildGroupPayload,
  buildOverflowPayload,
  buildPushPayload,
  pushGate,
  takeDueGroup,
  takePushSlot,
  type GroupTake,
  type PushKind,
  type PushNotice,
  type PushPayload,
} from "./notify-push";

/**
 * Needs-you pushes (AI-792 slice 2, AI-793, ADR-0052; AI-1363 grouping). A ticket that stops all
 * work pushes at once, through quiet hours. Every other flagged item waits in a 10-minute
 * grouping window; when it ends, each item is checked again and only those that still stop work
 * until the owner acts (still flagged, not a merge-only flag, not taken by Autopilot's next pass)
 * count toward one "N things need you" push that opens the inbox. Pushes hold only keys, counts
 * and fixed phrases, under quiet hours, category toggles and the hourly and daily caps. The
 * per-item email is the fallback when no device has push working. Every project's tickets come
 * through the same tracker hook, so managed projects get it too.
 */

const log = (severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) =>
  console.log(JSON.stringify({ severity, message, component: "push-notices", ...fields }));

/** How long a push service may hold a Needs-you push for an offline device. */
const NEEDS_YOU_TTL_SECONDS = 3_600;

/** System causes about a PR that waits on the owner. */
const PR_CAUSES: ReadonlySet<NeedsYouCause> = new Set([
  "merge_hold",
  "merge_failed",
  "review_no_pr",
  "pr_closed",
  "pr_unowned",
  "required_check_missing",
  "stalled",
  "sync_stopped",
  "sync_cap",
  "fix_cap",
  "preview_check_cap",
]);

/** System causes where an automatic step failed or gave up. */
const FAILED_CAUSES: ReadonlySet<NeedsYouCause> = new Set([
  "verifying_stuck",
  "verifying_moved_by_hand",
  "verify_failed",
  "verify_cap",
  "deploy_failed",
  "refine_cap",
  "build_cap",
  "start_failed",
  "main_red_fix",
  "platform_fix",
  "platform_restart",
  "deploy_fix",
  "bot_pr_fix",
]);

/**
 * The push kind for a flagged ticket: open questions first, then its reason's cause. Only the
 * kind is read from the reason, never its note or run output.
 */
export function needsYouPushKind(
  open: readonly Question[],
  ticket: Pick<Ticket, "needsYouReason">,
): PushKind {
  if (open.length > 0) return "question_asked";
  const reason = ticket.needsYouReason;
  if (!reason) return "needs_you";
  if (reason.kind !== "system") return "run_failed";
  if (reason.cause === "questions") return "question_asked";
  if (PR_CAUSES.has(reason.cause)) return "pr_waiting";
  if (FAILED_CAUSES.has(reason.cause)) return "run_failed";
  return "needs_you";
}

/** The project key of a ticket key: "AI-150" gives "AI". */
const projectKeyOf = (ticketKey: string) => ticketKey.slice(0, ticketKey.lastIndexOf("-"));

/** The path a tap opens: the ticket with its chat drawer, as the email's link (AI-647). */
export function ticketPushPath(projectId: string, ticketKey: string): string {
  return `/p/${encodeURIComponent(projectId)}/t/${ticketKey}?chat=1`;
}

/**
 * The push as the device reads it: Declarative Web Push (`web_push: 8030`, as the test push),
 * which Safari shows without the service worker; `sw.js` reads the same fields elsewhere.
 */
export function pushPayloadJson(p: PushPayload): string {
  return JSON.stringify({
    web_push: 8030,
    notification: { title: p.title, body: p.body, navigate: p.link, tag: p.tag, silent: false },
  });
}

/**
 * - `pushed`: at least one device accepted the push (the item's or the "more items" one).
 * - `held`: a cap held it; the device already got the one "More items need you" push.
 * - `skipped`: quiet hours or a turned-off category held it, so the per-item email carries it.
 * - `no_device`: nobody has a device subscribed (or every one had ended).
 * - `failed`: devices are subscribed but every send failed.
 * - `off`: push is not configured.
 */
export type NeedsYouPushOutcome = "pushed" | "held" | "skipped" | "no_device" | "failed" | "off";

export interface NeedsYouPushesDeps {
  sender: PushSender;
  store: PushSubscriptionStore;
  /** The app's public origin, for the tap's link. */
  appUrl: string;
  now?: () => Date;
}

/** What a grouping window's end decided for one owner. */
interface GroupSent {
  outcome: NeedsYouPushOutcome;
  /** The items that counted toward this owner's push (or that a cap held). */
  covered: PushGroupItem[];
}

/** What an item counts as in a group push. */
export interface PushDecision {
  kind: PushKind;
  /** AI-1511: items of one `row` are one inbox row and count once; null: it counts on its own. */
  row: string | null;
}

/** A kept item with its decision. */
type DecidedItem = PushDecision & { item: PushGroupItem };

const itemKey = (i: PushGroupItem) => `${i.item}:${i.projectId}:${i.ticketId}`;

/** Sends Needs-you pushes to every owner's devices, under each owner's settings and caps. */
export class NeedsYouPushes {
  private readonly now: () => Date;

  constructor(private readonly deps: NeedsYouPushesDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Never throws: a push must not break the write that flagged the ticket. */
  async notify(notice: PushNotice): Promise<NeedsYouPushOutcome> {
    if (!this.deps.sender.enabled) return "off";
    try {
      const item = buildPushPayload(notice, this.deps.appUrl);
      const byUid = new Map<string, PushSubscription[]>();
      for (const sub of await this.deps.store.listAll()) {
        byUid.set(sub.uid, [...(byUid.get(sub.uid) ?? []), sub]);
      }
      if (byUid.size === 0) return "no_device";
      const results = await Promise.all(
        [...byUid].map(([uid, subs]) => this.notifyUser(uid, subs, notice, item)),
      );
      // One email address for all owners: a user whose push failed or was skipped outranks
      // one held by a cap, so their item still reaches them by email.
      const outcome = (["pushed", "failed", "skipped", "held"] as const).find((o) =>
        results.includes(o),
      );
      log("INFO", "needs-you push", { key: notice.ticketKey, outcome: outcome ?? "no_device" });
      return outcome ?? "no_device";
    } catch (err) {
      log("ERROR", "needs-you push failed", { key: notice.ticketKey, error: String(err) });
      return "failed";
    }
  }

  /** Whether push is on and at least one device is subscribed. */
  async hasDevice(): Promise<boolean> {
    if (!this.deps.sender.enabled) return false;
    return (await this.deps.store.listAll()).length > 0;
  }

  /**
   * Puts a flagged item in each owner's grouping window. Returns when the earliest window wants
   * its end checked (a new window's end, or now for one whose tick was lost), or the reason no
   * window took it. Throws on a store fault; the caller falls back to email.
   */
  async queue(
    item: PushGroupItem,
  ): Promise<
    { kind: "queued"; checkAt: string | null; full: boolean } | { kind: "no_device" | "off" }
  > {
    if (!this.deps.sender.enabled) return { kind: "off" };
    const uids = new Set((await this.deps.store.listAll()).map((s) => s.uid));
    if (uids.size === 0) return { kind: "no_device" };
    const now = this.now();
    let checkAt: string | null = null;
    let full = false;
    for (const uid of uids) {
      const added = await this.deps.store.updateSendState(uid, (s) =>
        addToGroup(s, uid, item, now),
      );
      if (added.kind === "full") full = true;
      const at =
        added.kind === "opened"
          ? added.endsAt
          : added.kind === "overdue" || (added.kind === "full" && added.overdue)
            ? now.toISOString()
            : null;
      if (at && (checkAt === null || at < checkAt)) checkAt = at;
    }
    log("INFO", "needs-you item queued for push", { key: item.ticketId, checkAt, full });
    return { kind: "queued", checkAt, full };
  }

  /**
   * Ends every owner's grouping window that is due: `decide` names each item's push kind and
   * inbox row now, or null to drop it. Each owner gets one push counting the rows of the items
   * their settings let through.
   * Returns the kept items no owner's device took, for the per-item email, and the earliest
   * window still open. Idempotent: a second call finds the windows empty.
   */
  async flushGroups(
    decide: (item: PushGroupItem) => Promise<PushDecision | null>,
  ): Promise<{ unsent: PushGroupItem[]; nextAt: string | null }> {
    if (!this.deps.sender.enabled) return { unsent: [], nextAt: null };
    const byUid = new Map<string, PushSubscription[]>();
    for (const sub of await this.deps.store.listAll()) {
      byUid.set(sub.uid, [...(byUid.get(sub.uid) ?? []), sub]);
    }
    const decided = new Map<string, Promise<PushDecision | null>>();
    const decisionOf = (i: PushGroupItem) => {
      const key = itemKey(i);
      // A read fault counts the item: better a push too many than a stop Andy never hears of.
      const known =
        decided.get(key) ?? decide(i).catch(() => ({ kind: "needs_you" as const, row: null }));
      decided.set(key, known);
      return known;
    };
    const kept = new Map<string, PushGroupItem>();
    const covered = new Set<string>();
    let nextAt: string | null = null;
    for (const [uid, subs] of byUid) {
      // One owner's fault must not lose the items already taken from their window, nor stop the
      // other owners' windows: taken items no push covered go to the per-item email.
      const taken = await this.takeSafe(uid);
      if (taken.kind === "early" && (nextAt === null || taken.endsAt < nextAt)) {
        nextAt = taken.endsAt;
      }
      if (taken.kind !== "due") continue;
      const items: DecidedItem[] = [];
      for (const item of taken.items) {
        const decision = await decisionOf(item);
        if (decision) items.push({ item, ...decision });
      }
      for (const { item } of items) kept.set(itemKey(item), item);
      const sent = await this.sendGroupSafe(uid, subs, items);
      log("INFO", "needs-you group push", {
        items: taken.items.length,
        kept: items.length,
        counted: sent.covered.length,
        outcome: sent.outcome,
      });
      if (sent.outcome === "pushed" || sent.outcome === "held") {
        for (const i of sent.covered) covered.add(itemKey(i));
      }
    }
    return { unsent: [...kept].filter(([k]) => !covered.has(k)).map(([, i]) => i), nextAt };
  }

  /** Takes the owner's window if due; a store fault takes nothing, so it waits for the next flush. */
  private async takeSafe(uid: string): Promise<GroupTake> {
    try {
      const now = this.now();
      return await this.deps.store.updateSendState(uid, (s) => takeDueGroup(s, uid, now));
    } catch (err) {
      log("ERROR", "needs-you group take failed", { error: String(err) });
      return { kind: "none" };
    }
  }

  /** `sendGroup`, with a fault covering nothing: the taken items go to the per-item email. */
  private async sendGroupSafe(
    uid: string,
    subs: PushSubscription[],
    items: DecidedItem[],
  ): Promise<GroupSent> {
    try {
      return await this.sendGroup(uid, subs, items);
    } catch (err) {
      log("ERROR", "needs-you group push failed: email instead", { error: String(err) });
      return { outcome: "failed", covered: [] };
    }
  }

  /** One owner's grouped push: the items their category toggles and quiet hours let through. */
  private async sendGroup(
    uid: string,
    subs: PushSubscription[],
    items: DecidedItem[],
  ): Promise<GroupSent> {
    const now = this.now();
    const settings = await this.deps.store.getSettings(uid);
    const passed = items.filter((i) => pushGate(i.kind, settings, uid, now) === "allowed");
    if (passed.length === 0) return { outcome: "skipped", covered: [] };
    const allowed = passed.map((i) => i.item);
    const rows = new Set(passed.map((i) => i.row ?? itemKey(i.item))).size;
    const slot = await this.deps.store.updateSendState(uid, (s) => takePushSlot(s, uid, now));
    if (slot.kind === "held") return { outcome: "held", covered: allowed };
    const payload = pushPayloadJson(
      slot.kind === "send"
        ? buildGroupPayload(rows, this.deps.appUrl)
        : buildOverflowPayload(this.deps.appUrl),
    );
    const sends = await Promise.all(subs.map((sub) => this.sendOne(sub, payload, now)));
    if (sends.includes("sent")) return { outcome: "pushed", covered: allowed };
    return { outcome: sends.every((s) => s === "gone") ? "no_device" : "failed", covered: [] };
  }

  private async notifyUser(
    uid: string,
    subs: PushSubscription[],
    notice: PushNotice,
    item: PushPayload,
  ): Promise<NeedsYouPushOutcome> {
    const now = this.now();
    const settings = await this.deps.store.getSettings(uid);
    const gate = pushGate(notice.kind, settings, uid, now);
    if (gate !== "allowed") {
      log("INFO", "needs-you push skipped", { key: notice.ticketKey, gate });
      return "skipped";
    }
    const slot = await this.deps.store.updateSendState(uid, (s) => takePushSlot(s, uid, now));
    if (slot.kind === "held") {
      log("INFO", "needs-you push held", { key: notice.ticketKey, cap: slot.cap });
      return "held";
    }
    const payload = pushPayloadJson(
      slot.kind === "send" ? item : buildOverflowPayload(this.deps.appUrl),
    );
    const sends = await Promise.all(subs.map((sub) => this.sendOne(sub, payload, now)));
    if (sends.includes("sent")) return "pushed";
    return sends.every((s) => s === "gone") ? "no_device" : "failed";
  }

  private async sendOne(
    sub: PushSubscription,
    payload: string,
    now: Date,
  ): Promise<"sent" | "gone" | "failed"> {
    try {
      const r = await this.deps.sender.send(sub, {
        payload,
        urgency: "normal",
        ttlSeconds: NEEDS_YOU_TTL_SECONDS,
      });
      if (r.outcome === "sent") {
        await this.deps.store.save({ ...sub, lastUsedAt: now.toISOString() });
        return "sent";
      }
      if (r.outcome === "gone") {
        await this.deps.store.deleteByEndpoint(sub.endpoint);
        log("INFO", "push subscription ended: deleted", { status: r.status });
        return "gone";
      }
      log("WARNING", "push send failed", { outcome: r.outcome });
      return "failed";
    } catch (err) {
      log("ERROR", "push send failed", { error: String(err) });
      return "failed";
    }
  }
}

/**
 * Whether the per-item email still goes out after an at-once push: not when a device took the
 * push or a cap held it (the "More items need you" push points at the inbox). Quiet hours and a
 * turned-off category drop the push, not the item, so its email goes (`pushGate`).
 */
const emailAfter = (outcome: NeedsYouPushOutcome) => outcome !== "pushed" && outcome !== "held";

/** Autopilot reasons that mean the item is not the owner's to settle now (AI-1363). */
const AUTOPILOT_TAKES: ReadonlySet<AutopilotAskReason> = new Set<AutopilotAskReason>([
  "next_pass",
  "acted_already",
]);

export interface NeedsYouNoticesOptions {
  /** Where a grouping window's end is checked (the email flush path); null: an in-process timer. */
  queue?: NotifyFlushQueue | null;
  /**
   * The flagged ticket's "Why you" reason now (`autopilot-why.ts`), or null while its project's
   * Autopilot is off or the reason can't be read. Absent: no item counts as Autopilot's.
   */
  autopilotReason?: (
    ticket: Ticket,
    open: readonly Question[],
  ) => Promise<AutopilotAskReason | null>;
  now?: () => Date;
}

/**
 * Needs-you notices (AI-793, AI-1363): a ticket that stops all work pushes at once; everything
 * else waits for the grouping window's end, then one count push. The per-item email goes only
 * when no device has push working, or quiet hours or a turned-off category held the push. A
 * merge-only flag, an item Autopilot takes, and a settled one push nothing and send no per-item
 * email: the daily digest carries what is left. Never throws.
 */
export class NeedsYouNotices {
  private readonly now: () => Date;

  constructor(
    private readonly tracker: WorkTracker,
    private readonly push: NeedsYouPushes | null,
    private readonly email: EmailNotifications | null,
    private readonly opts: NeedsYouNoticesOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  /** A ticket started to need the owner (the tracker hook skips the owner's own writes). */
  async ticketNeedsYou(ticket: Ticket): Promise<void> {
    if (this.push && !ticket.archived && isHaltingTicket(ticket)) {
      const outcome = await this.push.notify({
        kind: "blocks_all_work",
        projectKey: projectKeyOf(ticket.key),
        ticketKey: ticket.key,
        path: ticketPushPath(ticket.projectId, ticket.key),
      });
      if (this.email && emailAfter(outcome)) await this.email.ticketNeedsYou(ticket);
      return;
    }
    const queued = await this.queue(ticket, "ticket");
    if (this.email && !queued) await this.email.ticketNeedsYou(ticket);
  }

  /**
   * An epic's drafted tickets wait for the owner (AI-536). Only required questions stop it until
   * he answers; a draft that waits for approval is Autopilot's after its grace period, or the
   * digest's. With no device, the per-item email goes as before.
   */
  async breakdownNeedsYou(
    epic: Pick<Ticket, "projectId" | "id" | "key" | "title" | "archived">,
    waiting: { tickets: number; required: number; optional: number },
  ): Promise<void> {
    const queued =
      waiting.required > 0 ? await this.queue(epic, "breakdown") : await this.deviceSafe();
    if (this.email && !queued) await this.email.breakdownNeedsYou(epic, waiting);
  }

  /**
   * Ends the grouping windows that are due: run on each flush-path call (the email window's
   * flush, the blocker sweep's tick, a window's own tick). Never throws.
   */
  async flushPushes(): Promise<void> {
    if (!this.push) return;
    try {
      const { unsent, nextAt } = await this.push.flushGroups((i) => this.decide(i));
      if (nextAt) await this.schedule(nextAt);
      if (!this.email) return;
      for (const item of unsent) {
        if (item.item !== "ticket") continue;
        const t = await this.tracker.getTicket(item.projectId, item.ticketId);
        if (t) await this.email.ticketNeedsYou(t);
      }
    } catch (err) {
      log("ERROR", "needs-you group push failed", { error: String(err) });
    }
  }

  /**
   * The push kind an item counts as now, or null when it no longer stops work until the owner
   * acts: settled or archived, a merge-only flag (the To merge list and digest carry it), or a
   * flag Autopilot takes on its next pass. A project's hand checks share one row (AI-1511).
   */
  async decide(item: PushGroupItem): Promise<PushDecision | null> {
    const t = await this.tracker.getTicket(item.projectId, item.ticketId);
    if (!t || t.archived) return null;
    const open = await this.tracker.listQuestions({
      projectId: t.projectId,
      ticketId: t.id,
      status: "open",
    });
    const alone = (kind: PushKind): PushDecision => ({ kind, row: null });
    if (item.item === "breakdown") return open.length > 0 ? alone("plan_waiting") : null;
    if (!t.needsAttention) return null;
    if (isHaltingTicket(t)) return alone("blocks_all_work");
    if (open.length === 0 && onlyToMerge(t)) return null;
    const reason = this.opts.autopilotReason ? await this.opts.autopilotReason(t, open) : null;
    if (reason && AUTOPILOT_TAKES.has(reason)) return null;
    const folds = open.length === 0 && isHandCheck(t) && !(await this.holdsUpWork(t));
    return {
      kind: needsYouPushKind(open, t),
      row: folds ? `hand-checks:${t.projectId}` : null,
    };
  }

  /** Whether an open ticket in any project waits for this one, as the inbox's `waitingBehind`. */
  private async holdsUpWork(t: Ticket): Promise<boolean> {
    const projects = await this.tracker.listProjects();
    const blocked = await Promise.all(
      projects.map((p) => this.tracker.listTickets(p.id, { blockedBy: t.key, archived: false })),
    );
    return blocked.flat().some((b) => b.stage !== "done" && b.stage !== "cancelled");
  }

  /** Queues the item for a group push; false when no device has push working (email instead). */
  private async queue(
    t: Pick<Ticket, "projectId" | "id" | "key" | "archived">,
    item: PushGroupItem["item"],
  ): Promise<boolean> {
    if (!this.push || t.archived) return false;
    try {
      const r = await this.push.queue({ projectId: t.projectId, ticketId: t.id, item });
      if (r.kind !== "queued") return false;
      if (r.checkAt) await this.schedule(r.checkAt);
      // A full window did not take the item: its count push won't cover it, so email it.
      return !r.full;
    } catch (err) {
      log("ERROR", "needs-you push not queued: email instead", { key: t.key, error: String(err) });
      return false;
    }
  }

  /** Whether a device has push working; a store fault counts as none, so the email goes. */
  private async deviceSafe(): Promise<boolean> {
    try {
      return this.push ? await this.push.hasDevice() : false;
    } catch {
      return false;
    }
  }

  /**
   * Queues the window's check. If the queue refuses, an in-process timer tries instead (best
   * effort), and the next flagged item after the window's end, or the blocker sweep's 15-minute
   * tick, takes it regardless.
   */
  private async schedule(at: string): Promise<void> {
    if (this.opts.queue) {
      try {
        return await this.opts.queue.schedule(at);
      } catch (err) {
        log("ERROR", "push window check not queued: timer instead", { at, error: String(err) });
      }
    }
    const ms = Math.max(0, Date.parse(at) - this.now().getTime());
    setTimeout(() => void this.flushPushes(), ms).unref();
  }
}
