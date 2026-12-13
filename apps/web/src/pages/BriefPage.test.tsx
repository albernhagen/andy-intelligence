import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import type { BriefAnswers } from "@andy/contracts";
import { BRIEF_PATH, renderBrief } from "@andy/domain";
import { renderApp } from "@/test/harness";
import { PAGE_LOAD } from "@/test/timeouts";

/** AI-484: the Brief page against the in-process API: read, edit with caps, one PR at a time. */

const REPO = "albernhagen/andy-intelligence";
const answers: BriefAnswers = {
  projectName: "Andy Intelligence",
  idea: "A control plane for agent work.",
  problem: "Agent work is scattered.",
  users: "Andy.",
  business: "None.",
  vision: "Milestones build themselves overnight.",
  goals: ["One board"],
  nonGoals: [],
  stack: "TypeScript.",
  cloud: "GCP.",
  environments: "Prod.",
  constraints: "Public repo.",
  qualityBar: "CI green.",
  openQuestions: [],
};
const markdown = (a: BriefAnswers) => {
  const r = renderBrief(a);
  if (!r.ok) throw new Error(r.section);
  return r.markdown;
};

async function open(repos: string[], brief: string | null) {
  const h = renderApp("/", { githubConnected: true });
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos });
  if (brief !== null) h.codeHost.files.set(BRIEF_PATH, brief);
  await h.router.navigate({ href: "/p/ai/product/brief" });
  return h;
}

describe("brief page", () => {
  it("GivenABriefOnTheDefaultBranch_WhenEditedWithinItsCaps_ThenAPrOpensAndTheNextEditWaits", async () => {
    const h = await open([REPO], markdown(answers));
    await screen.findByText("Milestones build themselves overnight.", {}, PAGE_LOAD);
    await h.user.click(screen.getByRole("button", { name: "Edit the brief" }));
    const vision = screen.getByLabelText("Vision");
    expect((vision as HTMLTextAreaElement).value).toBe("Milestones build themselves overnight.");
    const save = screen.getByRole("button", { name: "Propose the change" });

    await h.user.clear(vision);
    await h.user.click(vision);
    await h.user.paste(Array.from({ length: 201 }, (_, i) => `w${i}`).join(" "));
    expect(await screen.findByText(/Vision is 201 words/)).toBeTruthy();
    expect((save as HTMLButtonElement).disabled).toBe(true);

    await h.user.clear(vision);
    await h.user.type(vision, "Every approved milestone builds.");
    await h.user.click(save);
    expect(await screen.findByText(/Brief PR #1000 is open/, {}, PAGE_LOAD)).toBeTruthy();
    expect(h.codeHost.proposals).toHaveLength(1);
    expect(h.codeHost.proposals[0]!.proposal).toMatchObject({
      path: BRIEF_PATH,
      content: markdown({ ...answers, vision: "Every approved milestone builds." }),
    });
    expect(
      (screen.getByRole("button", { name: "Edit the brief" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("GivenNoRepo_WhenOpened_ThenItSaysWhyTheBriefCantBeRead", async () => {
    await open([], null);
    expect(await screen.findByText("Can't read the brief.", {}, PAGE_LOAD)).toBeTruthy();
    expect(screen.getByText("project AI has no repo.")).toBeTruthy();
  });

  it("GivenNoBriefYet_WhenOpened_ThenItPointsToSetup", async () => {
    await open([REPO], null);
    expect(
      await screen.findByText("No brief on the default branch yet.", {}, PAGE_LOAD),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open setup" })).toBeTruthy();
  });
});
