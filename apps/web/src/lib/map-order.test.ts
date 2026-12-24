import { describe, expect, it } from "vitest";
import { OUTCOME_TEXT, STEP_TITLE, STEP_VERBS } from "./run-text";
import { SETTING_LABELS, STEP_GROUP_LABELS, STEP_LABELS } from "./settings-labels";

// AI-1209: maps keyed by a kind that grows keep their keys sorted, so two PRs that each add a
// different kind insert at different places instead of both appending after the last entry.
// Insert a new key where it sorts; the `Record<kind, …>` type still refuses a missing kind.
// Option maps (`*_OPTIONS`) keep their order: it is the order people see.
const MAPS: Record<string, object> = {
  OUTCOME_TEXT,
  SETTING_LABELS,
  STEP_GROUP_LABELS,
  STEP_LABELS,
  STEP_TITLE,
  STEP_VERBS,
};

describe("map key order (AI-1209)", () => {
  it.each(Object.entries(MAPS))("Given%s_WhenRead_ThenKeysAreSorted", (_name, map) => {
    const keys = Object.keys(map);
    expect(keys).toEqual([...keys].sort());
  });
});
