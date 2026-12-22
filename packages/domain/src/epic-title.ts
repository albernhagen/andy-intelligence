/**
 * How every planning step titles an epic (AI-641): a plan change's new epics, an epic
 * breakdown's Split and New's sort. The board's
 * epic headers, the roadmap and Needs-you show the title alone, so it has to read as the outcome
 * at a glance. Its procedure twin (`platform/procedures/plan-epic.md`) says the same.
 */

/** The longest epic title the rule asks for; the schemas' own caps stay looser. */
export const EPIC_TITLE_MAX = 60;

/** The rule, as a clause each prompt puts after `title:`. */
export const EPIC_TITLE_RULE = `a short outcome title, 3 to 7 words and at most ${EPIC_TITLE_MAX} characters: verb first, sentence case, what someone can do when it ships ("Group the board by epic", not "Board epic grouping improvements and polish"), using the brief's own term for each thing, one term per concept; no ticket key, milestone number, "Epic:" prefix or trailing period`;
