import {
  ConfigProposalDiff,
  type CodeHost,
  InMemoryCodeHost,
  InMemoryReviewFindingSource,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  ReviewFinding,
} from "@andy/contracts";
import { ProposingConfigChangeStore } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigProposals } from "./config-proposals";
import { OPEN_RULES_PRS_MAX } from "./config-proposals-open-pr";
import { ruleText } from "./config-proposals-pr";

/** AI-1043: an accept opens no second PR for a rule an open `agent-rules/` PR already adds. */

const NOW = new Date("2026-11-12T12:00:00.000Z");
const REPO = "albernhagen/andy-intelligence";
const ANDY = "user:uid-1";
const KINDS = ["missing-test", "unsafe-input"];

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const findings = new InMemoryReviewFindingSource();
  const changes = new ProposingConfigChangeStore();
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  host.files.set("AGENTS.md", "# Agent rules\n");
  // Like the real host: a branch of an opened proposal holds its file's content.
  const branchReads = { fail: null as Error | null };
  const readDefault = host.readFile.bind(host);
  vi.spyOn(host as CodeHost, "readFile").mockImplementation(async (fullName, path, ref) => {
    if (branchReads.fail && ref.startsWith("agent-rules/")) throw branchReads.fail;
    const opened = host.proposals.find((p) => p.proposal.branch === ref);
    return opened?.proposal.path === path ? opened.proposal.content : readDefault(fullName, path);
  });
  let n = 0;
  const service = new ConfigProposals(
    tracker,
    findings,
    changes,
    () => NOW,
    () => `cc-${++n}`,
    undefined,
    null,
    undefined,
    host,
  );
  for (const kind of KINDS) {
    findings.add(
      ...[1, 2, 3].map((p) =>
        ReviewFinding.parse({
          projectId: project.id,
          repo: REPO,
          pullNumber: p,
          reviewer: "adversarial",
          severity: "should-fix",
          kind,
          title: `Finding on #${p}`,
          file: "x.ts",
          headSha: "abc1234",
          recordedAt: new Date(NOW.getTime() - (100 - p) * 60_000).toISOString(),
        }),
      ),
    );
  }
  await service.sweep(project.id);
  const rule = async (id: string) =>
    ruleText(ConfigProposalDiff.parse((await changes.get(id))?.diff));
  /** An open App PR adding `rules` to AGENTS.md, as an earlier accept left it. */
  const openPr = async (branch: string, ...rules: string[]) => {
    const opened = await host.proposeFile(REPO, {
      branch,
      path: "AGENTS.md",
      content: ["# Agent rules", ...rules].join("\n\n") + "\n",
      title: "AI: Add a rule to AGENTS.md",
      message: "AI: Add a rule to AGENTS.md",
      body: "Earlier accept.",
    });
    return opened!;
  };
  return { service, changes, host, projectId: project.id, rule, openPr, branchReads };
}

describe("openRulesPr with open agent-rules PRs (AI-1043)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAnOpenPrAddingTheRule_WhenAccepted_ThenNoSecondPrAndTheChangeLinksTheOpenPr", async () => {
    const { service, host, rule, openPr } = await setup();
    const open = await openPr("agent-rules/old-11111111", await rule("cc-1"));

    const decided = await service.decide("cc-1", "accepted", ANDY);

    expect(host.proposals).toHaveLength(1);
    expect(decided).toMatchObject({
      status: "accepted",
      pullRequest: { number: open.number, url: open.url },
    });
  });

  it("GivenOpenPrsAddingOnlySomeRules_WhenAcceptedTogether_ThenOnePrWithTheRestAndEachLinksItsPr", async () => {
    const { service, host, rule, openPr } = await setup();
    const open = await openPr("agent-rules/old-11111111", await rule("cc-1"));

    const result = await service.decideMany(["cc-1", "cc-2"], "accepted", ANDY);

    expect(host.proposals).toHaveLength(2);
    const opened = host.proposals[1]!;
    expect(opened.proposal.content).toContain(await rule("cc-2"));
    expect(opened.proposal.content).not.toContain(await rule("cc-1"));
    expect(opened.proposal.title).toContain("unsafe-input");
    expect(result.pullRequest?.number).toBe(opened.opened.number);
    expect(result.changes.map((c) => [c.id, c.status, c.pullRequest?.number])).toEqual([
      ["cc-1", "accepted", open.number],
      ["cc-2", "accepted", opened.opened.number],
    ]);
  });

  it("GivenTheOpenPrListCannotBeRead_WhenAccepted_ThenRefusedAndNoPr", async () => {
    const { service, host, changes } = await setup();
    vi.spyOn(host, "listOpenPullRequests").mockRejectedValue(new Error("502 Bad Gateway"));

    await expect(service.decide("cc-1", "accepted", ANDY)).rejects.toMatchObject({
      code: "not_acceptable",
      message: expect.stringContaining("open agent-rules PRs can't be read"),
    });
    expect(host.proposals).toEqual([]);
    expect((await changes.get("cc-1"))?.status).toBe("pending");
  });

  it("GivenTheFileOnAnOpenPrBranchCannotBeRead_WhenAccepted_ThenRefusedAndNoSecondPr", async () => {
    const { service, host, openPr, rule, branchReads } = await setup();
    await openPr("agent-rules/old-11111111", await rule("cc-2"));
    branchReads.fail = new Error("502 Bad Gateway");

    await expect(service.decide("cc-1", "accepted", ANDY)).rejects.toThrow(
      /AGENTS\.md on agent-rules\/old-11111111 can't be read/,
    );
    expect(host.proposals).toHaveLength(1);
  });

  it("GivenMoreOpenAgentRulesPrsThanTheCap_WhenAccepted_ThenRefusedNamingTheLimit", async () => {
    const { service, host, openPr } = await setup();
    for (let i = 0; i <= OPEN_RULES_PRS_MAX; i++) await openPr(`agent-rules/old-${i}`, `rule ${i}`);

    await expect(service.decide("cc-1", "accepted", ANDY)).rejects.toThrow(
      new RegExp(`more than ${OPEN_RULES_PRS_MAX} open agent-rules PRs`),
    );
    expect(host.proposals).toHaveLength(OPEN_RULES_PRS_MAX + 1);
  });

  it("GivenAClosedPrAddingTheRule_WhenAccepted_ThenANewPrOpens", async () => {
    const { service, host, rule, openPr } = await setup();
    const closed = await openPr("agent-rules/old-11111111", await rule("cc-1"));
    host.closedProposals.add(closed.number);

    const decided = await service.decide("cc-1", "accepted", ANDY);

    expect(host.proposals).toHaveLength(2);
    expect(decided.pullRequest?.number).toBe(host.proposals[1]!.opened.number);
  });

  it("GivenAnOpenPrAddingTheRule_WhenAndysAcceptRunsInTheBackground_ThenItLinksTheOpenPr", async () => {
    const { service, host, rule, openPr, projectId } = await setup();
    service.queueAcceptsOn(new InMemoryWatchdogQueue());
    const open = await openPr("agent-rules/old-11111111", await rule("cc-1"));

    expect((await service.decideMany(["cc-1"], "accepted", ANDY)).queued).toBe(true);
    expect(await service.finishAccept(projectId, "cc-1")).toBe("accepted");

    expect(host.proposals).toHaveLength(1);
    expect((await service.get("cc-1")).pullRequest?.number).toBe(open.number);
  });

  it("GivenAnOpenPrAddingTheRule_WhenAutopilotAccepts_ThenItLinksTheOpenPr", async () => {
    const { service, host, rule, openPr } = await setup();
    service.queueAcceptsOn(new InMemoryWatchdogQueue());
    const open = await openPr("agent-rules/old-11111111", await rule("cc-1"));

    const result = await service.decideMany(["cc-1"], "accepted", "autopilot");

    expect(host.proposals).toHaveLength(1);
    expect(result.pullRequest?.number).toBe(open.number);
    expect(result.changes[0]?.pullRequest?.number).toBe(open.number);
  });

  it("GivenNoRuleIsNew_WhenAccepted_ThenTheOpenPrListIsNotRead", async () => {
    const { service, host, rule } = await setup();
    host.files.set("AGENTS.md", `# Agent rules\n\n${await rule("cc-1")}\n`);
    const list = vi.spyOn(host, "listOpenPullRequests");

    const decided = await service.decide("cc-1", "accepted", ANDY);

    expect(list).not.toHaveBeenCalled();
    expect(decided).toMatchObject({ status: "accepted", pullRequest: null });
  });
});
