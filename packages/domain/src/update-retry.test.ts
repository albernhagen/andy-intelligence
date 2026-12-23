import { describe, expect, it } from "vitest";
import { UPDATE_RETRY_RULES, updateFailureNote, updateRetryAt } from "./update-retry";

/** AI-1059: a failed automatic update is retried once, only for a cause that clears on its own. */

const NOW = new Date("2026-12-23T00:00:00.000Z");
const RESET = new Date("2026-12-23T00:20:00.000Z");

describe("updateRetryAt", () => {
  it("GivenGitHubsLimit_WhenTheFirstTryFails_ThenTheRetryIsAMinutePastTheReset", () => {
    expect(updateRetryAt("rate_limit", 1, NOW, RESET)?.toISOString()).toBe(
      "2026-12-23T00:21:00.000Z",
    );
    // No reset known: 15 minutes out, plus the margin.
    expect(updateRetryAt("rate_limit", 1, NOW, null)?.toISOString()).toBe(
      "2026-12-23T00:16:00.000Z",
    );
  });

  it("GivenARedDefaultBranch_WhenTheFirstTryFails_ThenTheRetryIsAnHourOut", () => {
    expect(updateRetryAt("red_main", 1, NOW, null)?.toISOString()).toBe("2026-12-23T01:00:00.000Z");
  });

  it("GivenTheRetryOrACauseThatDoesntClear_WhenItFails_ThenThereIsNoRetry", () => {
    expect(updateRetryAt("rate_limit", 2, NOW, RESET)).toBeNull();
    expect(updateRetryAt("red_main", 2, NOW, null)).toBeNull();
    expect(updateRetryAt("other", 1, NOW, RESET)).toBeNull();
  });

  it("GivenEveryCause_WhenItsRuleIsRead_ThenOnlyTheLimitAndARedMainRetry", () => {
    const retried = Object.entries(UPDATE_RETRY_RULES)
      .filter(([, r]) => r.retry)
      .map(([c]) => c);
    expect(retried).toEqual(["rate_limit", "red_main"]);
  });
});

describe("updateFailureNote", () => {
  it("GivenEachState_WhenNoted_ThenTheCauseAndTheRetryAreNamed", () => {
    const f = { cause: "red_main" as const, error: "failing checks: ci", retried: false };
    expect(updateFailureNote({ ...f, retryAt: "T" })).toBe(
      "the update PR couldn't open: the repo's default branch is red: failing checks: ci; the App tries once more at T",
    );
    expect(updateFailureNote({ ...f, retryAt: null, retried: true })).toContain(
      "isn't retried again",
    );
    expect(updateFailureNote({ ...f, retryAt: null })).toContain("the retry couldn't be queued");
    expect(updateFailureNote({ ...f, cause: "other", retryAt: null })).toMatch(/not retried$/);
  });
});
