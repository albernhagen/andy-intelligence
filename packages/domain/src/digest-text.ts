import {
  stallActionText,
  stallStageText,
  type Digest,
  type DigestHandover,
  type DigestMerged,
  type DigestTotals,
} from "@andy/contracts";
import { autopilotDigestLine } from "./autopilot-digest";

/** The daily digest as plain text (AI-70, ADR-0081); `buildDigest` in `digest.ts` calls it. */

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const usd = (n: number) => `$${n.toFixed(2)}`;
/** How the text and the page name who merged a PR. */
export const MERGED_BY: Record<DigestMerged["mergedBy"], string> = {
  gate: "auto-merged",
  andy: "merged by Andy",
  unknown: "merger unknown",
};
const day = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

function windowText(d: Pick<Digest, "window">, live: boolean): string {
  const hours = Math.round((Date.parse(d.window.to) - Date.parse(d.window.from)) / 3_600_000);
  return live ? `last ${plural(hours, "hour")}` : `${day(d.window.from)} to ${day(d.window.to)}`;
}

const who = (x: { ticketKey: string | null; title: string | null }) =>
  x.ticketKey ? `${x.ticketKey}: ${x.title}` : "Project";

export function gateText(m: DigestMerged): string {
  if (!m.gate) return "merge check unknown";
  const { wouldAutoMerge, reasons, outcome } = m.gate;
  const gate =
    wouldAutoMerge === null
      ? "merge check not run"
      : wouldAutoMerge
        ? "merge check passed"
        : `merge check held${reasons.length ? ` (${reasons.join(", ")})` : ""}`;
  return outcome && outcome !== "merged_clean" ? `${gate}, ${outcome}` : gate;
}

function quotaText(delta: DigestTotals["quotaDelta"]): string | null {
  const parts = [
    delta["5h"] !== null ? `5-hour +${delta["5h"]} pts` : null,
    delta.weekly !== null ? `weekly +${delta.weekly} pts` : null,
  ].filter(Boolean);
  return parts.length ? `quota ${parts.join(", ")}` : null;
}

/** The digest as plain text: one line when quiet. Ticket titles are Andy's text. */
export function renderDigestText(d: Omit<Digest, "text">, live: boolean): string {
  const head = `${d.projectKey} digest · ${windowText(d, live)}`;
  if (d.quiet) {
    const handover = d.handover ? handoverText(d.handover) : [];
    return [`${head}: nothing happened.`, ...handover].join("\n");
  }
  const lines = [head];
  const section = (title: string, items: string[]) => {
    if (items.length) lines.push("", `${title} (${items.length})`, ...items.map((i) => `- ${i}`));
  };
  section(
    "Exceptions",
    d.exceptions.map((e) => `${who(e)} · ${e.reason}`),
  );
  // AI-721: what Autopilot chose for Andy, each undoable in Settings → Automation.
  section("Autopilot", d.autopilot.map(autopilotDigestLine));
  section(
    "Merged",
    d.merged.map((m) => {
      const unknown = m.unknownCostRuns
        ? ` (+${plural(m.unknownCostRuns, "agent task")} unknown)`
        : "";
      const by = MERGED_BY[m.mergedBy];
      return `${who(m)} · PR #${m.prNumber} · ${by} · ${gateText(m)} · ${usd(m.costUsd)}${unknown}`;
    }),
  );
  section("In progress", [
    ...d.inProgress.inFlight.map((r) => `In flight: ${who(r)} · ${r.label}`),
    ...d.inProgress.readyForReview.map(
      (r) => `In review: ${who(r)}${r.prNumber ? ` · PR #${r.prNumber}` : ""}`,
    ),
  ]);
  if (d.handover) lines.push(...handoverText(d.handover));
  // AI-988: each open stall and what was done about it.
  section(
    "Stalls",
    d.stalls.map(
      (s) => `${s.ticketKey} (${stallStageText(s.stage)}): ${stallActionText(s.action)}`,
    ),
  );
  const t = d.totals;
  const totals = [
    `${plural(t.runs, "agent task")}${t.failedRuns ? ` (${t.failedRuns} failed)` : ""}`,
    `${usd(t.costUsd)} estimated${t.unknownCostRuns ? ` (${t.unknownCostRuns} unknown)` : ""}`,
    quotaText(t.quotaDelta),
    `${t.merged} merged`,
    d.openStalls === null ? "" : plural(d.openStalls, "open stall"),
  ].filter(Boolean);
  lines.push("", "Totals", `- ${totals.join(" · ")}`);
  if (d.truncated) {
    lines.push("", "A read cap was reached: some tickets or agent tasks may be missing.");
  }
  return lines.join("\n");
}

const NEXT_UP_STATUS: Record<DigestHandover["nextUp"][number]["status"], string> = {
  starts_now: "Starts now",
  next: "Next",
  skipped: "Skipped",
};

/** The handover's two sections as text lines, each starting with a blank line. */
export function handoverText(h: DigestHandover): string[] {
  const lines: string[] = [];
  if (h.openPrs.length) {
    lines.push("", `Open PRs (${h.openPrs.length})`);
    for (const p of h.openPrs) {
      lines.push(`- ${p.ticketKey}: ${p.title} · PR #${p.prNumber}`);
      lines.push(...p.lines.map((l) => `  - ${l}`));
    }
    if (h.openPrsTruncated) lines.push("- List cut short: more open PRs than shown.");
  }
  lines.push("", `Next up (${h.nextUp.length})`);
  for (const n of h.nextUp) {
    const why = n.reason ? ` · ${n.reason}` : "";
    lines.push(`- ${NEXT_UP_STATUS[n.status]}: ${n.ticketKey}: ${n.title}${why}`);
  }
  if (h.nextUpTruncated) lines.push("- List cut short: more Ready tickets than shown.");
  lines.push(`- ${h.idle}`);
  return lines;
}
