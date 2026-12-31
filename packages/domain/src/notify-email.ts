import {
  NOTIFY_PENDING_MAX,
  type EmailNotifyState,
  type EventActor,
  type Notice,
  type Notifier,
  type NotifyFlushQueue,
  type NotifyLedger,
  type PendingNotice,
  type Question,
  type Ticket,
  type TicketChange,
  type WorkTracker,
} from "@andy/contracts";
import { isHaltingTicket } from "./critical-blockers";
import { isOwner, requireCan } from "./permissions";
import { adviceLine, needsYouAdvice, type NeedsYouAdvice } from "./needs-you-reason";
import type { AdviceTicket } from "./needs-you-held";

/**
 * Email for the Needs-you inbox (AI-77, ADR-0060). When a ticket starts to need Andy, it waits
 * in a batching window; when the window ends, everything in it goes out as one plain-text email
 * through the `Notifier` port. Caps (ADR-0028) bound the spend and the noise.
 */

/** Emails a UTC day, the one "more waiting" email excluded (ADR-0028). */
export const EMAIL_DAILY_CAP = 20;
/** Items that start to need Andy within this window go out in one email (ADR-0028). */
export const EMAIL_BATCH_WINDOW_MS = 10 * 60_000;
/** Longest question line or title an email quotes; agent text, so capped. */
const LINE_MAX = 200;

const log = (severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) =>
  console.log(JSON.stringify({ severity, message, component: "notify-email", ...fields }));

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

const fresh = (now: Date): EmailNotifyState => ({
  day: utcDay(now),
  sent: 0,
  overflowSent: false,
  pending: [],
  pendingExtra: 0,
  windowEndsAt: null,
});

/** A new UTC day resets the count; the open window carries over. */
function rollDay(state: EmailNotifyState | null, now: Date): EmailNotifyState {
  if (!state) return fresh(now);
  if (state.day === utcDay(now)) return state;
  return { ...state, day: utcDay(now), sent: 0, overflowSent: false };
}

export type AddOutcome =
  | { kind: "opened"; flushAt: string }
  | { kind: "queued" }
  | { kind: "duplicate" }
  | { kind: "over_cap" }
  /** The window ended and nobody flushed it (a lost flush): flush now. */
  | { kind: "overdue" };

/** Puts an item in the window, opening one if none is open. Pure: runs inside a transaction. */
export function addPending(
  state: EmailNotifyState | null,
  item: PendingNotice,
  now: Date,
): { state: EmailNotifyState; result: AddOutcome } {
  const s = rollDay(state, now);
  if (s.overflowSent) return { state: s, result: { kind: "over_cap" } };
  // A window whose flush never came (queue down, lost task) goes out on the next item.
  const overdue = s.windowEndsAt !== null && Date.parse(s.windowEndsAt) <= now.getTime();
  const known = s.pending.some(
    (p) => p.projectId === item.projectId && p.ticketId === item.ticketId,
  );
  if (known) return { state: s, result: overdue ? { kind: "overdue" } : { kind: "duplicate" } };
  const full = s.pending.length >= NOTIFY_PENDING_MAX;
  const next: EmailNotifyState = {
    ...s,
    pending: full ? s.pending : [...s.pending, item],
    pendingExtra: full ? s.pendingExtra + 1 : s.pendingExtra,
  };
  if (s.windowEndsAt === null) {
    const flushAt = new Date(now.getTime() + EMAIL_BATCH_WINDOW_MS).toISOString();
    return { state: { ...next, windowEndsAt: flushAt }, result: { kind: "opened", flushAt } };
  }
  return { state: next, result: overdue ? { kind: "overdue" } : { kind: "queued" } };
}

export type Batch =
  | { kind: "items"; items: PendingNotice[]; extra: number }
  /** The cap is reached: one email saying more is waiting, then nothing until the next day. */
  | { kind: "more_waiting"; count: number }
  | { kind: "dropped"; count: number };

export type TakeOutcome = { kind: "none" } | { kind: "early" } | { kind: "batch"; batch: Batch };

/** Empties the window if it has ended, deciding under the caps what goes out. Pure. */
export function takeDue(
  state: EmailNotifyState | null,
  now: Date,
): { state: EmailNotifyState; result: TakeOutcome } {
  const s = rollDay(state, now);
  if (s.windowEndsAt === null) return { state: s, result: { kind: "none" } };
  if (Date.parse(s.windowEndsAt) > now.getTime()) return { state: s, result: { kind: "early" } };
  const emptied = { ...s, pending: [], pendingExtra: 0, windowEndsAt: null };
  const count = s.pending.length + s.pendingExtra;
  if (count === 0) return { state: emptied, result: { kind: "none" } };
  if (s.sent < EMAIL_DAILY_CAP) {
    const batch: Batch = { kind: "items", items: s.pending, extra: s.pendingExtra };
    return { state: { ...emptied, sent: s.sent + 1 }, result: { kind: "batch", batch } };
  }
  if (!s.overflowSent) {
    const batch: Batch = { kind: "more_waiting", count };
    return { state: { ...emptied, overflowSent: true }, result: { kind: "batch", batch } };
  }
  return { state: emptied, result: { kind: "batch", batch: { kind: "dropped", count } } };
}

/** Dots an email client reads as a domain's dot: ASCII, ideographic, fullwidth, halfwidth. */
const DOTS = /[.\u3002\uff0e\uff61]/g;
/** A host-like token: labels of letters, digits or hyphens, ending in a letter label (any script). */
const HOST =
  /(?<![\p{L}\p{N}-])(?:[\p{L}\p{N}-]+[.\u3002\uff0e\uff61])+\p{L}{2,}(?![\p{L}\p{N}-])/gu;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;

/**
 * Agent-written text made safe for a plain-text body: one line (no forged headers or extra
 * lines), no control characters, no links (the email's only link is the one we write), capped.
 * Scheme, `www.` and `mailto:` links are removed; bare hosts (`evil.example/login`, `README.md`,
 * an IP) are defanged to `evil[.]example/login`, so no client auto-links them but they still read.
 */
export function plainLine(text: string, max = LINE_MAX): string {
  const defang = (host: string) => host.replace(DOTS, "[.]");
  const line = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S*/gi, "[link removed]")
    .replace(HOST, defang)
    .replace(IPV4, defang)
    .replace(/\s+/g, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The email for a batch. The subject holds no agent text: counts and fixed words only. */
export function composeEmail(batch: Batch, appUrl: string): Notice | null {
  if (batch.kind === "dropped") return null;
  if (batch.kind === "more_waiting") {
    return {
      title: "andy-intelligence: more items need you",
      body: [
        `${batch.count} more item${batch.count === 1 ? "" : "s"} need you.`,
        `That is past today's ${EMAIL_DAILY_CAP} emails, so no more email until tomorrow (UTC).`,
        "",
        `Inbox: ${appUrl}/all/inbox`,
      ].join("\n"),
      urgency: "normal",
      link: `${appUrl}/all/inbox`,
    };
  }
  const total = batch.items.length + batch.extra;
  const lines = batch.items.flatMap((item) => [
    `${item.key}: ${plainLine(item.title)}`,
    `  ${plainLine(item.line)}`,
    `  ${item.link}`,
    "",
  ]);
  if (batch.extra > 0) lines.push(`…and ${batch.extra} more.`, "");
  lines.push(`Inbox: ${appUrl}/all/inbox`);
  const only = batch.items.length === 1 && batch.extra === 0 ? batch.items[0] : null;
  return {
    title: only
      ? `andy-intelligence: ${only.key} needs you`
      : `andy-intelligence: ${total} items need you`,
    body: lines.join("\n"),
    urgency: "normal",
    link: only ? only.link : `${appUrl}/all/inbox`,
  };
}

/**
 * The line an email and the daily digest show for a ticket: its first open question, or why it
 * waits and the next step. A system flag's own note leads when it says more than the headline
 * (AI-1379: "A step the build of AI-1336 left for you: run the guided deploy…", not "A step for
 * you"); a held question names itself and its recommendation.
 */
export function needsYouLine(open: readonly Question[], ticket?: AdviceTicket): string {
  const first = open[0];
  // ADR-0177: a failed task's own reason and the next step, when that is why it waits.
  const advice = first || !ticket ? null : needsYouAdvice(ticket);
  if (advice) return plainLine(`${sentence(flagLine(advice))} ${advice.nextStep}`, LINE_LONG);
  if (!first) return "Waiting for you: open the ticket to see why.";
  // The question line is `text`, also under AI-73's question format.
  const text = first.text;
  const more =
    open.length > 1 ? ` (+${open.length - 1} more question${open.length > 2 ? "s" : ""})` : "";
  return `Question: ${plainLine(text)}${more}`;
}

/** The longest ask line an email or digest shows (AI-1379: room for a note and its step). */
export const LINE_LONG = 500;

/** Why a flag waits, in its most specific words. */
function flagLine(advice: NeedsYouAdvice): string {
  const held = advice.held[0];
  if (held && advice.heldOnly) {
    const more = advice.held.length > 1 ? ` (+${advice.held.length - 1} more)` : "";
    return `Held question: ${held.question}${more} Recommended: ${held.recommendation}`;
  }
  const note = advice.kind === "system" ? advice.reason.trim() : "";
  if (!note || sameWords(note, advice.headline)) return adviceLine(advice);
  return note;
}

/** Whether two lines say the same, ignoring case, punctuation and spacing. */
const sameWords = (a: string, b: string) => {
  const words = (t: string) =>
    t
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  return words(a) === words(b);
};

/** `text` ending in exactly one full stop (or its own ? or !), never "failed.." */
function sentence(text: string): string {
  const t = text.trim().replace(/\.+$/, "");
  return /[?!…]$/.test(t) ? t : `${t}.`;
}

/**
 * The email line for a waiting breakdown (AI-536, AI-473: the reason and the action): "6 tickets
 * drafted. Answer 2 required questions (1 optional); the last required answer redrafts it."
 */
export function breakdownLine(w: { tickets: number; required: number; optional: number }): string {
  const drafted = `${w.tickets} ${w.tickets === 1 ? "ticket" : "tickets"} drafted.`;
  const optional = w.optional
    ? ` ${w.optional} optional ${w.optional === 1 ? "question keeps" : "questions keep"} Claude's recommendation unless you answer.`
    : "";
  if (w.required > 0) {
    return `${drafted} Answer ${w.required} required ${w.required === 1 ? "question" : "questions"}; the last one redrafts it on its own.${optional}`;
  }
  return `${drafted} Approve it or send it back.${optional}`;
}

export type FlushOutcome = "none" | "early" | "sent" | "more_waiting" | "dropped" | "failed";

export interface EmailNotificationsDeps {
  tracker: WorkTracker;
  ledger: NotifyLedger;
  notifier: Notifier;
  /** Where the window's flush is delivered; null: an in-process timer (local dev). */
  flushQueue: NotifyFlushQueue | null;
  /** The app's public origin, for links. */
  appUrl: string;
  now?: () => Date;
}

/** The email notifier's rules: what goes in a window, when it flushes, what the caps allow. */
export class EmailNotifications {
  private readonly now: () => Date;

  constructor(private readonly deps: EmailNotificationsDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** A ticket started to need Andy. Never throws: email must not break the write that flagged it. */
  async ticketNeedsYou(ticket: Ticket): Promise<void> {
    try {
      const project = await this.deps.tracker.getProject(ticket.projectId);
      if (!project?.emailNotifications || ticket.archived) return;
      const open = await this.deps.tracker.listQuestions({
        projectId: ticket.projectId,
        ticketId: ticket.id,
        status: "open",
      });
      const item: PendingNotice = {
        projectId: ticket.projectId,
        ticketId: ticket.id,
        key: ticket.key,
        title: plainLine(ticket.title, 300),
        line: needsYouLine(open, ticket),
        // AI-647: the link opens the chat drawer on the ticket (`chat=1`); nothing sends.
        link: `${this.deps.appUrl}/p/${encodeURIComponent(ticket.projectId)}/t/${ticket.key}?chat=1`,
      };
      const now = this.now();
      const outcome = await this.deps.ledger.update((s) => addPending(s, item, now));
      log("INFO", "needs-you item queued for email", { key: ticket.key, outcome: outcome.kind });
      if (outcome.kind === "opened") await this.scheduleFlushOrTimer(outcome.flushAt);
      // AI-1083: the send must not hold up the ticket write that called this (often a user's
      // move), as for epics below: an overdue batch goes to the flush queue to send now.
      if (outcome.kind === "overdue") await this.scheduleFlushOrTimer(now.toISOString());
    } catch (err) {
      log("ERROR", "email notification failed", { key: ticket.key, error: String(err) });
    }
  }

  /**
   * An epic's drafted tickets wait for Andy (AI-536): its questions to answer, or the draft to
   * approve. One item per epic, linked to the epic's Breakdown section. Never throws, like
   * `ticketNeedsYou`. Andy may have started the draft and left while it ran, so his own drafts
   * are emailed too; the batching window keeps it to one email.
   */
  async breakdownNeedsYou(
    epic: Pick<Ticket, "projectId" | "id" | "key" | "title" | "archived">,
    waiting: { tickets: number; required: number; optional: number },
  ): Promise<void> {
    try {
      const project = await this.deps.tracker.getProject(epic.projectId);
      if (!project?.emailNotifications || epic.archived) return;
      const item: PendingNotice = {
        projectId: epic.projectId,
        ticketId: epic.id,
        key: epic.key,
        title: plainLine(epic.title, 300),
        line: breakdownLine(waiting),
        link: `${this.deps.appUrl}/p/${encodeURIComponent(epic.projectId)}/t/${epic.key}?chat=1#breakdown`,
      };
      const now = this.now();
      const outcome = await this.deps.ledger.update((s) => addPending(s, item, now));
      log("INFO", "needs-you item queued for email", { key: epic.key, outcome: outcome.kind });
      if (outcome.kind === "opened") await this.scheduleFlushOrTimer(outcome.flushAt);
      // The send must not hold up the breakdown write that called this, nor die with its
      // request: an overdue batch goes to the flush queue (a durable task) to send now.
      if (outcome.kind === "overdue") await this.scheduleFlushOrTimer(now.toISOString());
    } catch (err) {
      log("ERROR", "email notification failed", { key: epic.key, error: String(err) });
    }
  }

  /** Sends the window's batch if it has ended. Idempotent: a second call finds it empty. */
  async flush(): Promise<FlushOutcome> {
    const now = this.now();
    const taken = await this.deps.ledger.update((s) => takeDue(s, now));
    if (taken.kind !== "batch") return taken.kind;
    const { batch } = taken;
    const notice = composeEmail(batch, this.deps.appUrl);
    if (!notice) {
      log("WARNING", "email cap reached: items not emailed", {
        count: batch.kind === "dropped" ? batch.count : 0,
      });
      return "dropped";
    }
    try {
      await this.deps.notifier.notify(notice);
    } catch (err) {
      // Not retried: the items stay in the Needs-you inbox, only the email is lost.
      const keys = batch.kind === "items" ? batch.items.map((i) => i.key) : [];
      log("ERROR", "email send failed", { keys, error: String(err) });
      if (batch.kind === "items") await this.release(now);
      return "failed";
    }
    log("INFO", "email sent", {
      kind: batch.kind,
      count: batch.kind === "items" ? batch.items.length + batch.extra : batch.count,
    });
    return batch.kind === "items" ? "sent" : "more_waiting";
  }

  /**
   * A test email: the settings page's Send test and MCP `test_email` (AI-289). Owner only
   * (`send_test_email`). A slot of the daily cap is held while it sends and given back if the
   * provider refuses (bad key, unverified domain), so only a sent test counts.
   */
  async sendTest(
    by: EventActor,
  ): Promise<{ result: "sent" } | { result: "cap_reached" } | { result: "failed"; error: string }> {
    requireCan(by, "send_test_email", null);
    const now = this.now();
    const allowed = await this.deps.ledger.update((state) => {
      const s = rollDay(state, now);
      if (s.sent >= EMAIL_DAILY_CAP) return { state: s, result: false };
      return { state: { ...s, sent: s.sent + 1 }, result: true };
    });
    if (!allowed) return { result: "cap_reached" };
    try {
      await this.deps.notifier.notify({
        title: "andy-intelligence: test email",
        body: `Email notifications work. Needs-you items will arrive like this.\n\nInbox: ${this.deps.appUrl}/all/inbox`,
        urgency: "low",
        link: `${this.deps.appUrl}/all/inbox`,
      });
    } catch (err) {
      await this.release(now);
      log("ERROR", "test email failed", { error: String(err) });
      return { result: "failed", error: String(err instanceof Error ? err.message : err) };
    }
    log("INFO", "test email sent");
    return { result: "sent" };
  }

  /** Gives back a slot taken today for a send that failed. */
  private async release(at: Date): Promise<void> {
    await this.deps.ledger.update((state) => {
      const s = rollDay(state, this.now());
      const sameDay = s.day === utcDay(at);
      return { state: sameDay ? { ...s, sent: Math.max(0, s.sent - 1) } : s, result: null };
    });
  }

  /**
   * How long until the open window ends, in ms; null when none is open. AI-901: a call that came
   * long before it (a blocker sweep's tick) is not the window's own, which is queued already.
   */
  async msUntilWindowEnd(): Promise<number | null> {
    const state = await this.deps.ledger.get();
    if (!state?.windowEndsAt) return null;
    return Date.parse(state.windowEndsAt) - this.now().getTime();
  }

  /** Today's count, for the settings page. */
  async sentToday(): Promise<number> {
    const state = await this.deps.ledger.get();
    return state && state.day === utcDay(this.now()) ? state.sent : 0;
  }

  /**
   * Queues the window's flush. If the queue refuses, an in-process timer tries instead (best
   * effort: Cloud Run may throttle or stop the instance), and the next item after the window's
   * end flushes it regardless (`overdue`), so a lost flush delays email but never stalls it.
   */
  private async scheduleFlushOrTimer(at: string): Promise<void> {
    if (this.deps.flushQueue) {
      try {
        return await this.deps.flushQueue.schedule(at);
      } catch (err) {
        log("ERROR", "email flush not queued: timer instead; the next item flushes it too", {
          at,
          error: String(err),
        });
      }
    }
    const ms = Math.max(0, Date.parse(at) - this.now().getTime());
    setTimeout(() => void this.flush().catch(() => {}), ms).unref();
  }
}

/**
 * The WorkTracker with one change: when `updateTicket` turns `needsAttention` on, `onNeedsYou`
 * gets the ticket (AI-1460: also when a flagged ticket starts to block all work). Every Needs-you path (refine questions, plan approval, sync conflicts, held
 * tickets) flags through `updateTicket`, so this one hook sees them all. Andy's own writes are
 * skipped: he knows already. A Proxy forwards the other methods unchanged.
 */
export function notifyOnNeedsYou(
  tracker: WorkTracker,
  onNeedsYou: (ticket: Ticket) => Promise<void>,
): WorkTracker {
  const updateTicket: WorkTracker["updateTicket"] = async (
    projectId: string,
    ticketId: string,
    change: TicketChange,
    actor: EventActor,
  ) => {
    const fields = change.fields;
    const flags = (fields?.needsAttention === true || !!fields?.title) && !isOwner(actor);
    const before = flags ? await tracker.getTicket(projectId, ticketId) : null;
    const after = await tracker.updateTicket(projectId, ticketId, change, actor);
    const news =
      before && (!before.needsAttention || (!isHaltingTicket(before) && isHaltingTicket(after)));
    if (news && after.needsAttention) await onNeedsYou(after);
    return after;
  };
  return new Proxy(tracker, {
    get(target, prop, receiver) {
      if (prop === "updateTicket") return updateTicket;
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
