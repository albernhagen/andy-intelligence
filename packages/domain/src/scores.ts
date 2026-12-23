import {
  compareRanks,
  type AttentionPart,
  type AttentionPartName,
  type Confidence,
  type Impact,
  type RefineOutput,
  type Risk,
  type Size,
  type Ticket,
  type TicketFields,
} from "@andy/contracts";

export type Scored = Pick<
  Ticket,
  "size" | "risk" | "confidence" | "productImpact" | "architectureImpact"
>;

/** Each score refine writes, with the field holding its reason. */
const SCORE_PARTS = [
  ["risk", "riskReason"],
  ["confidence", "confidenceReason"],
  ["productImpact", "productImpactReason"],
  ["architectureImpact", "architectureImpactReason"],
] as const;

/**
 * The scores a refine result writes, each with its reason: only those the ticket has empty
 * (ADR-0058: a value Andy set is never overwritten), or all of them with no ticket (an applied
 * refine chat proposal, ADR-0187).
 */
export function scoreFills(
  ticket: Pick<Ticket, (typeof SCORE_PARTS)[number][0]> | null,
  output: RefineOutput,
): TicketFields {
  const fills: Record<string, unknown> = {};
  for (const [score, reason] of SCORE_PARTS) {
    if (ticket && ticket[score] !== null) continue;
    fills[score] = output[score];
    fills[reason] = output[reason];
  }
  return fills;
}

/** The glossary's name for the rolled-up score (AI-1047): how much of Andy's attention a ticket needs. */
export const ATTENTION = "Attention";

/** Attention's levels, lowest first; the same words as risk and the impacts. */
export type AttentionLevel = Impact;
const LEVELS: readonly AttentionLevel[] = ["low", "medium", "high"];

/**
 * How much of Andy's attention a ticket needs (AI-1047): the highest of risk, product impact and
 * architecture impact, one level higher when confidence is low (High is the ceiling); null when
 * none of the three is set. A fixed rule, no model call.
 */
export function attention(
  t: Pick<Ticket, "risk" | "confidence" | "productImpact" | "architectureImpact">,
): AttentionLevel | null {
  const parts = [t.risk, t.productImpact, t.architectureImpact].filter(
    (p): p is AttentionLevel => p !== null,
  );
  if (parts.length === 0) return null;
  const highest = Math.max(...parts.map((p) => LEVELS.indexOf(p)));
  const raised = t.confidence === "low" ? highest + 1 : highest;
  return LEVELS[raised] ?? "high";
}

/** The highest of some Attention levels; null when every one is null (or there are none). */
export function highestLevel(levels: Iterable<AttentionLevel | null>): AttentionLevel | null {
  let best = -1;
  for (const level of levels) if (level !== null) best = Math.max(best, LEVELS.indexOf(level));
  return LEVELS[best] ?? null;
}

/**
 * The highest Attention among an epic's or milestone's tickets (AI-1050), Cancelled ones left out;
 * null when none of them is scored. Computed on read, never stored.
 */
export function highestAttention(
  tickets: Iterable<
    Pick<Ticket, "stage" | "risk" | "confidence" | "productImpact" | "architectureImpact">
  >,
): AttentionLevel | null {
  const levels: (AttentionLevel | null)[] = [];
  for (const t of tickets) if (t.stage !== "cancelled") levels.push(attention(t));
  return highestLevel(levels);
}

/** Attention's parts in reading order, each with the field holding its reason. */
const ATTENTION_PARTS = [
  ["risk", "riskReason"],
  ["productImpact", "productImpactReason"],
  ["architectureImpact", "architectureImpactReason"],
  ["confidence", "confidenceReason"],
] as const satisfies readonly (readonly [AttentionPartName, keyof Ticket])[];

/**
 * A ticket's Attention with each set part and its reason (AI-1049), as MCP `status`, `board` and
 * `list_ready` return it: `attention: null` and no parts until risk or an impact is set, so a lone
 * confidence never shows as a part of nothing.
 */
export function attentionScore(
  t: Pick<Ticket, (typeof ATTENTION_PARTS)[number][0] | (typeof ATTENTION_PARTS)[number][1]>,
): { attention: AttentionLevel | null; attentionParts: AttentionPart[] } {
  const level = attention(t);
  if (level === null) return { attention: null, attentionParts: [] };
  const attentionParts = ATTENTION_PARTS.flatMap(([part, reason]) => {
    const value = t[part];
    return value === null ? [] : [{ part, level: value, reason: t[reason] }];
  });
  return { attention: level, attentionParts };
}

const ATTENTION_LABELS: Record<AttentionLevel, string> = {
  low: `low ${ATTENTION.toLowerCase()}`,
  medium: `medium ${ATTENTION.toLowerCase()}`,
  high: `high ${ATTENTION.toLowerCase()}`,
};

/** "high attention": the label the Attention badge shows. */
export function attentionLabel(level: AttentionLevel): string {
  return ATTENTION_LABELS[level];
}

/** The fields Attention's breakdown reads: each part and its reason. */
export type AttentionTicket = Pick<
  Ticket,
  | "size"
  | "sizeReason"
  | "risk"
  | "riskReason"
  | "confidence"
  | "confidenceReason"
  | "productImpact"
  | "productImpactReason"
  | "architectureImpact"
  | "architectureImpactReason"
>;

/** One row of Attention's breakdown: "Risk", "high", and refine's reason (untrusted text). */
export interface AttentionRow {
  label: string;
  value: string;
  /** Null when the ticket has none: the row shows without one. */
  reason: string | null;
}

/** Each Attention part's display label, keyed by the part `attentionScore` returns. */
const ATTENTION_PART_LABELS: Record<AttentionPartName, string> = {
  risk: "Risk",
  productImpact: "Product impact",
  architectureImpact: "Architecture impact",
  confidence: "Confidence",
};

/** The breakdown's rows: size, then Attention's parts from the one shared list. */
const BREAKDOWN_ROWS: readonly (readonly [string, keyof AttentionTicket, keyof AttentionTicket])[] =
  [
    ["Size", "size", "sizeReason"],
    ...ATTENTION_PARTS.map(
      ([part, reason]) => [ATTENTION_PART_LABELS[part], part, reason] as const,
    ),
  ];

/**
 * What the Attention badge's popover and the PR summary card list (AI-1048): size, then
 * Attention's parts in `ATTENTION_PARTS` order (the same list and order MCP's `attentionParts`
 * returns), each with its reason. Size leads because those surfaces show the badge in place of
 * the separate score rows; MCP returns size in its own field, so its parts leave size out. A part
 * the ticket hasn't got is left out, and a blank reason is null, so no surface draws an empty row.
 */
export function attentionBreakdown(t: Partial<AttentionTicket>): AttentionRow[] {
  const out: AttentionRow[] = [];
  for (const [label, field, reasonField] of BREAKDOWN_ROWS) {
    const value = t[field];
    if (!value) continue;
    const reason = t[reasonField]?.trim() ?? "";
    out.push({ label, value, reason: reason === "" ? null : reason });
  }
  return out;
}

/** The markers a ticket has, in reading order: `{ size: "S", attention: "low attention" }`. */
export function scoreMarkers(t: Scored): { size?: Size; attention?: string } {
  const level = attention(t);
  return {
    ...(t.size ? { size: t.size } : {}),
    ...(level ? { attention: ATTENTION_LABELS[level] } : {}),
  };
}

/** One short label the UI and MCP share: "S · low attention"; "" with no scores. */
export function startScore(t: Scored): string {
  return Object.values(scoreMarkers(t)).join(" · ");
}

const SIZE_ORDER: readonly Size[] = ["S", "M", "L"];
const RISK_ORDER: readonly Risk[] = ["low", "medium", "high"];
const CONFIDENCE_ORDER: readonly Confidence[] = ["high", "medium", "low"];

/** Place in `order`; a missing score goes after every real one. */
function place<T>(order: readonly T[], value: T | null): number {
  return value === null ? order.length : order.indexOf(value);
}

/**
 * Easiest wins first: smallest size, then lowest risk, then highest confidence; a missing score
 * sorts last and ties keep board rank. A view only: it returns a new list and writes no rank.
 */
export function sortByStartScore<T extends Scored & Pick<Ticket, "rank">>(tickets: readonly T[]) {
  return [...tickets].sort(
    (a, b) =>
      place(SIZE_ORDER, a.size) - place(SIZE_ORDER, b.size) ||
      place(RISK_ORDER, a.risk) - place(RISK_ORDER, b.risk) ||
      place(CONFIDENCE_ORDER, a.confidence) - place(CONFIDENCE_ORDER, b.confidence) ||
      compareRanks(a.rank, b.rank),
  );
}
