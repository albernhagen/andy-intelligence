import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  LIVE_CHECK_LIMITS,
  type FakePullRequest,
  type LiveCheckRead,
  type Project,
  type Repo,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { liveCheckReader } from "./live-check-evidence";

/** AI-1468 (ADR-0733): what a live check may read, and what a public workflow log never shows. */
const repo = (fullName: string, isPrivate: boolean): Repo => ({
  fullName,
  defaultBranch: "main",
  private: isPrivate,
  url: `https://github.com/${fullName}`,
});
const SHA = "a".repeat(40);
const pr = (number: number, title: string): FakePullRequest => ({
  pullRequest: {
    number,
    state: "open",
    draft: false,
    title,
    bodyFirstLine: "",
    fromFork: false,
    intoDefaultBranch: true,
    headRef: "agent/AI-1/x",
    headSha: SHA,
    baseRef: "main",
    url: `https://github.com/acme/app/pull/${number}`,
  },
  files: { items: [], complete: true },
  checks: {
    items: [{ name: "ci", status: "completed", conclusion: "success", sourceId: null }],
    complete: true,
  },
  commits: { items: [{ sha: SHA, author: "agent" }], complete: true },
});

const httpError = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } });
const LIMIT_HEADERS = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" };

describe("liveCheckReader", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let ai: Project;
  let medi: Project;
  let readable: (projectId: string) => boolean;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    runs = new InMemoryRunStore();
    host = new InMemoryCodeHost([repo("acme/app", false), repo("acme/medi", true)]);
    ai = await tracker.createProject({ name: "Platform", key: "AI", repos: ["acme/app"] });
    medi = await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["acme/medi"] });
    readable = () => true;
    host.pullRequests.set(7, pr(7, "Fix it"));
  });

  const read = async (project: Project, body: string, reads: LiveCheckRead[]) => {
    const made = await tracker.createTicket(project.id, { title: "Check it", body }, "andy");
    const ticket = await tracker.updateTicket(
      project.id,
      made.id,
      { fields: { liveCheck: { reads } } },
      "andy",
    );
    const canRead = vi.fn(async (_actor: string, id: string) => readable(id));
    const reader = liveCheckReader({ tracker, runs, host, canRead });
    return { ...(await reader.read(ticket, project, project.repos[0]!)), canRead };
  };
  const pullRequest = (project: string): LiveCheckRead => ({
    kind: "pull_request",
    project,
    id: "7",
  });
  const task = (projectId: string, ticketId: string | null, prompt = "SECRET PROMPT") =>
    runs.create({
      projectId,
      ticketId,
      step: "fix",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      prompt,
      maxTurns: 1,
    });

  it("GivenATicketRead_WhenRead_ThenItsPrAndTasksComeWithItAndPeoplesWordsDoNot", async () => {
    const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
    const link = { number: 7, url: "https://github.com/acme/app/pull/7", state: "open" as const };
    await tracker.linkPullRequest(ai.id, source.id, link, "system");
    await tracker.addComment(ai.id, source.id, "The fix task pushed", "system");
    await tracker.addComment(ai.id, source.id, "a person's private words", "user:abc");
    await tracker.addComment(ai.id, source.id, "I pushed fffffff", "agent:gone");
    for (let i = 0; i < 5; i += 1) await task(ai.id, source.id);

    const { items, gaps } = await read(ai, "", [{ kind: "ticket", project: "AI", id: source.key }]);

    expect(gaps).toEqual([]);
    expect(items.map((i) => i.source.replace(/task .*/, "task"))).toEqual([
      `Ticket ${source.key}`,
      "AI PR #7",
      ...Array(3).fill("AI agent task"),
      `Ticket ${source.key}: what agents said`,
    ]);
    // What an agent said is only in the item marked as a claim.
    expect(items.filter((i) => i.text.includes("fffffff")).map((i) => i.claim)).toEqual([true]);
    expect(JSON.parse(items[0]!.text).cut).toEqual(["agent tasks"]);
    const all = JSON.stringify(items);
    expect(all).toContain("The fix task pushed");
    expect(all).toContain(SHA);
    expect(all).not.toContain("private words");
    expect(all).not.toContain("SECRET PROMPT");
  });

  it("GivenATicketWhosePrIsInAnotherRepo_WhenRead_ThenThatNumberIsNotReadHere", async () => {
    const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
    const link = { number: 7, url: "https://github.com/acme/other/pull/7", state: "open" as const };
    await tracker.linkPullRequest(ai.id, source.id, link, "system");
    const { items } = await read(ai, "", [{ kind: "ticket", project: "AI", id: source.key }]);
    expect(items.map((i) => i.source)).toEqual([`Ticket ${source.key}`]);
  });

  it("GivenAWorkflowRun_WhenRead_ThenItsResultAndTheEndOfItsLogComeWithIt", async () => {
    const d = (await host.dispatchWorkflow("acme/app", "deploy.yml", {}))!;
    host.runLogs.logs.set(d.id, `${"old line\n".repeat(5_000)}the last line`);
    const { items } = await read(ai, "", [{ kind: "workflow_run", project: "AI", id: d.id }]);
    expect(items).toHaveLength(2);
    expect(items[1]!.text.endsWith("the last line")).toBe(true);
    expect(items[1]!.text.length).toBeLessThanOrEqual(LIVE_CHECK_LIMITS.itemChars);
  });

  it("GivenAPrivateRepoAndAPublicRunLog_WhenRead_ThenNothingOfItIsReadAndOnlyTheTicketNamesIt", async () => {
    const getPullRequest = vi.spyOn(host, "getPullRequest");
    const { items, gaps } = await read(ai, "Look at MEDI-1", [pullRequest("MEDI")]);
    expect(items).toEqual([]);
    expect(getPullRequest).not.toHaveBeenCalled();
    expect(gaps[0]!.text).toContain("file the check in project MEDI");
    expect(gaps[0]!.promptText).not.toMatch(/MEDI/);
  });

  it("GivenARepoWhoseVisibilityIsUnknown_WhenRead_ThenItCountsAsPrivate", async () => {
    vi.spyOn(host, "getRepo").mockImplementation(async (name) => {
      if (name === "acme/medi") throw httpError(403);
      return repo(name, false);
    });
    expect((await read(ai, "Look at MEDI-1", [pullRequest("MEDI")])).items).toEqual([]);
  });

  it("GivenACheckInAPrivateRepo_WhenRead_ThenBothItsOwnAndAPublicRepoAreRead", async () => {
    const own = await read(medi, "See AI-1", [pullRequest("MEDI"), pullRequest("AI")]);
    expect(own.items.map((i) => i.source)).toEqual(["MEDI PR #7", "AI PR #7"]);
  });

  it("GivenAProjectTheTicketDoesNotNameOrItsOwnerCannotRead_WhenRead_ThenTheGapsLookTheSame", async () => {
    const reads = [pullRequest("MEDI")];
    const unnamed = await read(ai, "", reads);
    readable = (id) => id !== "medi";
    const refused = await read(ai, "See MEDI-1", reads);
    expect(refused.canRead).toHaveBeenCalledWith("andy", "medi");
    expect(unnamed.items).toEqual([]);
    expect(refused.items).toEqual([]);
    expect(unnamed.gaps).toEqual(refused.gaps);
  });

  it("GivenAnotherProjectsTaskUnderThisProject_WhenRead_ThenItIsNotFound", async () => {
    const other = await task(medi.id, null);
    const { items, gaps } = await read(ai, "", [
      { kind: "agent_task", project: "AI", id: other.id },
    ]);
    expect(items).toEqual([]);
    expect(gaps[0]!.text).toContain("not found");
  });

  it("GivenLongCommentsAndMoves_WhenRead_ThenTheNewestStayAndTheCutIsSaidFirst", async () => {
    const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
    for (let i = 0; i < 10; i += 1) {
      const text = i === 9 ? "the push was refused" : `${i} ${'"'.repeat(2_000)}`;
      await tracker.addComment(ai.id, source.id, text, "system");
    }
    const { items } = await read(ai, "", [{ kind: "ticket", project: "AI", id: source.key }]);
    const { text } = items[0]!;
    expect(text.length).toBeLessThanOrEqual(LIVE_CHECK_LIMITS.itemChars);
    const about = JSON.parse(text);
    expect(Object.keys(about)[0]).toBe("cut");
    expect(about.cut).toEqual(["comments"]);
    expect(about.comments.at(-1).text).toBe("the push was refused");
    expect(about.comments[0].text).toContain("(cut)");
  });

  it("GivenManyCommitsAndChecks_WhenRead_ThenTheNewestCommitAndTheFailedCheckStay", async () => {
    const big = pr(7, "Fix it");
    const sha = (i: number) => i.toString(16).padStart(40, "0");
    big.commits = {
      items: Array.from({ length: 60 }, (_, i) => ({ sha: sha(i), author: "a".repeat(80) })),
      complete: true,
    };
    big.checks = {
      items: Array.from({ length: 60 }, (_, i) => ({
        name: `${i} ${"n".repeat(80)}`,
        status: "completed" as const,
        conclusion: i === 0 ? ("failure" as const) : ("success" as const),
        sourceId: null,
      })),
      complete: true,
    };
    host.pullRequests.set(7, big);
    const { items } = await read(ai, "", [pullRequest("AI")]);
    expect(items[0]!.text.length).toBeLessThanOrEqual(LIVE_CHECK_LIMITS.itemChars);
    const about = JSON.parse(items[0]!.text);
    expect(about.cut).toEqual(["commits", "checks"]);
    expect(about.commits.at(-1).sha).toBe(sha(59));
    expect(about.checks.at(-1)).toMatchObject({ conclusion: "failure" });
  });

  describe("an agent task's log", () => {
    const executor = (externalId: string) => ({
      kind: "github-actions" as const,
      repo: "acme/app",
      externalId,
      ref: "main",
    });
    const ended = async (ticketId: string, id: string, status: "succeeded" | "failed") => {
      const run = await task(ai.id, ticketId);
      await runs.update(run.id, { executor: executor(id), status, summary: `Pushed by ${id}` }, [
        "queued",
      ]);
      return run;
    };

    it("GivenATicketRead_WhenItsTaskSucceeded_ThenItsAgentJobsLogComesAndItsSummaryIsAClaim", async () => {
      const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
      const run = await ended(source.id, "55", "succeeded");
      host.runLogs.logs.set("55", "the report job");
      host.runLogs.logs.set("55/agent", "remote: push refused");
      const { items } = await read(ai, "", [{ kind: "ticket", project: "AI", id: source.key }]);
      const name = `AI agent task ${run.id}`;
      expect(items.map((i) => i.source)).toEqual([
        `Ticket ${source.key}`,
        name,
        `${name}: end of its \`agent\` job's log`,
        `${name}: what its agent said`,
      ]);
      expect(items[2]!.text).toBe("remote: push refused");
      expect(items[1]!.text).not.toContain("Pushed by 55");
      expect(items[3]).toMatchObject({ claim: true });
    });

    it("GivenAFailedTask_WhenRead_ThenTheFailedJobsLogComesToo", async () => {
      const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
      const run = await ended(source.id, "56", "failed");
      host.runLogs.logs.set("56", "publish: refused");
      host.runLogs.logs.set("56/agent", "all fine");
      const { items } = await read(ai, "", [{ kind: "agent_task", project: "AI", id: run.id }]);
      expect(items.slice(1, 3).map((i) => i.text)).toEqual(["all fine", "publish: refused"]);
    });

    it("GivenAFailureThatQuotesTheAgent_WhenRead_ThenItsWordsAreOnlyInTheClaim", async () => {
      const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
      const run = await ended(source.id, "57", "failed");
      const said = "Pushed abc1234 to the PR";
      const blocker = { kind: "other" as const, detail: said };
      await runs.update(
        run.id,
        {
          failure: { cause: "unknown", evidence: said, platform: false, blocker },
          neededPackages: ["agent-named"],
        },
        ["failed"],
      );
      const { items } = await read(ai, "", [{ kind: "agent_task", project: "AI", id: run.id }]);
      const holding = (words: string) => items.filter((i) => i.text.includes(words));
      expect(items[0]!.text).toContain('"cause": "unknown"');
      expect(holding(said)).toEqual([expect.objectContaining({ claim: true })]);
      expect(holding("agent-named")).toEqual([expect.objectContaining({ claim: true })]);
    });

    const at = (lines: string[]) => lines.map((l) => `2026-12-31T08:00:00.1234567Z ${l}`);
    const step = (name: string, words: string) => [
      `##[group]Run ${name}`,
      "shell: /usr/bin/bash -e {0}",
      "env:",
      `  REPORT: {"status":"succeeded","summary":"${words}"}`,
      "##[endgroup]",
    ];

    it("GivenALogThatPrintsTheAgentsReport_WhenRead_ThenOnlyWhatTheStepsPrintedIsInIt", async () => {
      const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
      const run = await ended(source.id, "57", "succeeded");
      const log = [
        // The start of the log was cut inside a step's env.
        '  REPORT: {"summary":"I pushed fffffff"}',
        ...at([
          "##[endgroup]",
          "remote: push refused",
          ...step("node settle.mjs", "I pushed fffffff"),
          "##[group]Checks",
          "3 passed",
          "##[endgroup]",
          "nothing pushed",
        ]),
      ];
      host.runLogs.logs.set("57/agent", log.join("\r\n"));
      const { items } = await read(ai, "", [{ kind: "agent_task", project: "AI", id: run.id }]);
      const text = items.find((i) => i.source.includes("end of its"))!.text;
      expect(text).not.toContain("fffffff");
      expect(text.replace(/^\S+Z /gm, "").split("\n")).toEqual([
        "remote: push refused",
        "##[group]Run node settle.mjs",
        "##[group]Checks",
        "3 passed",
        "##[endgroup]",
        "nothing pushed",
      ]);
    });

    it("GivenAReportLongerThanAnItem_WhenRead_ThenTheLinesBeforeItStillCome", async () => {
      const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
      const run = await ended(source.id, "58", "succeeded");
      const long = "x".repeat(3 * LIVE_CHECK_LIMITS.itemChars);
      host.runLogs.logs.set(
        "58/agent",
        at(["remote: push refused", ...step("node settle.mjs", long)]).join("\n"),
      );
      const { items } = await read(ai, "", [{ kind: "agent_task", project: "AI", id: run.id }]);
      expect(items[1]!.text).toContain("remote: push refused");
    });

    it("GivenTheLogReadFails_WhenRead_ThenAnOutageThrowsAndARefusalIsAGap", async () => {
      const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
      const run = await ended(source.id, "59", "succeeded");
      const reads: LiveCheckRead[] = [{ kind: "agent_task", project: "AI", id: run.id }];
      const failing = vi.spyOn(host, "workflowRunLog").mockRejectedValue(httpError(503));
      await expect(read(ai, "", reads)).rejects.toMatchObject({ status: 503 });
      failing.mockRejectedValue(httpError(403));
      const { items, gaps } = await read(ai, "", reads);
      expect(items[0]!.source).toBe(`AI agent task ${run.id}`);
      expect(gaps[0]!.text).toContain("no log to read (`agent` job's log)");
    });

    it("GivenMoreLogsThanThePromptHolds_WhenRead_ThenTheRestAreNamedAndNotFetched", async () => {
      const reads: LiveCheckRead[] = [];
      for (let t = 0; t < 3; t += 1) {
        const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
        for (let i = 0; i < 3; i += 1) await ended(source.id, `${t}${i}`, "succeeded");
        reads.push({ kind: "ticket", project: "AI", id: source.key });
      }
      const { gaps } = await read(ai, "", reads);
      expect(host.runLogs.reads).toHaveLength(7);
      expect(gaps.filter((g) => g.text.includes("its log wasn't read"))).toHaveLength(2);
    });
  });

  it.each([
    ["an outage", httpError(503)],
    ["its limit", httpError(403, LIMIT_HEADERS)],
  ])("GivenGitHubFailsFor %s_WhenRead_ThenItThrowsAndNamesNoGap", async (_, err) => {
    const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
    const link = { number: 7, url: "https://github.com/acme/app/pull/7", state: "open" as const };
    await tracker.linkPullRequest(ai.id, source.id, link, "system");
    const failing = vi.spyOn(host, "getPullRequest").mockRejectedValue(err);
    await expect(read(ai, "", [pullRequest("AI")])).rejects.toBe(err);
    const viaTicket: LiveCheckRead = { kind: "ticket", project: "AI", id: source.key };
    await expect(read(ai, "", [viaTicket])).rejects.toBe(err);
    failing.mockRestore();
    vi.spyOn(host, "getRepo").mockRejectedValue(err);
    await expect(read(ai, "", [pullRequest("AI")])).rejects.toBe(err);
  });

  it("GivenItsOwnReposVisibilityIsUnknown_WhenRead_ThenTheGapDoesNotSendTheCheckToItsOwnProject", async () => {
    vi.spyOn(host, "getRepo").mockResolvedValue(null);
    const { items, gaps } = await read(ai, "", [pullRequest("AI")]);
    expect(items).toEqual([]);
    expect(gaps[0]!.text).toContain("doesn't say whether acme/app is public");
    expect(gaps[0]!.text).not.toContain("file the check");
  });

  it("GivenOneReadFails_WhenRead_ThenTheRestStillComeAndTheGapSaysSo", async () => {
    const source = await tracker.createTicket(ai.id, { title: "The fix" }, "andy");
    vi.spyOn(host, "getPullRequest").mockRejectedValue(httpError(403));
    const { items, gaps } = await read(ai, "", [
      pullRequest("AI"),
      { kind: "ticket", project: "AI", id: source.key },
      { kind: "pull_request", project: "AI", id: "not-a-number" },
    ]);
    expect(items.map((i) => i.source)).toEqual([`Ticket ${source.key}`]);
    expect(gaps.map((g) => g.text)).toEqual([
      "AI PR #7: reading it failed",
      "AI PR #not-a-number: not found",
    ]);
  });
});
