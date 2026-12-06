import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";

/** AI-108: a seeded project plan in the inbox and on the settings page, against the in-process API. */

const plan = {
  status: "proposed" as const,
  proposal: {
    summary: "Skeleton first.",
    milestones: [
      {
        title: "Walking skeleton",
        goal: "Andy can open it.",
        doneWhen: ["URL loads"],
        slices: ["CI"],
        case: { serves: "Runners", expectedReturn: "Log a run fast.", cheapestTest: "A form." },
      },
      { title: "Log a run", goal: "Andy logs a run.", doneWhen: ["Run listed"], slices: ["Form"] },
    ],
    questions: [],
  },
  proposedBy: "user:andy",
  proposedAt: "2026-11-12T10:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  reason: null,
  epicIds: [],
  answers: [],
  settled: [],
};

async function open(path: string) {
  const h = renderApp(path);
  await h.tracker.createProject({ name: "Trail log", key: "TRL" });
  await h.tracker.updateProject("trl", { projectPlan: plan });
  await h.queryClient.invalidateQueries();
  return h;
}

describe("project plan", () => {
  it("GivenAWaitingPlanWithACase_WhenShown_ThenTheCaseIsBesideItsMilestoneAndApprovalStoresIt", async () => {
    const h = await open("/all/inbox");
    const section = await screen.findByRole("region", { name: "Project plans" });
    expect(
      within(section).getByText(/Serves: Runners\. Expected return: Log a run fast\./),
    ).toBeTruthy();
    await h.user.click(within(section).getByRole("button", { name: "Approve: create 2 epics" }));
    await waitFor(async () =>
      expect((await h.milestones.list("trl")).map((m) => [m.status, m.case?.serves])).toEqual([
        ["approved", "Runners"],
        ["approved", undefined],
      ]),
    );
  });

  it("GivenAWaitingPlan_WhenAndyApprovesFromTheInbox_ThenTheEpicsAreCreatedInOrder", async () => {
    const h = await open("/all/inbox");
    const section = await screen.findByRole("region", { name: "Project plans" });
    expect(within(section).getByText("TRL: Trail log: plan waiting for you")).toBeTruthy();
    await h.user.click(within(section).getByRole("button", { name: "Approve: create 2 epics" }));
    await waitFor(async () =>
      expect((await h.tracker.listTickets("trl")).map((t) => t.title)).toEqual([
        "M1: Walking skeleton",
        "M2: Log a run",
      ]),
    );
  });

  it("GivenAWaitingPlan_WhenAndyRejectsOnTheSettingsPage_ThenNoTicketsAndTheReasonShows", async () => {
    const h = await open("/p/trl/settings#setup");
    const section = await screen.findByRole("region", { name: "Project plan" });
    const reject = within(section).getByRole("button", { name: "Reject" }) as HTMLButtonElement;
    expect(reject.disabled).toBe(true);
    await h.user.type(within(section).getByLabelText("Reason to reject"), "Too big");
    await h.user.click(reject);
    expect(await within(section).findByText("Too big")).toBeTruthy();
    expect(await h.tracker.listTickets("trl")).toEqual([]);
  });

  it("GivenAPlanWithQuestions_WhenAndyAnswersInTheInbox_ThenTheAnswerIsStoredAndTheRedraftSaysWhyNot", async () => {
    const h = renderApp("/all/inbox");
    await h.tracker.createProject({ name: "Trail log", key: "TRL" });
    const question = (q: string, required: boolean) => ({
      question: q,
      required,
      context: "The brief doesn't say.",
      options: [
        { label: "Now", consequence: "In M1." },
        { label: "Later", consequence: "A last milestone." },
      ],
      recommendation: { answer: "Later", reason: "Smaller first slice." },
    });
    await h.tracker.updateProject("trl", {
      projectPlan: {
        ...plan,
        proposal: {
          ...plan.proposal,
          questions: [question("Is billing in v1?", true), question("Phone first?", false)],
        },
      },
    });
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole("region", { name: "Open questions" });
    expect(within(section).getByText("1 required question before the plan is right")).toBeTruthy();
    expect(within(section).getByText("Required")).toBeTruthy();
    expect(within(section).getByText("Optional")).toBeTruthy();
    const billing = within(section).getByRole("listitem", { name: "Question: Is billing in v1?" });
    await h.user.click(within(billing).getByRole("button", { name: "Now" }));
    // The harness has no chat or executor, so the redraft says why; the answer stands.
    expect(
      await within(section).findByText(/Not redrafted: .*Your answers are kept\./),
    ).toBeTruthy();
    await waitFor(async () =>
      expect((await h.tracker.getProject("trl"))?.projectPlan?.answers).toMatchObject([
        { question: 0, answer: "Now" },
      ]),
    );
    expect(
      await within(section).findByRole("button", { name: "Redraft with answers" }),
    ).toBeTruthy();
  });

  it("GivenOnlyAWaitingPlan_WhenTheInboxOpens_ThenItCountsThePlanAndDoesNotSayNothingNeedsYou", async () => {
    const h = await open("/all/inbox");
    await screen.findByRole("region", { name: "Project plans" });
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
    // A waiting plan counts, as it does in the header (AI-478).
    expect(screen.getByRole("heading", { name: /Needs you/ }).textContent).toBe("Needs you 1");
    expect(await screen.findByRole("link", { name: "Inbox 1 waiting on you" })).toBeTruthy();
    // Polled like every live view, so a plan drafted later reaches the header without a reload.
    const query = h.queryClient.getQueryCache().find({ queryKey: ["project-plans-waiting"] });
    expect(query?.meta?.live).toBe(true);
  });
});
