import { InMemoryWatchdogQueue } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { retryOrFlag, type SettingsRetry } from "./settings-retry";

/** AI-1285: repos GitHub's API limit stopped and repos that ran out of time, side by side. */
describe("retryOrFlag with limited and timed-out repos", () => {
  const NOW = new Date("2026-12-27T10:00:00Z");
  const RESET = new Date("2026-12-27T10:30:00Z");
  const retry = (queue: InMemoryWatchdogQueue | null): SettingsRetry => ({
    queue,
    limitedUntil: () => RESET,
    now: () => NOW,
  });
  const limited = { repo: "a/limited", error: "HTTP 429", limited: true };
  const timedOut = { repo: "a/slow", error: "not done within 1.061 s", result: "timed_out" };
  const flagged: { repo: string; error: string }[][] = [];
  const needsYou = async (rows: { repo: string; error: string }[]) => {
    flagged.push(rows);
    return new Map(rows.map((r) => [r.repo, "WEB-9"]));
  };

  it("GivenOneLimitedAndOneTimedOutRepo_WhenFlagged_ThenOneRetryWaitsForTheResetWithEachRepoText", async () => {
    flagged.length = 0;
    const queue = new InMemoryWatchdogQueue();
    const out = await retryOrFlag([limited, timedOut], 1, () => "web", retry(queue), needsYou);
    const at = "2026-12-27T10:31:00.000Z";
    expect([...queue.queued.values()]).toEqual([
      { kind: "settings_retry", projectId: "web", attempt: 2, at },
    ]);
    expect(out.map((o) => [o.repo, o.error, o.ticket, o.retryAt])).toEqual([
      [
        "a/limited",
        `HTTP 429. GitHub's API limit for the App is used up: the App tries again at ${at}`,
        null,
        at,
      ],
      ["a/slow", `not done within 1.061 s: the App tries again at ${at}`, null, at],
    ]);
    expect(flagged).toEqual([[]]);
  });

  it("GivenATimedOutRepoAndNoQueue_WhenFlagged_ThenItsTicketRowSaysNotDoneInTime", async () => {
    flagged.length = 0;
    const out = await retryOrFlag([timedOut], 1, () => "web", retry(null), needsYou);
    expect(flagged).toEqual([
      [{ ...timedOut, error: "not done in time, try 1: not done within 1.061 s" }],
    ]);
    expect(out).toEqual([{ ...timedOut, ticket: "WEB-9" }]);
  });
});
