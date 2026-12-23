import type {
  AutopilotAskReason,
  Confidence,
  GapCost,
  Project,
  Risk,
  Size,
  Ticket,
} from "@andy/contracts";

/**
 * The Tolerance (AI-1015, ADR-0428): per project, the largest start score at which work runs
 * without Andy. Its size part is the project's largest auto-build size (`autoBuildMaxSize`,
 * null: any), so one setting decides both what builds on its own and what Autopilot answers on
 * its own. Its risk and confidence parts gate only Autopilot's answers. A ticket missing any
 * score counts as above it: refine writes the scores, and a ticket it hasn't scored is unknown.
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

const SIZE_ORDER: readonly Size[] = ["S", "M", "L"];
const RISK_ORDER: readonly Risk[] = ["low", "medium", "high"];
/** Most sure first: a higher place is less confident. */
const CONFIDENCE_ORDER: readonly Confidence[] = ["high", "medium", "low"];

/** Why a ticket is above the Tolerance, naming the score that put it there; null: within it. */
export type ToleranceHold = Extract<
  AutopilotAskReason,
  "unscored" | "above_tolerance_size" | "above_tolerance_risk" | "below_tolerance_confidence"
>;

export function toleranceHold(
  ticket: Pick<Ticket, "size" | "risk" | "confidence">,
  tolerance: Tolerance,
): ToleranceHold | null {
  const { size, risk, confidence } = ticket;
  if (!size || !risk || !confidence) return "unscored";
  if (tolerance.size && SIZE_ORDER.indexOf(size) > SIZE_ORDER.indexOf(tolerance.size)) {
    return "above_tolerance_size";
  }
  if (RISK_ORDER.indexOf(risk) > RISK_ORDER.indexOf(tolerance.risk)) return "above_tolerance_risk";
  if (CONFIDENCE_ORDER.indexOf(confidence) > CONFIDENCE_ORDER.indexOf(tolerance.confidence)) {
    return "below_tolerance_confidence";
  }
  return null;
}

/**
 * What a wrong guess may cost for Autopilot to take the recommendation (Andy, Dec 21): a choice
 * that is cheap to reverse or a choice of approach. Scope, trust and spend always wait for him.
 */
const ANSWERABLE: ReadonlySet<GapCost> = new Set(["reversible", "direction"]);

/**
 * Words that put a question on security, spend, merge rules or the goal (Andy, Dec 22). Refine's
 * cost rating should already mark these `trust`, `spend` or `scope`; this catches a mis-rating, and
 * a false match only leaves the question with Andy.
 */
const SENSITIVE =
  /\b(secrets?|credentials?|tokens?|passwords?|api keys?|iam|permissions?|auth\w*|security|encrypt\w*|spend\w*|budgets?|billing|costs?|pric\w*|paid|merg\w*|kept paths?|protected paths?|branch protection|rulesets?|goals?)\b/i;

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
 * Why one question waits for Andy whatever the Tolerance; null: Autopilot may answer it. `text`
 * is the question and answer the keyword guard reads; `answer` alone is read for a task for Andy.
 */
export function answerHold(cost: GapCost | null, text = "", answer = ""): AnswerHold | null {
  if (cost === null) return "no_cost_rating";
  if (cost === "facts" || ASKS_ANDY.some((r) => r.test(answer))) return "facts_needed";
  if (!ANSWERABLE.has(cost)) return "costly_answer";
  return SENSITIVE.test(text) ? "sensitive_answer" : null;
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
