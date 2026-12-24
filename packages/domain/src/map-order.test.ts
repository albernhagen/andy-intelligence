import { describe, expect, it } from "vitest";
import { CAUSE_ADVICE } from "./needs-you-advice";
import { CAUSE_RULES, FAILURE_CAUSE_LABEL, RUN_RESTART } from "./needs-you-reason";
import { ROUTINE_CAUSES } from "./needs-you-summary";
import { SYNC_WAIT_WORDS } from "./status-line";

// AI-1209: maps keyed by a kind that grows keep their keys sorted, so two PRs that each add a
// different kind insert at different places instead of both appending after the last entry.
// Insert a new key where it sorts; the `Record<kind, …>` type still refuses a missing kind.
const MAPS: Record<string, object> = {
  CAUSE_ADVICE,
  CAUSE_RULES,
  FAILURE_CAUSE_LABEL,
  ROUTINE_CAUSES,
  RUN_RESTART,
  SYNC_WAIT_WORDS,
};

describe("map key order (AI-1209)", () => {
  it.each(Object.entries(MAPS))("Given%s_WhenRead_ThenKeysAreSorted", (_name, map) => {
    const keys = Object.keys(map);
    expect(keys).toEqual([...keys].sort());
  });
});
