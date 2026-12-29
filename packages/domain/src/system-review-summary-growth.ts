import {
  SYSTEM_REVIEW_SUMMARY_LIMITS,
  type ReleaseNote,
  type SpendLedger,
  type SystemReviewSummary,
  type SystemReviewSummaryCost,
  type SystemReviewSummaryGrowth,
  type SystemReviewSummaryOutput,
} from "@andy/contracts";
import { whatChangedOf } from "./release-notes";
import { formatMicroUsd } from "./spend-settings";

/**
 * The weekly summary's product and architecture lines and its cost (AI-1361): the week's merges
 * as turn data with `N1`… refs, the refs resolved to the week's PRs (never the model's links), the
 * project's model spend from the ledger, and the plain lines the daily digest and MCP show.
 */

const SL = SYSTEM_REVIEW_SUMMARY_LIMITS;
const DAY_MS = 86_400_000;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A merge the turn may name in a growth line, by its `ref`. */
export type NoteRef = Pick<ReleaseNote, "prNumber" | "prUrl" | "ticketKey">;

/**
 * The week's merges as turn data (AI-1361): newest first, at most `notesIn`, each with a ref
 * (`N1`…), its group from What changed (product, tech, both or other: code with no section) and
 * its release-note text cut short. Pure.
 */
export function summaryNotes(notes: readonly ReleaseNote[]): {
  data: Record<string, unknown>[];
  refs: Map<string, NoteRef>;
} {
  const kept = notes.slice(0, SL.notesIn);
  const changed = whatChangedOf(kept);
  const product = new Set(changed.product.map((e) => e.prNumber));
  const tech = new Set(changed.tech.map((e) => e.prNumber));
  const refs = new Map<string, NoteRef>();
  const data = kept.map((n, i) => {
    const ref = `N${i + 1}`;
    refs.set(ref, { prNumber: n.prNumber, prUrl: n.prUrl, ticketKey: n.ticketKey });
    const p = product.has(n.prNumber);
    const t = tech.has(n.prNumber);
    return {
      ref,
      group: p && t ? "both" : p ? "product" : t ? "tech" : "other",
      ticket: n.ticketKey,
      title: cut(n.prTitle, 160),
      whatChanged: n.whatChanged ? cut(n.whatChanged, SL.noteTextIn) : null,
      howItWorks: n.howItWorks ? cut(n.howItWorks, SL.noteTextIn) : null,
    };
  });
  return { data, refs };
}

/** Sums the project's daily model spend from Monday to `now` (UTC): one total per day. */
export async function weekCost(
  spend: Pick<SpendLedger, "totals">,
  projectId: string,
  week: string,
  now: Date,
): Promise<SystemReviewSummaryCost> {
  const start = Date.parse(`${week}T00:00:00.000Z`);
  const days: string[] = [];
  for (let t = start; t <= now.getTime() && days.length < 7; t += DAY_MS) {
    days.push(new Date(t).toISOString());
  }
  const totals = await Promise.all(days.map((d) => spend.totals({ projectId }, d)));
  const latest = await spend.totals({ projectId }, now.toISOString());
  return {
    weekMicroUsd: totals.reduce((sum, t) => sum + t.dayMicroUsd, 0),
    month: latest.month,
    monthMicroUsd: latest.monthMicroUsd,
  };
}

/** Whole cents; a spend under a cent reads "under $0.01", never "$0.00". */
const usd = (micro: number) =>
  micro > 0 && micro < 10_000 ? "under $0.01" : formatMicroUsd(micro);

/** The summary's cost as one plain line, or null when it has none. Pure. */
export function summaryCostLine(
  summary: Partial<Pick<SystemReviewSummary, "cost">>,
): string | null {
  const c = summary.cost;
  if (!c) return null;
  return `Model calls: ${usd(c.weekMicroUsd)} this week so far, ${usd(c.monthMicroUsd)} in ${c.month} so far`;
}

/**
 * "What you can do now" and "How it's built" as plain lines (daily digest, MCP text), each with
 * its PR numbers, then the cost line. Empty when the summary has neither section. Pure.
 */
export function summaryGrowthLines(
  // Optional: a summary stored before AI-1361, read without its schema's defaults, has none.
  summary: Partial<Pick<SystemReviewSummary, "product" | "architecture" | "cost">>,
): string[] {
  const product = summary.product ?? [];
  const architecture = summary.architecture ?? [];
  if (product.length + architecture.length === 0) return [];
  const prs = (l: SystemReviewSummaryGrowth) =>
    l.links.length ? ` (${l.links.map((k) => `PR #${k.prNumber}`).join(", ")})` : "";
  const lines: string[] = [];
  if (product.length) {
    lines.push("What you can do now");
    for (const l of product) lines.push(`- ${l.text}${prs(l)}`);
  }
  if (architecture.length) {
    lines.push("How it's built");
    for (const l of architecture) lines.push(`- ${l.text}${prs(l)}`);
  }
  const cost = summaryCostLine(summary);
  if (cost) lines.push(cost);
  return lines;
}

/** Growth lines with their refs resolved to the week's merges: unknown or repeated refs dropped. */
export function growthOf(
  lines: SystemReviewSummaryOutput["product"],
  noteRefs: ReadonlyMap<string, NoteRef>,
): SystemReviewSummaryGrowth[] {
  return lines.slice(0, SL.growth).map((l) => {
    const seen = new Set<string>();
    const links: SystemReviewSummaryGrowth["links"] = [];
    for (const r of l.refs) {
      const note = noteRefs.get(r);
      // A PR URL that isn't https (a poisoned note) is dropped, never linked.
      if (
        !note ||
        !note.prUrl.startsWith("https://") ||
        seen.has(r) ||
        links.length >= SL.growthLinks
      )
        continue;
      seen.add(r);
      links.push({ prNumber: note.prNumber, href: note.prUrl, ticketKey: note.ticketKey });
    }
    return { text: l.text, links };
  });
}
