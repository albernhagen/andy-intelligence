import { InMemoryWorkTracker, type RefineOutput, type Run } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { RefineGate } from "./refine-gate";

describe("RefineGate web findings (AI-1472)", () => {
  const found = (claim: string, page: string) => ({ claim, url: `https://example.com/${page}` });
  const result = (webFindings: unknown, over: Partial<RefineOutput> = {}) => ({
    summary: "s",
    type: "feature",
    size: "S",
    sizeReason: "One module.",
    risk: "low",
    riskReason: "r",
    confidence: "high",
    confidenceReason: "r",
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "low",
    architectureImpactReason: "inside one component",
    outOfScope: [],
    touches: [],
    body: null,
    acceptanceCriteria: [],
    postDeployCriteria: null,
    epicOutcome: null,
    outcome: "ready",
    reason: "Nothing more to ask",
    children: [],
    gaps: [],
    webFindings,
    ...over,
  });

  async function setup() {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    const made = await tracker.createTicket(
      project.id,
      { title: "Board", type: "feature" },
      "andy",
    );
    await tracker.updateTicket(
      project.id,
      made.id,
      { fields: { upNextRank: "0000000001" } },
      "system",
    );
    const run = {
      id: "run-1",
      projectId: project.id,
      ticketId: made.id,
      createdAt: new Date().toISOString(),
    } as Run;
    const gate = new RefineGate(tracker, () => new Date());
    const findings = async () => (await tracker.getTicket(project.id, made.id))!.webFindings;
    const all = () => tracker.listTickets(project.id);
    return { gate, run, findings, all };
  }

  it("GivenATaskThatSearched_WhenRefineEnds_ThenItsFindingsAreOnTheTicket", async () => {
    const t = await setup();
    await t.gate.apply(t.run, result([found("Fact", "a")]), { searched: true });
    expect(await t.findings()).toEqual([found("Fact", "a")]);
  });

  it("GivenNoSearchInTheLog_WhenRefineNamesFindings_ThenTheyAreDropped", async () => {
    const t = await setup();
    await t.gate.apply(t.run, result([found("Made up", "a")]));
    expect((await t.findings()) ?? null).toBeNull();
  });

  it("GivenEarlierFindings_WhenRefineRunsAgain_ThenNewOnesLeadAndReplaceTheSamePages", async () => {
    const t = await setup();
    await t.gate.apply(t.run, result([found("Old", "a"), found("Kept", "b")]), { searched: true });
    await t.gate.apply(t.run, result([found("New", "a")]), { searched: true });
    expect(await t.findings()).toEqual([found("New", "a"), found("Kept", "b")]);
    await t.gate.apply(t.run, result([]), { searched: true });
    expect(await t.findings()).toHaveLength(2);
  });

  it("GivenATicketRefineSendsBack_WhenItSearched_ThenTheFindingsStayOnIt", async () => {
    const t = await setup();
    const back = result([found("Fact", "a")], { outcome: "send_back", reason: "Too vague" });
    await t.gate.apply(t.run, back, { searched: true });
    expect(await t.findings()).toEqual([found("Fact", "a")]);
  });

  it("GivenATicketRefineSplits_WhenItSearched_ThenEveryNewTicketGetsTheFindings", async () => {
    const t = await setup();
    const child = (title: string) => ({ title, body: "Do it.", touches: [], blockedBy: [] });
    const split = result([found("Fact", "a")], {
      outcome: "split",
      reason: "Two things",
      children: [child("One"), child("Two")],
    });
    await t.gate.apply(t.run, split, { searched: true });
    const made = (await t.all()).filter((x) => ["One", "Two"].includes(x.title));
    expect(made).toHaveLength(2);
    for (const x of made) expect(x.webFindings).toEqual([found("Fact", "a")]);
  });
});
