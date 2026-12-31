import type { AutopilotAskReason, GapCost, Project, PullRequestState, Size } from "@andy/contracts";

/**
 * The Tolerance (AI-1015, ADR-0428): per project, the largest ticket size at which work runs
 * without Andy: the project's largest auto-build size (`autoBuildMaxSize`, null: any). Since
 * AI-1364 it holds none of Autopilot's answers: an answer waits only on the question itself
 * (`answerHold`). Since AI-1369 (ADR-0669) size is its only part.
 */
export interface Tolerance {
  /** The largest size; null: any. */
  size: Size | null;
}

/** A new project's Tolerance (Andy, Dec 21): size up to M. */
export const TOLERANCE_DEFAULT: Tolerance = { size: "M" };

export function toleranceOf(project: Partial<Pick<Project, "autoBuildMaxSize">>): Tolerance {
  return { size: project.autoBuildMaxSize ?? null };
}

/**
 * Costs whose recommendation Autopilot never takes (AI-1364; Andy, Dec 22: "Accept all, and
 * automate it"): `spend` (money, unless `smallSpend`, AI-1410) and `trust` (access, credentials, security, or text that tries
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
/**
 * What merges in an ordering phrase without a ticket key (AI-1410): a PR number, a pronoun, or
 * "that PR", "the score-store tickets". No free text between it and the merge word, so "wait for
 * it, then be allowed to merge" still holds.
 */
const REF = String.raw`(?:${KEY}|PR\s*#?\d+|#\d+|it|they|those|these|(?:the|that|this|those|these|its|their)\s+(?:(?!merg)[\w/#-]+\s+){0,3}?(?:PRs?|pull\s+requests?|tickets?|blockers?|ones))`;
/** A bracketed description after the reference, as live questions write: "MEDI-338 (the terrain factor)". */
const PAREN = String.raw`(?:\s*\((?:(?!merg)[^)]){0,120}\))?`;
/** Also ends at "and", as in "wait for MEDI-338 to merge and reuse its factor" (AI-1410). */
const ENDS_AND = String.raw`(?:${ENDS}|\s+and\b)`;
const ORDERING = new RegExp(
  [
    String.raw`\b(?:wait|block|hold)\w*\s+(?:for|on|until)\s+${KEY}\b${SPAN}{0,100}?\b${MERGES}${ENDS}`,
    String.raw`\b(?:until|once|after)\s+${KEY}\b${SPAN}{0,100}?\b${MERGES}${ENDS}`,
    String.raw`\b${KEY}${PAREN}\s+(?:must\s+)?${MERGES}${ENDS}`,
    // AI-1410: "wait for it to merge", "once PR #545 (…) has merged", "before it merges".
    String.raw`\b(?:wait|block|hold)\w*\s+(?:for|on|until)\s+${REF}\b${PAREN}\s+${MERGES}${ENDS_AND}`,
    String.raw`\b(?:until|once|after|before)\s+${REF}\b${PAREN}\s+${MERGES}${ENDS_AND}`,
    // AI-1410: "must they merge first?" Only "first", and only a key, PR number or pronoun, so
    // "Should the agent PRs merge?" or "… merge before Andy looks?" still hold (PR 1288 review).
    String.raw`\b(?:must|should|do|does|will)\s+(?:${KEY}|PR\s*#?\d+|#\d+|it|they|those|these)\b${PAREN}\s+merge\s+first\b`,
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

/**
 * A small spend (AI-1410; Andy's platform budget is about $20 a month): a `spend` question whose
 * recommended answer stays inside a cap or free tier, or costs at most $1 a month. Every dollar
 * figure in it must be a total of $1 or less a month or year, nothing may name a paid plan,
 * upgrade or new account, and it must show the spend is small: a dollar figure, a free tier or
 * allowance, or an answer that caps it with a number and a rate, at most 1,000 ("300 a day", "Cap
 * at 10 a run"). A bare "only" or "cap" is not enough; a unit price, pay as you go, "beyond the
 * free tier", "no limit" or money it can't size always holds it.
 */
const SMALL_DOLLARS = 1;
/**
 * A dollar figure as a total a month or year ("$0.10 a month"). A figure followed by anything
 * else ("a call", "each", "/request", "an hour", "a day") is a rate whose total grows with use,
 * so it holds the question (PR 1288 security review).
 */
const DOLLARS = /\$\s*(\d[\d,]*(?:\.\d+)?|\.\d+)(\s*(?:a|an|per|\/|every)\s*(?:month|year)\b)?/g;
/**
 * Money the dollar reader can't size exactly (PR 1288 reviews), so it fails closed: any currency
 * code or word ("USD 5000", "500 dollars", "5,000 CAD"), a spelled-out amount ("five thousand"),
 * "$1k", or a euro, pound or yen sign. Any of these holds the question.
 */
const UNREAD_MONEY =
  /\b(?:usd|cad|aud|nzd|chf|eur|gbp|jpy|dollars?|bucks|euros?|pounds?|cents?|hundred|thousand|million|billion)\b|\$\s*\d[\d,]*(?:\.\d+)?\s*(?:k|m|mm|b|bn)\b|[€£¥]/i;
const BIG_SPEND =
  /\b(?:paid\s+(?:plans?|tiers?|use|versions?|accounts?|seats?)|upgrade\w*|subscriptions?|credit\s+cards?|billing\s+accounts?|new\s+accounts?|per\s+seat)\b/i;
const FREE_TIER = /\bfree\s+(?:tier|allowance|quota|plan|usage|limit)\w*/i;
/** A capping answer must carry a number with a rate: "300 a day", "Cap at 10 a run", "at most 5 per week". */
const CAPS_SPEND =
  /\b\d[\d,]*\s+(?:[\w-]+\s+){0,2}?(?:a|per|each)\s+(?:day|run|week|month|hour)\b/i;
/** A number with a scale word ("5 million calls", "2k a day"): holds the question (PR 1288 review). */
const SCALED = /\b\d[\d,]*(?:\.\d+)?\s*(?:k|m|mm|b|bn|thousand|million|billion)\b/i;
/** The largest cap a capping answer may set (PR 1288 security review: "1,000,000 calls a day"). */
const SMALL_CAP = 1000;
/**
 * Spend with no upper bound (PR 1288 security review): a unit price ("$0.50 per request"), pay as
 * you go, past the free tier, or no limit. Any of these holds the question.
 */
const UNBOUNDED =
  /\b(?:per[\s-]+(?:use|request|call|token|query|queries|gb|user|seat)s?|pay[\s-]+(?:as[\s-]+you[\s-]+go|per[\s-]+use)|(?:beyond|above|over|past|outside|exceed\w*)\s+(?:the\s+)?free\s+(?:tier|allowance|quota|plan|limit)|no\s+(?:upper\s+)?(?:limit|cap)|unlimited|uncapped)\b/i;
/** The spend words a small spend may use; `paid` and `billing` still hold it. */
const SPEND_WORDS = /\b(?:spend\w*|budgets?|costs?|pric\w*)\b/gi;

export function smallSpend(text: string, answer: string): boolean {
  if ([BIG_SPEND, UNREAD_MONEY, UNBOUNDED, SCALED].some((r) => r.test(text))) return false;
  const found = [...text.matchAll(DOLLARS)];
  // Every "$" must be a figure the reader sized, as a total a month or year.
  if (found.length !== (text.match(/\$/g) ?? []).length) return false;
  if (found.some((m) => m[2] === undefined)) return false;
  const dollars = found.map((m) => Number((m[1] ?? "").replace(/,/g, "")));
  if (dollars.some((d) => !(d <= SMALL_DOLLARS))) return false;
  // Every number in the answer counts, not only the one the cap phrase caught (PR 1288 review).
  const numbers = [...answer.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) =>
    Number(m[0].replace(/,/g, "")),
  );
  const capped = CAPS_SPEND.test(answer) && numbers.every((n) => n <= SMALL_CAP);
  return dollars.length > 0 || FREE_TIER.test(text) || capped;
}

export type AnswerHold = Extract<
  AutopilotAskReason,
  "costly_answer" | "no_cost_rating" | "sensitive_answer" | "facts_needed" | "answer_needed"
>;

/**
 * Ticket order (AI-1419): the question names a specific ticket or PR and says nothing about how
 * merging works. Matching each ordering phrase kept missing new wordings ("If MEDI-354 has not
 * merged when …", "wait for it and for MEDI-495 to merge"), so the guard is turned around: a
 * merge word is about merge rules only beside words that are about who or what merges, or how.
 * A false match only leaves the question with Andy.
 */
const SPECIFIC = new RegExp(String.raw`\b${KEY}\b|\bPR\s*#?\d+|#\d+\b`);
const MERGE_POLICY =
  /\b(?:agents?|bots?|andy|owners?|humans?|reviews?|reviewers?|approv\w*|checks?|ci|tests?|fail\w*|pass\w*|green|red|yellow|broken|auto\w*|hand|by\s+hand|manual\w*|allow\w*|permit\w*|polic(?:y|ies)|modes?|queues?|gates?|rules?|prs|pull\s+requests|without|bypass\w*|skip\w*|forc\w*|dependabot|themselves|their\s+own|protect\w*|kept|main|master|default\s+branch|production|prod|deploy\w*|release\w*|straight|directly|even\s+if|regardless)\b/i;
/**
 * Every merge word must sit in a clause that orders work (PR 1296 review): one with a word like
 * wait, until, once, after, before, first, when or blocked. "Should MEDI-5 be merged now?" has
 * none, so it still holds.
 */
const ORDER_CUE =
  /\b(?:wait\w*|until|once|after|before|first|when|blocks?|blocked|block\s+on|depends?|depending|lands?|ahead\s+of)\b/i;
const mergeClausesOrder = (text: string): boolean =>
  text
    .split(/[,;?.!\n]+/)
    .filter((c) => /merg/i.test(c))
    .every((c) => ORDER_CUE.test(c));
/**
 * A question that asks for something besides the order (PR 1296 review): "Which production
 * database does MEDI-5 read, and should it wait for MEDI-4?" keeps its `facts` hold. Only "which
 * ticket" asks are the build's to find out.
 */
const OTHER_ASK = /\b(?:which|what|where|who|how\s+(?:many|much))\b(?!\s+(?:\w+\s+)?tickets?\b)/i;
/**
 * A recommended answer that only waits ("Wait for MEDI-495 and the season endpoint ticket",
 * "Block on the score-store tickets"): waiting only delays the build, so it is taken whatever
 * refine's cost, unless `trust` or `spend` (AI-1419). "Which ticket adds X" is something the build
 * finds out, not a fact only Andy has.
 */
const WAITS = /^\W*(?:wait|block|hold(?:\s+off)?|pause)\w*\s+(?:for|on|until)\b/i;

/** `text` is the question, which may span lines, then the answer on its last line. */
const questionOf = (text: string, answer: string): string =>
  text.endsWith(answer) ? text.slice(0, text.length - answer.length) : text;

/**
 * The answer only waits, and the question asks nothing else (AI-1419); every question line is read.
 */
const onlyWaits = (text: string, answer: string): boolean =>
  WAITS.test(answer) && !OTHER_ASK.test(questionOf(text, answer));

/** The answer builds after the named PR, and the question asks nothing else (AI-1431). */
const buildsAfter = (text: string, answer: string): boolean => {
  const question = questionOf(text, answer);
  return BUILDS_AFTER.test(answer) && !OTHER_ASK.test(question) && !secondAsk(question);
};

/**
 * Where code is, not where a merge goes (AI-1431): "the code is not on main yet", "aren't on main".
 * Only this phrasing is skipped; every other main, master or default branch is a policy word.
 */
const NOT_ON_MAIN =
  /(?:\bnot|n['’]t)\s+(?:yet\s+)?(?:on|in)\s+(?:the\s+)?(?:main|master|default\s+branch)(?:\s+yet)?\b/gi;

/** Whether the question only orders work by a ticket's merge (AI-1419). */
export function ordersWork(text: string): boolean {
  return (
    SPECIFIC.test(text) &&
    !MERGE_POLICY.test(text.replace(NOT_ON_MAIN, " ")) &&
    !MERGE_RULES.test(text) &&
    mergeClausesOrder(text)
  );
}

/**
 * The PRs a question names by number ("PR #628", "PR 12", and "#629" beside them; AI-1431). A
 * bare "#N" that is an issue reads as unknown, which never lifts a hold.
 */
const PR_REF = /\b(?:PRs?|pull\s+requests?)\s*#?(\d+)\b/gi;
const BARE_REF = /#(\d+)\b/g;
export function namedPrs(text: string): number[] {
  const named = [...text.matchAll(PR_REF)].map((m) => Number(m[1]));
  // A bare "#N" is a PR only beside one ("PR #628 or #629"), not an ordinal ("the #1 crop").
  const bare = named.length > 0 ? [...text.matchAll(BARE_REF)].map((m) => Number(m[1])) : [];
  return [...new Set([...named, ...bare])];
}

/**
 * The states Autopilot read for the PRs a question names (AI-1431); null: it couldn't read one.
 * Only the Autopilot pass passes them; without them the rule reads the text alone.
 */
export type PrStates = ReadonlyMap<number, PullRequestState | null>;

/** A PR reference with an optional bracketed description: "PR #628 (MEDI-355: the job)". */
const PR_NAMED = String.raw`PR\s*#?\d+(?:\s*\([^)]*\))?`;
/**
 * A merge clause that only asks or states a PR's state (PR 1308 security review): "Has PR #628
 * merged or been dropped", "PR #628 will merge". "Is PR #5 safe to merge now?" is neither.
 */
const STATE_CLAUSE = new RegExp(
  String.raw`^\W*(?:(?:has|did)\s+${PR_NAMED}\s+(?:been\s+)?merged?(?:\s+or\s+been\s+(?:dropped|closed))?|${PR_NAMED}\s+(?:will|has|is|was)\s+(?:been\s+)?merged?)\W*$`,
  "i",
);
/** An answer that is only "build this after it", maybe after "PR #628 will merge;" (PR 1308 review). */
const BUILDS_AFTER = new RegExp(
  String.raw`^\W*(?:${PR_NAMED}\s+will\s+merge\s*[;,.]\s*)?(?:build|start)\s+(?:this|it)\s+(?:after|once|when)\s+(?:it|${PR_NAMED})(?:\s+(?:merges|has\s+merged|is\s+merged))?\W*$`,
  "i",
);
/** A PR, ticket or pronoun a wait names: "PR #628", "#629", "MEDI-4", "it". */
const WAITED_ON = String.raw`(?:(?:PRs?|pull\s+requests?)\s*#?\d+|#\d+|${KEY}|it|them|(?:that|the)\s+PR)`;
/** A whole answer that only waits, anchored at both ends (AI-1454). */
const WHOLE_WAIT = new RegExp(
  String.raw`^\W*(?:wait|block|hold(?:\s+off)?|pause)\w*\s+(?:for|on|until|till)\s+${WAITED_ON}(?:\s*(?:,|and|&)\s*${WAITED_ON})*(?:\s+(?:until\s+(?:(?:it|they)\s+)?)?(?:to\s+be\s+merged|${MERGES}))?(?:\s+first)?(?:\s+before\s+(?:building|starting)(?:\s+(?:this|it))?)?\W*$`,
  "i",
);
/** A bracket that only names a ticket or PR, "(MEDI-4)", "(PR #5)": any other is more than the wait. */
const REF_ASIDE = new RegExp(
  String.raw`\s*\(\s*(?:${KEY}|(?:(?:PRs?|pull\s+requests?)\s*#?|#)\d+)\s*\)`,
  "gi",
);
/** The answer is a wait or "build this after it", and holds nothing else (AI-1454). */
const isWholeWait = (answer: string): boolean => {
  const plain = answer.replace(REF_ASIDE, "");
  return !plain.includes("(") && (WHOLE_WAIT.test(plain) || BUILDS_AFTER.test(plain));
};
/**
 * A word of a description; not one that would start a second clause or action. A second article
 * ("the build deletes the old tickets") marks a verb's object, so it ends a description too.
 */
const NOT_A_WORD = String.raw`then|and|or|but|so|also|plus|to|before|after|while|until|once|when|instead|the|a|an|that|those|these|its|their`;
const WORD = String.raw`(?!(?:${NOT_A_WORD})(?![\w/'’-]))[\w/'’-]+`;
const DET = String.raw`(?:the|a|an|that|those|these|its|their|both)`;
/**
 * Tickets named by a description (AI-1456): "a separate API ticket", "the score-store and
 * factor-fit tickets", "the ticket that builds cmd/benchmark", "the BC adapter from MEDI-354".
 */
const DESCRIBED = String.raw`(?:${KEY}['’]s\s+(?:PR|pull\s+request|ticket|merge)\b|${DET}\s+(?:${WORD}\s+){0,5}?(?:tickets?|PRs?|pull\s+requests?|blockers?|merge)\b(?:\s+from\s+${KEY}|\s+that\s+(?:builds?|adds?|creates?|ships?|writes?|makes?)(?:\s+(?:the|a|an))?(?:\s+${WORD}){1,5}?)?|${DET}\s+(?:${WORD}\s+){1,5}?from\s+${KEY})`;
/** How one waited-on thing may end: "to merge", "ships", "is done", "have both merged". */
const DONE = String.raw`(?:done|closed|completed|merged|landed|shipped|finished)`;
const ENDING = String.raw`(?:\s+(?:until\s+(?:(?:it|they)\s+)?)?(?:to\s+(?:be\s+${DONE}|merged?|land|ship|finish|close)|(?:is|are|has|have|gets?)\s+(?:(?:both|all)\s+)?(?:been\s+)?${DONE}|${MERGES}|(?:merge|land|ship)s?))?`;
/** One thing a wait names, by number, pronoun or description, with its own ending. */
const NAMED_ITEM = new RegExp(
  String.raw`^(?:both\s+)?(?:${WAITED_ON}|${DESCRIBED})${ENDING}$`,
  "i",
);
/** Words ahead of the wait itself: "Yes, wait for …". */
const LEAD = /^\W*(?:(?:yes|ok|okay|please|first)\b\W+)?/i;
/** The answer starts with a wait, in any wording: "Wait, then …", "Block this on …". */
const OPENS_WITH_WAIT =
  /^(?:wait\w*|(?:block|hold|pause)\w*(?:\s+(?:this(?:\s+ticket)?|it|the\s+build))?\s+(?:for|on|until|till|off))\b/i;
/** The opening of a wait that is taken: "Wait for", "Hold off building until". */
const NAMED_OPENS =
  /^(?:wait|block|hold(?:\s+off)?|pause)\w*(?:\s+(?:this(?:\s+ticket)?|it|the\s+build))?(?:\s+(?:building|starting|to\s+(?:build|start)))?\s+(?:for|on|until|till)(?:\s+after)?\s+/i;
const WAIT_TAIL =
  /(?:\s+first)?(?:\s+before\s+(?:building|starting)(?:\s+(?:this(?:\s+ticket)?|it))?)?\W*$/i;
/** A wait that names nothing, "Wait.", "Hold off for now.": it only waits too. */
const BARE_WAIT =
  /^(?:wait|block|hold(?:\s+off)?|pause)\w*(?:\s+(?:this(?:\s+ticket)?|it|the\s+build))?(?:\s+(?:building|starting))?(?:\s+for\s+now)?$/i;
/** "the score-store and factor-fit tickets" is one description, not two things. */
const HYPHENATED_PAIR =
  /\b((?:the|a|an|those|these|its|their|both)\s+[a-z]+(?:-[a-z]+)+)\s+and\s+(?=[a-z]+(?:-[a-z]+)+\b)/gi;
/** A word of a bracketed name: no conjunction, pronoun or helping verb. */
const NAME_WORD = String.raw`(?!(?:it|them|is|are|was|were|be|been|being|gets?|will|should|must|can)(?![\w-]))${WORD}`;
/** Not a last word ending in a single "s": "the build deletes …" has a verb there. */
const NO_VERB_S = String.raw`(?![\w/'’-]*[^s\s]s\s+\w)`;
/** Not a word that reads as an action done: "deleted", "dropping", "too", "later". */
const NO_ACTION = String.raw`(?![\w/'’-]*(?:ed|ing)(?![\w/'’-])|(?:too|afterwards?|later)(?![\w/'’-]))`;
/**
 * A bracket that only says what a ticket is, "(the terrain factor)": an article and up to four
 * words. Only the last may end in a single "s": "(the build deletes everything)" is an action.
 * So is "(the old table dropped too)"; only the word after the article may end in "ed" or "ing"
 * ("the scoring job").
 */
const NAME_ASIDE = new RegExp(
  String.raw`\s*\(\s*(?:${KEY}\s*:\s*)?(?:the|a|an)(?:\s+${NO_VERB_S}${NAME_WORD})?(?:\s+${NO_VERB_S}${NO_ACTION}${NAME_WORD}){0,2}\s+${NO_ACTION}${NAME_WORD}\s*\)`,
  "gi",
);
/**
 * The whole answer is a wait, bare or on tickets or PRs. Each thing waited on is checked on its own: one
 * pattern repeating the item backtracks exponentially, as "the PR" reads two ways.
 */
const isNamedWait = (answer: string): boolean => {
  const plain = answer.replace(REF_ASIDE, "").replace(NAME_ASIDE, "").replace(LEAD, "");
  const wait = plain.replace(WAIT_TAIL, "");
  if (BARE_WAIT.test(wait)) return true;
  const opens = NAMED_OPENS.exec(wait);
  if (!opens) return false;
  return wait
    .slice(opens[0].length)
    .replace(HYPHENATED_PAIR, "$1 ")
    .split(/,\s*and\b|,|&|\band\b/i)
    .every((part) => NAMED_ITEM.test(part.trim().replace(/^(?:for|on)\s+/i, "")));
};
/**
 * Where the question's wording alone makes it ticket order, a wait answer that adds anything
 * ("…, then delete the old collection") is Andy's (AI-1456). The question is also read without
 * the answer, so an added action with a merge-policy word ("then run the tests") can't turn the
 * rule off. An unrecognised wording only leaves the question with Andy.
 */
const addsToWait = (text: string, answer: string): boolean =>
  OPENS_WITH_WAIT.test(answer.replace(LEAD, "")) &&
  (ordersWork(text) || ordersWork(questionOf(text, answer))) &&
  !isNamedWait(answer);

/**
 * A clause about whether the work waits for the merge ("Should this wait until PR #628 merges"),
 * not one that only times something else by it ("backfilled after it merged"; PR 1308 review).
 */
const WORK = String.raw`(?:this(?:\s+ticket)?|the\s+ticket|it|${KEY})(?:\s*\([^)]*\))?`;
const MERGING = String.raw`(?:it|they|that\s+PR|the\s+PR|${PR_NAMED}|${KEY})(?:\s*\([^)]*\))?`;
/** The whole clause, anchored at both ends (PR 1308 security review). */
const WORK_WAITS = new RegExp(
  String.raw`^\W*(?:(?:and|or|but)\s+)?(?:(?:should|must|can|could|would|will)\s+)?${WORK}\s+(?:be\s+)?(?:wait|hold|block|pause|start|buil[dt])\w*(?:\s+off)?\s+(?:for|on|until|till|after|once|when)\s+${MERGING}(?:\s+(?:has\s+|is\s+)?(?:to\s+)?merge[sd]?)?\W*$`,
  "i",
);
/**
 * A reason that only says where the code is or that the PR is open (PR 1308 reviews): "since its
 * package and ADR-0181 aren't on main yet", "given that PR #628 is still open". Only these
 * statements are exempt, and only after a comma in the sentence that asks; any other clause or
 * sentence is a second ask.
 */
const REASON = new RegExp(
  String.raw`^\W*(?:since|given\s+that|because|now\s+that)\s+(?:[\w-]+\s+){0,8}?(?:(?:is|are|was|were)(?:\s+not|n['’]t)?\s+(?:yet\s+)?(?:on|in)\s+(?:the\s+)?(?:main|master|default\s+branch)(?:\s+yet)?|(?:${PR_NAMED}|it)\s+is\s+still\s+open)\W*$`,
  "i",
);
/**
 * Anything besides the PR's state (PR 1308 reviews), turned around: on the PR-state path every
 * question clause must ask or state the PR's state, ask whether the work waits for a merge, or be
 * a reason clause after a comma. Anything else holds it.
 */
const secondAsk = (question: string): boolean =>
  question
    .split(/[?.!\n]+/)
    .filter((sentence) => /\w/.test(sentence))
    .some((sentence) =>
      sentence
        .split(/[,;]+/)
        .filter((c) => /\w/.test(c))
        .some(
          (c, i) =>
            !STATE_CLAUSE.test(c) &&
            !(WORK_WAITS.test(c) && /merg/i.test(c)) &&
            !(i > 0 && REASON.test(c)),
        ),
    );

/**
 * With every named PR read as open or merged, a question that asks a PR's state is ticket order
 * too: the platform has the fact Andy would give (AI-1431).
 */
const ordersByPrState = (text: string): boolean => {
  if (!SPECIFIC.test(text) || MERGE_POLICY.test(text.replace(NOT_ON_MAIN, " "))) return false;
  if (MERGE_RULES.test(text)) return false;
  const merges = text.split(/[,;?.!\n]+/).filter((c) => /merg/i.test(c));
  // At least one clause must be about the merge (PR 1308 security review).
  return merges.length > 0 && merges.every((c) => ORDER_CUE.test(c) || STATE_CLAUSE.test(c));
};

/**
 * What the read PR states say (AI-1431): `known` the text names PRs and every one was read open or
 * merged; `unsure` it names one that wasn't (closed without merging, a failed or capped read, or no
 * states passed at all, as in the inbox's "Why you"), so the question waits for Andy.
 */
function prFacts(text: string, prs?: PrStates): { known: boolean; unsure: boolean } {
  const named = namedPrs(text);
  if (named.length === 0) return { known: false, unsure: false };
  const known = named.every((n) => {
    const state = prs?.get(n) ?? null;
    return state === "open" || state === "merged";
  });
  return { known, unsure: !known };
}

/**
 * Whether the question only orders work, and whether its answer only waits (AI-1419); with read
 * PR states (AI-1431); `unsure` when a named PR wasn't read as open or merged, which never lifts.
 */
function ticketOrder(
  cost: GapCost,
  text: string,
  answer: string,
  prs?: PrStates,
): { ordering: boolean; waits: boolean; unsure: boolean } {
  const { known, unsure } = prFacts(text, prs);
  if (unsure) return { ordering: ordersWork(text), waits: false, unsure };
  // "Build this after it" counts only beside a merge clause (PR 1308 security review).
  const after = known && /merg/i.test(text) && buildsAfter(text, answer);
  const onlyOrders = onlyWaits(text, answer) || after;
  // The PR-state path counts only when the whole answer waits or builds after (AI-1454).
  // The PR-state lift asks nothing else, whichever answer path (PR 1308 security review).
  const byState =
    known &&
    onlyOrders &&
    isWholeWait(answer) &&
    !secondAsk(questionOf(text, answer)) &&
    ordersByPrState(text);
  const ordering = ordersWork(text) || byState;
  const waits = ordering && !ANDYS_COSTS.has(cost) && onlyOrders;
  return { ordering, waits, unsure };
}

/**
 * Why one question waits for Andy, whatever the ticket's size, risk or confidence; null: Autopilot
 * may answer it. A question with no cost rating waits: only refine sets one, so a question an
 * agent asked through MCP or the ask route never gets answered on its own (ADR-0570). `text`
 * is the question and answer the keyword guard reads; `answer` alone is read for a task for Andy.
 */
export function answerHold(
  cost: GapCost | null,
  text = "",
  answer = "",
  prs?: PrStates,
): AnswerHold | null {
  if (cost === null) return "no_cost_rating";
  const { ordering, waits, unsure } = ticketOrder(cost, text, answer, prs);
  if ((cost === "facts" && !waits) || ASKS_ANDY.some((r) => r.test(answer))) return "facts_needed";
  const small = cost === "spend" && smallSpend(text, answer);
  if (ANDYS_COSTS.has(cost) && !small) return "costly_answer";
  if (sensitive(small ? text.replace(SPEND_WORDS, " ") : text, ordering)) return "sensitive_answer";
  // A named PR not read as open or merged: it may be closed, so waiting may never end (AI-1431).
  if (unsure) return "facts_needed";
  return addsToWait(text, answer) ? "answer_needed" : null;
}

/** The keyword guard; merge words are skipped where the question only orders work. */
function sensitive(read: string, ordering: boolean): boolean {
  const unmerged = ordering
    ? read.replace(/merg\w*/gi, " ")
    : read.replace(ORDERING, (m) => m.replace(/merg\w*/gi, " "));
  return MERGE_RULES.test(read) || SENSITIVE.test(unmerged);
}

/** One line the UI and MCP share: "Size up to M", or "Any size". */
export function toleranceText(t: Tolerance): string {
  return t.size ? `Size up to ${t.size}` : "Any size";
}
