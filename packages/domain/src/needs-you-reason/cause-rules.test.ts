import { describe, expect, it } from "vitest";
import { NeedsYouCause } from "@andy/contracts";
import { CAUSE_RULES } from "./cause-rules";
import { FAILED_TASK_RULES } from "./failed-tasks";
import { PLATFORM_RULES } from "./platform";
import { PR_MERGE_RULES } from "./pr-merge";
import { QUESTION_RULES } from "./questions";

describe("CAUSE_RULES (AI-1398)", () => {
  it("GivenEachKindsRules_WhenGathered_ThenEveryCauseIsInExactlyOneKind", () => {
    const kinds = [FAILED_TASK_RULES, PLATFORM_RULES, PR_MERGE_RULES, QUESTION_RULES];
    const causes = kinds.flatMap((rules) => Object.keys(rules));
    // A cause in two kinds would let the later spread hide the earlier rule.
    expect(new Set(causes).size).toBe(causes.length);
    expect([...causes].sort()).toEqual([...NeedsYouCause.options].sort());
    expect(Object.keys(CAUSE_RULES).sort()).toEqual([...NeedsYouCause.options].sort());
  });
});
