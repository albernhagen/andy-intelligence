import {
  RELEASE_NOTE_LIST_MAX,
  type ReleaseNote,
  type ReleaseNoteStore,
  type Run,
  type SystemReviewRun,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { carryDecisions } from "./system-review-decisions";
import type { WeeklyReviewKind } from "./weekly-reviews";

/**
 * Weekly merged-PR audit (AI-1068): each week a read-only agent task reads a few of the project's
 * merged PRs against their tickets; each finding becomes a ticket in Ideas that names the merged
 * ticket (`WeeklyReviewService.applyRun`). One more weekly review type, run by the same pass, so
 * the same caps hold: `WEEKLY_REVIEW_STARTS_PER_WEEK`, `WEEKLY_REVIEW_STARTS_PER_PASS`,
 * `WEEKLY_REVIEW_RUN`.
 *
 * The sample: at most `MERGED_PR_AUDIT_SAMPLE_MAX` of the PRs merged in the last 7 days that are
 * linked to a ticket, read from the release notes (one note per merged PR). Uniformly at random
 * until a per-PR Attention score exists (AI-1016), which will weight it. No merged PR linked to a
 * ticket: not applicable, so no task starts and nothing is spent.
 */

/** Merged PRs one audit reads (ADR-0191: bounded automatic spend). */
export const MERGED_PR_AUDIT_SAMPLE_MAX = 3;
/** The window the sample is drawn from: the last week. */
export const MERGED_PR_AUDIT_WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;

/** Caps on what one sampled PR carries into the prompt (ADR-0028: ticket text is untrusted). */
export const MERGED_PR_AUDIT_LIMITS = {
  criteria: 20,
  criterion: 500,
  body: 2000,
  scope: 20,
  scopeItem: 200,
  note: 1000,
} as const;

/** What the audit reads about one merged PR. */
export interface AuditedPr {
  prNumber: number;
  prUrl: string;
  prTitle: string;
  mergedAt: string;
  /** The release note's lines; null when the PR had none. */
  whatChanged: string | null;
  howItWorks: string | null;
  ticket: {
    key: string;
    title: string;
    body: string;
    acceptanceCriteria: string[];
    outOfScope: string[];
    touches: string[];
  } | null;
  /** Set when `ticket` is null: the linked ticket couldn't be read. */
  ticketKey: string;
}

/**
 * `count` items of `xs` chosen uniformly at random, without repeats (a partial Fisher-Yates
 * shuffle). `random` returns [0, 1), as `Math.random`. Pure given `random`.
 */
export function sampleUniform<T>(xs: readonly T[], count: number, random: () => number): T[] {
  const pool = xs.slice();
  const n = Math.min(Math.max(count, 0), pool.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j] as T, pool[i] as T];
  }
  return pool.slice(0, n);
}

const cap = (s: string, max: number) => s.slice(0, max);
const capList = (xs: readonly string[], n: number, max: number) =>
  xs.slice(0, n).map((x) => cap(x, max));

/** One sampled PR as the prompt carries it. Pure. */
export function auditedPr(
  note: Pick<
    ReleaseNote,
    "prNumber" | "prUrl" | "prTitle" | "mergedAt" | "whatChanged" | "howItWorks"
  > & { ticketKey: string },
  ticket: Ticket | null,
): AuditedPr {
  const L = MERGED_PR_AUDIT_LIMITS;
  return {
    prNumber: note.prNumber,
    prUrl: note.prUrl,
    prTitle: note.prTitle,
    mergedAt: note.mergedAt,
    whatChanged: note.whatChanged ? cap(note.whatChanged, L.note) : null,
    howItWorks: note.howItWorks ? cap(note.howItWorks, L.note) : null,
    ticketKey: note.ticketKey,
    ticket: ticket
      ? {
          key: ticket.key,
          title: cap(ticket.title, 200),
          body: cap(ticket.body, L.body),
          acceptanceCriteria: capList(ticket.acceptanceCriteria, L.criteria, L.criterion),
          outOfScope: capList(ticket.outOfScope, L.scope, L.scopeItem),
          touches: capList(ticket.touches, L.scope, L.scopeItem),
        }
      : null,
  };
}

/**
 * The data a weekly review task was given: its prompt's `<review-data>` block (the prompt escapes
 * `<` in the block, so review or ticket text can't close it). Null when the prompt is missing or
 * unreadable. Pure.
 */
export function reviewDataOf(prompt: string | null): Record<string, unknown> | null {
  const block = prompt?.split("<review-data>\n")[1]?.split("\n</review-data>")[0];
  if (!block) return null;
  try {
    const data: unknown = JSON.parse(block);
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The ticket keys an audit task was given: `context.prs[].ticketKey` in its prompt's
 * `<review-data>` block. A finding may name only one of these. Empty when the prompt is missing,
 * unreadable or was trimmed without its context. Pure.
 */
export function sampledTicketKeys(prompt: string | null): Set<string> {
  const context = reviewDataOf(prompt)?.context as { prs?: unknown } | null | undefined;
  const prs = context?.prs;
  if (!Array.isArray(prs)) return new Set();
  return new Set(
    prs
      .map((p) => (p as { ticketKey?: unknown } | null)?.ticketKey)
      .filter((k): k is string => typeof k === "string"),
  );
}

/**
 * An audit result before it is stored (`WeeklyReviewService.applyRun`). Pure.
 * - `auditedTicket` is kept only when it names a ticket the task was given (its prompt's sample);
 *   any other key is dropped, so that finding stays open for Andy instead of being filed.
 * - A replayed report of the same task keeps the tickets its findings already became.
 * - A finding with the same merged ticket and title as one an earlier audit run already ticketed
 *   points at that ticket instead of filing a second one.
 * `history` is the project's stored review runs (any type; only weekly audits count).
 */
export function scopeAuditRun(
  built: SystemReviewRun,
  run: Pick<Run, "id" | "prompt">,
  history: readonly SystemReviewRun[],
): SystemReviewRun {
  const sample = sampledTicketKeys(run.prompt);
  const scoped: SystemReviewRun = {
    ...built,
    findings: built.findings.map((f) => {
      if (!f.auditedTicket || sample.has(f.auditedTicket)) return f;
      const { auditedTicket: _outside, ...rest } = f;
      return rest;
    }),
  };
  const audits = history.filter((r) => r.type === "audit" && r.source.kind === "weekly_review");
  const prior = audits.find((r) => r.id === built.id) ?? null;
  const sameTask = prior?.source.kind === "weekly_review" && prior.source.runId === run.id;
  const carried = sameTask ? carryDecisions(scoped, prior) : scoped;
  const problem = (ticket: string, title: string) => `${ticket}\n${title.toLowerCase()}`;
  const filed = new Map<string, SystemReviewRun["findings"][number]>();
  for (const r of audits) {
    for (const f of r.findings) {
      if (f.status === "ticketed" && f.ticketKey && f.auditedTicket) {
        filed.set(problem(f.auditedTicket, f.title), f);
      }
    }
  }
  return {
    ...carried,
    findings: carried.findings.map((f) => {
      const earlier =
        f.status === "open" && f.auditedTicket
          ? filed.get(problem(f.auditedTicket, f.title))
          : undefined;
      return earlier
        ? {
            ...f,
            status: "ticketed",
            ticketKey: earlier.ticketKey,
            reason: earlier.reason,
            decidedAt: earlier.decidedAt,
          }
        : f;
    }),
  };
}

export const NO_MERGED_PRS_REASON = "no PR merged in the past week; it audits the next one";
export const NO_LINKED_PRS_REASON =
  "no PR merged in the past week was linked to a ticket; it audits the next one that is";

/**
 * The audit type's part of the weekly reviews: one capped release-note read, then one ticket read
 * per sampled PR. A failed note read throws, so the pass logs it and tries again on its next run
 * (no week is recorded). `random` is a test seam (default `Math.random`).
 */
export function mergedPrAuditKind(deps: {
  notes: Pick<ReleaseNoteStore, "listForProject"> | null;
  tickets: Pick<WorkTracker, "getTicketByKey">;
  now: () => Date;
  random?: () => number;
}): WeeklyReviewKind {
  return {
    async prepare({ project }) {
      if (!deps.notes) {
        return { applicable: false, reason: "merged PRs aren't recorded for this project" };
      }
      const now = deps.now();
      const window = {
        from: new Date(now.getTime() - MERGED_PR_AUDIT_WINDOW_DAYS * DAY_MS).toISOString(),
        to: now.toISOString(),
      };
      const notes = await deps.notes.listForProject(project.id, {
        since: window.from,
        until: window.to,
        limit: RELEASE_NOTE_LIST_MAX,
      });
      if (notes.length === 0) return { applicable: false, reason: NO_MERGED_PRS_REASON };
      const linked = notes.filter(
        (n): n is ReleaseNote & { ticketKey: string } => n.ticketKey !== null,
      );
      if (linked.length === 0) return { applicable: false, reason: NO_LINKED_PRS_REASON };
      // AI-1016 (per-PR Attention score) will weight this sample; uniform until then.
      const sample = sampleUniform(linked, MERGED_PR_AUDIT_SAMPLE_MAX, deps.random ?? Math.random);
      const prs: AuditedPr[] = [];
      for (const note of sample) {
        const ticket = await deps.tickets.getTicketByKey(project.id, note.ticketKey);
        prs.push(auditedPr(note, ticket));
      }
      return {
        applicable: true,
        context: {
          window,
          mergedLinked: linked.length,
          mergedTotal: notes.length,
          prs,
        },
      };
    },
  };
}
