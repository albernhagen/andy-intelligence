import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const runbook = readFileSync(
  new URL("../../../docs/runbooks/ticket-core.md", import.meta.url),
  "utf8",
);
const steps = runbook.split("### What a real restore adds")[1]!.split("\n## ")[0]!;

describe("the runbook's real restore", () => {
  it("GivenAPullRequestOpenedSinceTheBackup_WhenRead_ThenItIsLinkedBeforeAnythingCanBuildItsTicket", () => {
    const order = [
      "Don't retry it before step 8",
      // A hand move adds no link, and an unlinked ticket in review is moved to Done: reopen.
      "gh pr close <number>",
      "gh pr reopen <number>",
      "shows the PR and **In review**",
      "retry the failed starts of tickets with no open or merged PR",
      "gh workflow enable agent-run.yml",
    ].map((text) => steps.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
