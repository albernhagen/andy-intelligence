import { describe, expect, it, vi, beforeEach } from "vitest";
import { screen, within } from "@testing-library/react";
import { InMemoryWatchdogQueue, ReviewFinding } from "@andy/contracts";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/**
 * AI-897 (ADR-0300): with the task queue, Accept returns at once; the inbox shows Opening PR,
 * then the PR link once the queued callback opened it, or why it failed with a Retry.
 */

const REPO = "albernhagen/andy-intelligence";

const finding = (pullNumber: number): ReviewFinding =>
  ReviewFinding.parse({
    projectId: "ai",
    repo: REPO,
    pullNumber,
    reviewer: "adversarial",
    severity: "should-fix",
    kind: "missing-test",
    title: "No test for the error path",
    file: null,
    headSha: "abc1234",
    recordedAt: `2026-11-12T10:0${pullNumber}:00.000Z`,
  });

async function open() {
  const h = renderApp("/p/ai/inbox", {
    githubConnected: true,
    watchdogQueue: new InMemoryWatchdogQueue(),
  });
  await h.tracker.updateProject(
    (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] })).id,
    { autopilot: false },
  );
  h.reviewFindings.add(finding(1), finding(2), finding(3));
  await h.queryClient.invalidateQueries();
  const section = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);
  await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
  const card = await within(section).findByRole("article", {
    name: "Config change for AGENTS.md",
  });
  return { h, section, card };
}

describe("a queued config change accept in the inbox (AI-897)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAQueue_WhenAndyAccepts_ThenOpeningPrShowsThenThePrLink", async () => {
    const { h, section } = await open();

    await h.user.click(within(section).getByRole("button", { name: "Accept" }));

    expect(
      await within(section).findByText(/Opening PR adding the rule to AGENTS\.md/),
    ).toBeTruthy();
    expect(h.codeHost.proposals).toHaveLength(0);

    expect(await h.deliverQueued(new Date(Date.now() + 60_000))).toEqual([200]);
    await h.queryClient.invalidateQueries({ queryKey: ["config-changes", "one"] });

    const link = await within(section).findByRole("link", { name: /PR #/ }, PAGE_LOAD);
    expect(link.getAttribute("href")).toBe(h.codeHost.proposals[0]!.opened.url);
  });

  it("GivenThePrCannotOpen_WhenTheCallbackRuns_ThenTheCardShowsWhyAndRetryOpensIt", async () => {
    const { h, section } = await open();
    await h.user.click(within(section).getByRole("button", { name: "Accept" }));
    await within(section).findByText(/Opening PR adding/);
    h.codeHost.failPropose = new Error("Validation Failed");

    await h.deliverQueued(new Date(Date.now() + 60_000));
    await h.queryClient.invalidateQueries({ queryKey: ["config-changes"] });

    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });
    expect(await within(card).findByText(/Couldn't open the PR: Validation Failed/)).toBeTruthy();
    h.codeHost.failPropose = null;
    await h.user.click(within(card).getByRole("button", { name: "Retry" }));
    await within(section).findByText(/Opening PR adding/);
    await h.deliverQueued(new Date(Date.now() + 60_000));
    await h.queryClient.invalidateQueries({ queryKey: ["config-changes", "one"] });

    expect(await within(section).findByRole("link", { name: /PR #/ }, PAGE_LOAD)).toBeTruthy();
    expect(h.codeHost.proposals).toHaveLength(1);
  });
});
