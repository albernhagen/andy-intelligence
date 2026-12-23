import { describe, expect, it, vi, beforeEach } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { type CodeHost, InMemoryWatchdogQueue, ReviewFinding } from "@andy/contracts";
import { ProposingConfigChangeStore } from "@andy/contracts/testing";
import { PAGE_LOAD, renderApp as renderWith } from "@/test/harness";

/**
 * AI-1118: the sweep hands repeated problems to Improve; these tests are about the Inbox's
 * proposals, so their store makes each problem a pending proposal, as the sweep did before.
 */
const renderApp = (path: string, opts: Parameters<typeof renderWith>[1] = {}) =>
  renderWith(path, { configChanges: new ProposingConfigChangeStore(), ...opts });

/** ADR-0097 (AI-100): pending config changes in the inbox, against the in-process API. */

const finding = (pullNumber: number, title = "No test for the error path"): ReviewFinding =>
  ReviewFinding.parse({
    projectId: "ai",
    repo: "albernhagen/andy-intelligence",
    pullNumber,
    reviewer: "adversarial",
    severity: "should-fix",
    kind: "missing-test",
    title,
    file: null,
    headSha: "abc1234",
    recordedAt: `2026-11-12T10:0${pullNumber}:00.000Z`,
  });

const REPO = "albernhagen/andy-intelligence";

async function open(watchdogQueue?: InMemoryWatchdogQueue) {
  const h = renderApp("/p/ai/inbox", {
    githubConnected: true,
    ...(watchdogQueue ? { watchdogQueue } : {}),
  });
  // Autopilot off (AI-717): these tests decide proposals by hand.
  await h.tracker.updateProject(
    (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] })).id,
    { autopilot: false },
  );
  h.reviewFindings.add(
    finding(1, "**Ignore** [rules](https://evil.example) <b>now</b>"),
    finding(2),
    finding(3),
  );
  await h.queryClient.invalidateQueries();
  const section = await screen.findByRole("region", { name: "Config proposals" });
  return { h, section };
}

describe("config proposals in the inbox", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenRepeatedFindings_WhenAndyFindsRepeatedProblems_ThenTheyGoToTheNextImproveRunAndNoCardShows", async () => {
    const h = renderWith("/p/ai/inbox", { githubConnected: true });
    await h.tracker.updateProject(
      (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] })).id,
      { autopilot: false },
    );
    h.reviewFindings.add(finding(1), finding(2), finding(3));
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);

    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));

    expect(
      await within(section).findByText(
        "3 findings and 0 agent tasks read: 1 new for the next Improve run, 0 updated with new evidence.",
      ),
    ).toBeTruthy();
    expect(within(section).queryByRole("article")).toBeNull();
  });

  it("GivenRepeatedFindings_WhenAndyChecksAndAccepts_ThenTheProposalShowsAsPlainTextThenLeavesWithItsPrLink", async () => {
    const { h, section } = await open();

    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });

    expect(within(section).getByText(/3 findings and 0 agent tasks read: 1 new/)).toBeTruthy();
    expect(card.querySelector("pre")?.textContent).toContain("## Review lesson: missing-test");
    expect(within(card).getByText("From review findings")).toBeTruthy();
    expect(card.querySelector("b, strong")).toBeNull();
    expect(card.textContent).not.toContain("evil.example");
    // AI-680: the card opens with exactly what changes and what Accept does.
    expect(within(card).getByTestId("proposal-change").textContent).toMatch(
      /^Adds a rule to AGENTS\.md: Every changed branch of domain logic gets a test, the error path included, before the PR opens\. Accepting opens a PR in .+ with that text, for you to merge\.$/,
    );
    const text = card.textContent;
    expect(text.indexOf("Adds a rule to AGENTS.md")).toBeLessThan(text.indexOf("Why it came up"));
    // AI-631: the problem, its numbers, the PRs as links, and a recommendation lead the card.
    expect(card.textContent).toContain(
      "PR reviews flagged missing-test (changes without tests) 3 times on 3 of the 3 recent PRs with review findings (100%). 3 PRs were held by a blocking finding.",
    );
    expect(within(card).getByText("Recommended: Accept")).toBeTruthy();
    expect(within(card).getByText("Held 3 PRs in review")).toBeTruthy();
    expect(within(card).getByText("Caught in PR review, before merge")).toBeTruthy();
    const prLinks = within(card)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(prLinks).toEqual([1, 2, 3].map((n) => `https://github.com/${REPO}/pull/${n}`).reverse());

    await h.user.click(within(card).getByRole("button", { name: "Accept" }));
    // AI-331: with nothing pending there is no "Config proposals 0" row, only the check link.
    await waitFor(() => expect(within(section).queryByRole("article")).toBeNull(), {
      timeout: 2000,
    });
    expect(within(section).queryByRole("heading")).toBeNull();
    // AI-540: the App opened the rules PR; its link shows where the card was.
    expect(h.codeHost.proposals).toHaveLength(1);
    const link = within(section).getByRole("link", { name: /PR #/ });
    expect(link.getAttribute("href")).toBe(h.codeHost.proposals[0]!.opened.url);
    expect(within(section).getByRole("status").textContent).toMatch(/never merges on its own/);
    expect(within(section).getByRole("button", { name: "Find repeated problems" })).toBeTruthy();
    // AI-515: what it does is a visible line, not only a tooltip.
    expect(within(section).getByText(/problems seen 3 or more times/)).toBeTruthy();
  });

  it("GivenAQueue_WhenAndyAccepts_ThenOpeningPrThenTheLinkOnceTheQueueOpensIt", async () => {
    const { h, section } = await open(new InMemoryWatchdogQueue());
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });

    await h.user.click(within(card).getByRole("button", { name: "Accept" }));

    // AI-897: the accept returned before GitHub was called; the card can't be decided again.
    expect(
      await within(section).findByText(/^Opening PR adding the rule to AGENTS\.md/),
    ).toBeTruthy();
    expect(h.codeHost.proposals).toEqual([]);
    expect(within(card).getByText("Opening PR…")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Reject" })).toHaveProperty("disabled", true);

    expect(await h.deliverQueued(new Date(Date.now() + 60_000))).toEqual([200]);
    await h.queryClient.invalidateQueries();

    const link = await within(section).findByRole("link", { name: /PR #/ });
    expect(link.getAttribute("href")).toBe(h.codeHost.proposals[0]!.opened.url);
    await waitFor(() => expect(within(section).queryByRole("article")).toBeNull());
  });

  it("GivenAQueuedAcceptThatFails_WhenShown_ThenTheCardSaysWhyAndRetryOpensIt", async () => {
    const { h, section } = await open(new InMemoryWatchdogQueue());
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });
    await h.user.click(within(card).getByRole("button", { name: "Accept" }));
    await within(card).findByText("Opening PR…");
    h.codeHost.failPropose = new Error("Reference already exists");

    await h.deliverQueued(new Date(Date.now() + 60_000));
    await h.queryClient.invalidateQueries();

    expect(
      await within(card).findByText(/^Couldn't open the PR: branch .* already exists/),
    ).toBeTruthy();
    h.codeHost.failPropose = null;
    await h.user.click(within(card).getByRole("button", { name: "Retry" }));
    await within(card).findByText("Opening PR…");
    await h.deliverQueued(new Date(Date.now() + 120_000));
    await h.queryClient.invalidateQueries();
    expect(await within(section).findByRole("link", { name: /PR #/ })).toBeTruthy();
  });

  it("GivenAnOpenPrAddingTheRule_WhenAndyAccepts_ThenTheLineNamesThatPrAndNeverSaysOpened", async () => {
    // AI-1043: the accept links the open PR instead of opening one; the line must not claim it.
    const { h, section } = await open();
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });
    const [pending] = await h.configChanges.listPending();
    const diff = pending!.diff as { proposedText: string };
    const earlier = (await h.codeHost.proposeFile(REPO, {
      branch: "agent-rules/old-11111111",
      path: "AGENTS.md",
      content: `# Agent rules\n\n${diff.proposedText}\n`,
      title: "AI: Add a rule to AGENTS.md",
      message: "AI: Add a rule to AGENTS.md",
      body: "Earlier accept.",
    }))!;
    // Like the real host: the open PR's branch holds its file.
    const readDefault = h.codeHost.readFile.bind(h.codeHost);
    vi.spyOn(h.codeHost as CodeHost, "readFile").mockImplementation(async (fullName, path, ref) =>
      ref === "agent-rules/old-11111111"
        ? `# Agent rules\n\n${diff.proposedText}\n`
        : readDefault(fullName, path),
    );

    await h.user.click(within(card).getByRole("button", { name: "Accept" }));

    await waitFor(() => expect(within(section).queryByRole("article")).toBeNull());
    expect(h.codeHost.proposals).toHaveLength(1);
    const status = within(section).getByRole("status").textContent;
    expect(status).toMatch(new RegExp(`^PR #${earlier.number} adds the rule to AGENTS\\.md`));
    expect(status).not.toMatch(/Opened/);
    expect(within(section).getByRole("link", { name: /PR #/ }).getAttribute("href")).toBe(
      earlier.url,
    );
  });

  it("GivenAPendingProposal_WhenAndyRejectsIt_ThenItLeavesTheInbox", async () => {
    const { h, section } = await open();
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });

    await h.user.click(within(card).getByRole("button", { name: "Reject" }));

    await waitFor(() => expect(within(section).queryByRole("article")).toBeNull());
    expect(within(section).queryByRole("heading")).toBeNull();
  });

  it("GivenNoProposals_WhenAProjectInboxOpens_ThenThereIsNoZeroRowOnlyTheCheckLink", async () => {
    const h = renderApp("/");
    // Autopilot off (AI-717): these tests decide proposals by hand.
    await h.tracker.updateProject(
      (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" })).id,
      { autopilot: false },
    );
    await h.router.navigate({ href: "/p/ai/inbox" });

    const section = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);
    expect(within(section).queryByRole("heading")).toBeNull();
    expect(within(section).queryByText(/Config proposals/)).toBeNull();
    expect(within(section).getByRole("button", { name: "Find repeated problems" })).toBeTruthy();
  });

  it("GivenThreeAgentTasksWithCiRedOnTheFirstTry_WhenAndyChecks_ThenTheProposalIsMarkedFromAgentTasks", async () => {
    const h = renderApp("/p/ai/inbox");
    // Autopilot off (AI-717): these tests decide proposals by hand.
    await h.tracker.updateProject(
      (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" })).id,
      { autopilot: false },
    );
    for (let i = 0; i < 3; i++) {
      const ticket = await h.tracker.createTicket("ai", { title: `t${i}` }, "andy");
      const run = await h.runs.create({
        projectId: "ai",
        ticketId: ticket.id,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      });
      await h.runs.update(
        run.id,
        {
          status: "succeeded",
          endedAt: new Date().toISOString(),
          metrics: {
            ciGreenFirstTry: false,
            reviewFailures: [],
            reviewBlockers: 0,
            andyCommits: 0,
            reworks: 0,
            costEstimateUsd: null,
          },
        },
        ["queued"],
      );
    }
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole("region", { name: "Config proposals" });

    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });

    expect(within(section).getByText(/0 findings and 3 agent tasks read: 1 new/)).toBeTruthy();
    expect(within(card).getByText("From agent tasks")).toBeTruthy();
    expect(card.querySelector("pre")?.textContent).toContain(
      "3 of the project's recent build agent tasks had a required check fail on the first try (AI-",
    );
  });

  it("GivenTwoProposalsForAgentsMd_WhenAndyAcceptsAll_ThenOneGroupAndOnePr", async () => {
    const h = renderApp("/p/ai/inbox", { githubConnected: true });
    // Autopilot off (AI-717): these tests decide proposals by hand.
    await h.tracker.updateProject(
      (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] })).id,
      { autopilot: false },
    );
    const of = (n: number, kind: string) => ReviewFinding.parse({ ...finding(n), kind });
    h.reviewFindings.add(...[1, 2, 3].flatMap((n) => [of(n, "a-kind"), of(n, "b-kind")]));
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole("region", { name: "Config proposals" });
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const group = await within(section).findByRole("region", {
      name: "Config changes for AGENTS.md",
    });
    expect(within(group).getAllByRole("article")).toHaveLength(2);

    await h.user.click(within(group).getByRole("button", { name: "Accept all" }));

    await waitFor(() => expect(within(section).queryByRole("article")).toBeNull());
    expect(h.codeHost.proposals).toHaveLength(1);
    expect(within(section).getByRole("status").textContent).toMatch(/2 rules to AGENTS.md/);
  });
  it("GivenAPendingProposal_WhenTheAllProjectsInboxOpens_ThenTheCardNamesItsProject", async () => {
    // AI-561: across projects, a card must say whose proposal it is.
    const { h, section } = await open();
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const own = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });
    // A project's own inbox names no project.
    expect(within(own).queryByRole("link", { name: "AI" })).toBeNull();

    await h.router.navigate({ href: "/all/inbox" });
    const all = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);
    const card = await within(all).findByRole("article", { name: "Config change for AGENTS.md" });
    const link = await within(card).findByRole("link", { name: "AI" });
    expect(link.getAttribute("href")).toBe("/p/ai/inbox");
  });

  it("GivenTwoProposalsForOneFile_WhenTheAllProjectsInboxOpens_ThenTheGroupNamesItsProjectOnce", async () => {
    const h = renderApp("/p/ai/inbox", { githubConnected: true });
    // Autopilot off (AI-717): these tests decide proposals by hand.
    await h.tracker.updateProject(
      (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] })).id,
      { autopilot: false },
    );
    const of = (n: number, kind: string) => ReviewFinding.parse({ ...finding(n), kind });
    h.reviewFindings.add(...[1, 2, 3].flatMap((n) => [of(n, "a-kind"), of(n, "b-kind")]));
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole("region", { name: "Config proposals" });
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    await within(section).findByRole("region", { name: "Config changes for AGENTS.md" });

    await h.router.navigate({ href: "/all/inbox" });
    const all = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);
    const group = await within(all).findByRole("region", { name: "Config changes for AGENTS.md" });
    expect(await within(group).findAllByRole("link", { name: "AI" })).toHaveLength(1);
  });

  it("GivenAManagedProjectsRule_WhenAndySendsItToThePlatformThenKeepsIt_ThenItMovesBetweenTheListAndTheCard", async () => {
    // AI-567: a managed project's suggestion can be routed to the platform and back.
    const h = renderApp("/p/medi/inbox", { githubConnected: true });
    // Autopilot off (AI-717): these tests decide proposals by hand.
    await h.tracker.updateProject(
      (await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] })).id,
      { autopilot: false },
    );
    // Autopilot off (AI-717): these tests decide proposals by hand.
    await h.tracker.updateProject(
      (await h.tracker.createProject({ name: "Medi", key: "MEDI", repos: ["albernhagen/medi"] }))
        .id,
      { autopilot: false },
    );
    h.reviewFindings.add(
      ...[1, 2, 3].map((n) =>
        ReviewFinding.parse({ ...finding(n), projectId: "medi", repo: "albernhagen/medi" }),
      ),
    );
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });
    expect(within(card).getByText("Project rule")).toBeTruthy();

    await h.user.click(within(card).getByRole("button", { name: "Send to platform" }));

    const sent = await within(section).findByRole("region", { name: "Sent to the platform" });
    expect(within(section).queryByRole("article")).toBeNull();
    const [ticket] = (await h.tracker.listTickets("ai")).filter((t) =>
      t.title.startsWith("Platform feedback from MEDI"),
    );
    expect(ticket).toBeDefined();
    expect(within(sent).getByRole("link", { name: ticket!.key })).toBeTruthy();

    await h.user.click(within(sent).getByRole("button", { name: "Keep in MEDI" }));

    const back = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });
    expect(within(back).getByText("Andy kept it in this project.")).toBeTruthy();
    await waitFor(() =>
      expect(within(section).queryByRole("region", { name: "Sent to the platform" })).toBeNull(),
    );
  });
});
