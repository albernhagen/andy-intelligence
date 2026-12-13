/**
 * The one in, one out rule (AI-771): stops the product growing back after the simplification
 * (epic AI-764). Every step that drafts or refines a ticket applies it: the refine chat and the
 * epic breakdown chat here, and their procedure twins (`platform/procedures/refine.md`,
 * `plan-epic.md`). `AGENTS.md`, the managed projects' `template/AGENTS.md.template` and the
 * adversarial review (`platform/procedures/adversarial-review.md`) say the same.
 */

/** What counts as growth: each kind of thing the rule covers. */
export const ONE_IN_ONE_OUT_KINDS = [
  "a screen",
  "a sidebar link",
  "a setting",
  "a store",
  "a model step",
  "an MCP tool",
  "a Needs-you reason",
] as const;

/** The rule in one sentence, as each prompt carries it. */
export const ONE_IN_ONE_OUT_RULE = `One in, one out: a ticket that adds ${ONE_IN_ONE_OUT_KINDS.slice(0, -1).join(", ")} or ${ONE_IN_ONE_OUT_KINDS.at(-1)} names in its body what it replaces, or says in one line why nothing can go.`;
