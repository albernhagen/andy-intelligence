import type {
  NeedsYouCause,
  PushSender,
  PushSubscription,
  PushSubscriptionStore,
  Question,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import type { EmailNotifications } from "./notify-email";
import {
  buildOverflowPayload,
  buildPushPayload,
  pushGate,
  takePushSlot,
  type PushKind,
  type PushNotice,
  type PushPayload,
} from "./notify-push";

/**
 * Needs-you pushes (AI-792 slice 2, AI-793, ADR-0052). When a ticket or an epic's breakdown starts
 * to need the owner, each signed-in owner's devices get a push built only from keys and a fixed
 * phrase (`buildPushPayload`), under their quiet hours, category toggles and the hourly and daily
 * caps. The per-item email is the fallback: it goes out only when no device has push working.
 * Every project's tickets come through the same tracker hook, so managed projects get it too.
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

/** Sends one Needs-you push to every owner's devices, under each owner's settings and caps. */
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
 * Whether the per-item email still goes out after this push outcome: not when a device took
 * the push or a cap held it (the "More items need you" push points at the inbox). Quiet hours
 * and a turned-off category drop the push, not the item, so its email goes (`pushGate`).
 */
const emailAfter = (outcome: NeedsYouPushOutcome) => outcome !== "pushed" && outcome !== "held";

/**
 * Needs-you notices: push first, the per-item email only when no device has push working
 * (AI-793). The daily digest is separate and unchanged. Never throws.
 */
export class NeedsYouNotices {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly push: NeedsYouPushes | null,
    private readonly email: EmailNotifications | null,
  ) {}

  /** A ticket started to need the owner (the tracker hook skips the owner's own writes). */
  async ticketNeedsYou(ticket: Ticket): Promise<void> {
    const outcome = await this.pushTicket(ticket);
    if (this.email && emailAfter(outcome)) await this.email.ticketNeedsYou(ticket);
  }

  /** An epic's drafted tickets wait for the owner (AI-536): a plan-waiting push to the epic. */
  async breakdownNeedsYou(
    epic: Pick<Ticket, "projectId" | "id" | "key" | "title" | "archived">,
    waiting: { tickets: number; required: number; optional: number },
  ): Promise<void> {
    const outcome =
      this.push && !epic.archived
        ? await this.push.notify({
            kind: "plan_waiting",
            projectKey: projectKeyOf(epic.key),
            ticketKey: epic.key,
            path: ticketPushPath(epic.projectId, epic.key),
          })
        : "off";
    if (this.email && emailAfter(outcome)) await this.email.breakdownNeedsYou(epic, waiting);
  }

  private async pushTicket(ticket: Ticket): Promise<NeedsYouPushOutcome> {
    if (!this.push || ticket.archived) return "off";
    let open: Question[] = [];
    try {
      open = await this.tracker.listQuestions({
        projectId: ticket.projectId,
        ticketId: ticket.id,
        status: "open",
      });
    } catch (err) {
      log("WARNING", "questions not read: push kind from the reason", {
        key: ticket.key,
        error: String(err),
      });
    }
    return this.push.notify({
      kind: needsYouPushKind(open, ticket),
      projectKey: projectKeyOf(ticket.key),
      ticketKey: ticket.key,
      path: ticketPushPath(ticket.projectId, ticket.key),
    });
  }
}
