import { InMemoryCodeHost, InMemoryWorkTracker, type PullRequestState } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { SectionEditService } from "./section-edits";

/** AI-1304: the docs PR keeps a fuller brief answer and says so in its description. */

const REPO = "albernhagen/medi";
const OWNER = "user:andy-uid";
const T0 = new Date("2026-12-27T08:00:00.000Z");
const USERS = "Andy first, then backcountry skiers. They read avalanche.org centers.";
const BRIEF = [
  "# Project brief — Medi",
  "## Idea",
  "A morning page.",
  "## Users and business",
  `- **Users:** ${USERS}\n- **Business:** Personal.`,
  "",
].join("\n\n");
const LONG = Array.from(
  { length: 30 },
  (_, i) => `- **Group ${i}**, people who read the page.`,
).join("\n");

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  await tracker.createProject({ name: "Medi", key: "MED", repos: [REPO] });
  host.files.set("docs/product/brief.md", BRIEF);
  const edits = new SectionEditService(
    tracker,
    host,
    () => T0,
    () => "abc123",
    async () => InMemoryCodeHost.APP_LOGIN,
  );
  return { tracker, host, edits };
}

const setPr = (host: InMemoryCodeHost, number: number, state: PullRequestState, body: string) =>
  host.pullRequests.set(number, {
    pullRequest: {
      number,
      state,
      draft: false,
      title: "MED: Product and architecture sections",
      bodyFirstLine: "",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: "docs/med-x",
      headSha: "h1",
      baseRef: "main",
      url: `https://github.com/${REPO}/pull/${number}`,
    },
    files: { items: [], complete: true },
    checks: { items: [], complete: true },
    commits: { items: [{ sha: "h1", author: InMemoryCodeHost.APP_LOGIN }], complete: true },
    details: { body, mergedBy: null, mergedAt: null },
  });

describe("docs PR and a fuller brief", () => {
  it("GivenAnOverCapUsersSection_WhenSent_ThenTheBriefAnswerStaysAndThePrBodyNamesIt", async () => {
    const t = await setup();
    await t.edits.edit("med", "product.users", LONG, OWNER);
    await t.edits.send("med", OWNER);
    const proposal = t.host.proposals[0]!.proposal;
    expect(proposal.path).toBe("docs/product/brief.md");
    expect(proposal.content).toContain(`- **Users:** ${USERS}\n`);
    expect(proposal.body).toContain("Brief left as it was: Users and business (Users).");
  });

  it("GivenAFirstFillDraft_WhenSent_ThenTheBriefAnswerStays", async () => {
    const t = await setup();
    await t.edits.fill(
      "med",
      [{ sectionId: "product.users", markdown: "Skiers." }],
      new Set(["product.users"]),
    );
    await t.edits.send("med", OWNER);
    const proposal = t.host.proposals[0]!.proposal;
    expect(proposal.content).toContain(`- **Users:** ${USERS}\n`);
    expect(proposal.body).toContain("Brief left as it was: Users and business (Users).");
  });

  it("GivenAnOpenDocsPr_WhenAnOverCapEditIsSent_ThenItsBodyGainsTheNote", async () => {
    const t = await setup();
    await t.edits.edit("med", "product.overview", "A morning conditions page.", OWNER);
    await t.edits.send("med", OWNER);
    const opened = t.host.proposals[0]!;
    const number = (await t.tracker.getProject("med"))!.docsPullRequest!.number;
    expect(opened.proposal.body).not.toContain("Brief left as it was");
    setPr(t.host, number, "open", opened.proposal.body);
    await t.edits.edit("med", "product.users", LONG, OWNER);
    await t.edits.send("med", OWNER);
    const body = t.host.pullRequests.get(number)!.details!.body;
    expect(body).toContain("Brief left as it was: Users and business (Users).");
  });
});
