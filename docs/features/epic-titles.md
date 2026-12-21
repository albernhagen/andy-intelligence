# Epic titles

Every planning step that names an epic asks for the same title format, so the board's epic headers, the roadmap and Needs-you read at a glance (AI-641).

**The rule:** 3 to 7 words, at most 60 characters, verb first, sentence case, what someone can do when it ships, in the brief's own terms (one term per concept). No ticket key, milestone number, "Epic:" prefix or trailing period. Example: "Group the board by epic", not "Board epic grouping improvements and polish".

**How it works:** the rule is one constant, `EPIC_TITLE_RULE` (`packages/domain/src/epic-title.ts`), included in the model prompts that draft a plan change's epics and an epic breakdown's Split. The agent-run procedure `plan-epic.md` says the same.

**How to use:** nothing to set. Titles drafted from now on follow it; existing epics keep their titles (rename one in its panel).
