import type { AutopilotAskReason, Confidence, GapCost, Project, Risk, Size } from "@andy/contracts";

/**
 * The Tolerance (AI-1015, ADR-0428): per project, the largest start score at which work runs
 * without Andy. Its size part is the project's largest auto-build size (`autoBuildMaxSize`,
 * null: any). Since AI-1364 no part of it holds Autopilot's answers, whatever a ticket's scores:
 * an answer waits only on the question itself (`answerHold`). The risk and confidence parts are
 * stored and shown only: they gate nothing, and the Tolerance guard never lowers them.
 */
export interface Tolerance {
  /** The largest size; null: any. */
  size: Size | null;
  /** The highest risk. */
  risk: Risk;
  /** The lowest confidence. */
  confidence: Confidence;
}

/** A new project's Tolerance (Andy, Dec 21): size up to M, low risk, fairly confident or better. */
export const TOLERANCE_DEFAULT: Tolerance = { size: "M", risk: "low", confidence: "medium" };

export function toleranceOf(
  project: Partial<Pick<Project, "autoBuildMaxSize" | "toleranceRisk" | "toleranceConfidence">>,
): Tolerance {
  return {
    size: project.autoBuildMaxSize ?? null,
    risk: project.toleranceRisk ?? TOLERANCE_DEFAULT.risk,
    confidence: project.toleranceConfidence ?? TOLERANCE_DEFAULT.confidence,
  };
}

/**
 * Costs whose recommendation Autopilot never takes (AI-1364; Andy, Dec 22: "Accept all, and
 * automate it"): `spend` (money) and `trust` (access, credentials, security, or text that tries
 * to steer the agent). `reversible`, `direction` and `scope` answers are taken; `facts` waits
 * apart, as `facts_needed`.
 */
const ANDYS_COSTS: ReadonlySet<GapCost> = new Set(["spend", "trust"]);

/**
 * Words that put a question on security or access, spend, merge rules, the goal or a milestone
 * (Andy, Dec 22; AI-1364 added access and milestones). Refine should rate security and spend
 * `trust` or `spend`; this catches a mis-rating, and since `scope` answers are taken it is what
 * keeps a goal or milestone change with Andy. A false match only leaves the question with him.
 * Merging counts too, except where it only orders work (AI-1379): "Wait for MEDI-275 to merge
 * first?" is the agent's to take once `ORDERING` drops it; "Should agents merge their own PRs?" is
 * still Andy's.
 */
const SENSITIVE =
  /\b(secrets?|credentials?|tokens?|passwords?|api keys?|iam|permissions?|auth\w*|security|encrypt\w*|spend\w*|budgets?|billing|costs?|pric\w*|paid|merg\w*|kept paths?|protected paths?|branch protection|rulesets?|goals?|milestones?|access|bypass\w*|skip\w*\s+(?:the\s+)?reviews?|without\s+(?:andy|(?:a\s+)?reviews?))\b/i;

/**
 * Phrases that only order work by another ticket's merge (AI-1379): a ticket key as what merges,
 * as in "wait for MEDI-275 to merge", "until MEDI-275 has merged", "MEDI-336 be merged before".
 * Only their merge words are removed before the keyword check (any other sensitive word in the
 * span still counts), so a merge word left anywhere else, or one with no
 * ticket key ("wait for review to merge", "be merged without review"), still holds the question.
 */
const KEY = String.raw`[A-Z][A-Z0-9]{0,9}-\d+`;
const MERGES = String.raw`(?:to\s+merge|merges|(?:has\s+|have\s+|is\s+|are\s+|be\s+|been\s+)*merged)`;
/** An ordering phrase ends at "first", "before" or the clause's end: "on red CI" or "by Andy" don't. */
const ENDS = String.raw`(?:\s+(?:first|before)\b|(?=\s*(?:[?.,;:)\n]|$)))`;
/** One character of the text between key and merge word; no other merge word may sit there. */
const SPAN = String.raw`(?:(?!merg)[^?.\n])`;
const ORDERING = new RegExp(
  [
    String.raw`\b(?:wait|block|hold)\w*\s+(?:for|on|until)\s+${KEY}\b${SPAN}{0,100}?\b${MERGES}${ENDS}`,
    String.raw`\b(?:until|once|after)\s+${KEY}\b${SPAN}{0,100}?\b${MERGES}${ENDS}`,
    String.raw`\b${KEY}(?:\s*\((?:(?!merg)[^)]){0,120}\))?\s+(?:must\s+)?${MERGES}${ENDS}`,
  ].join("|"),
  "gi",
);

/**
 * Merge rules that hold a question even inside an ordering phrase (AI-1379): merge mode, rules,
 * queue, gate, policy, settings or checks; auto-merge; who merges; a merge by hand, without a
 * review or before checks pass.
 */
const MERGE_RULES =
  /\b(?:merge[\s-]+(?:modes?|rules?|queues?|gates?|polic(?:y|ies)|settings?|checks?|verdicts?|buttons?)|auto[\s-]?merg\w*|who\s+merges|hand[\s-]?merg\w*|merg\w*\s+(?:it\s+|them\s+)?(?:by\s+hand|without|before\s+(?:review|checks)))\b/i;

/**
 * A recommended answer that is a task for Andy, not an answer (AI-1199): "Paste the card's rows
 * into the ticket", "Ask Andy to share the counts", "Andy pastes the numbers". Taking it settles
 * the question with nothing. A best-effort backstop: the real control is refine's `facts` cost;
 * this catches a mis-rating. Only verbs that hand over data, so "Provide a retry button" or "Share
 * the helper" still count as answers; a false match only leaves the question with Andy.
 */
const DATA_VERB = String.raw`(?:paste|upload|look\s+up|read\s+off)`;
const HAND_OVER = String.raw`(?:share|provide|supply|send|give|get|pull|copy|export|report|fill\s+in)`;
const DATA_NOUN = String.raw`(?:numbers|counts?|data|rows|values?|figures|metrics|logs?|screenshots?|readings?|results)`;
const ASKS_ANDY = [
  // Opens with a data verb: "Paste the card's rows ...".
  new RegExp(String.raw`^\W*(?:please\s+)?${DATA_VERB}\b`, "i"),
  // Names Andy (or "you") as the one to act: "Ask Andy to ...", "Andy pastes ...".
  /\b(?:ask|have|get|wait\s+for)\s+(?:andy|the\s+owner)\s+to\b/i,
  /^\W*(?:andy|you)\s+(?:(?:needs?|has|have)\s+to\s+|should\s+|must\s+|will\s+)?(?:paste|upload|look|read|share|provide|supply|send|give|check|add)\w*\b/i,
  // Hands over data: "Share the counts from ...", "Get the numbers from the Dashboards card".
  new RegExp(
    String.raw`\b${HAND_OVER}\s+(?:(?:the|its|their|your|his|these|those|each|all)\s+)?(?:[\w'-]+\s+){0,3}?${DATA_NOUN}\b`,
    "i",
  ),
];

export type AnswerHold = Extract<
  AutopilotAskReason,
  "costly_answer" | "no_cost_rating" | "sensitive_answer" | "facts_needed"
>;

/**
 * Why one question waits for Andy, whatever the ticket's size, risk or confidence; null: Autopilot
 * may answer it. A question with no cost rating waits: only refine sets one, so a question an
 * agent asked through MCP or the ask route never gets answered on its own (ADR-0570). `text`
 * is the question and answer the keyword guard reads; `answer` alone is read for a task for Andy.
 */
export function answerHold(cost: GapCost | null, text = "", answer = ""): AnswerHold | null {
  if (cost === null) return "no_cost_rating";
  if (cost === "facts" || ASKS_ANDY.some((r) => r.test(answer))) return "facts_needed";
  if (ANDYS_COSTS.has(cost)) return "costly_answer";
  const held =
    MERGE_RULES.test(text) ||
    SENSITIVE.test(text.replace(ORDERING, (m) => m.replace(/merg\w*/gi, " ")));
  return held ? "sensitive_answer" : null;
}

const RISK_WORDS: Record<Risk, string> = {
  low: "low risk",
  medium: "up to medium risk",
  high: "any risk",
};
const CONFIDENCE_WORDS: Record<Confidence, string> = {
  high: "confident",
  medium: "fairly confident or better",
  low: "any confidence",
};

/** One line the UI and MCP share: "Size up to M · low risk · fairly confident or better". */
export function toleranceText(t: Tolerance): string {
  const size = t.size ? `Size up to ${t.size}` : "Any size";
  return `${size} · ${RISK_WORDS[t.risk]} · ${CONFIDENCE_WORDS[t.confidence]}`;
}
