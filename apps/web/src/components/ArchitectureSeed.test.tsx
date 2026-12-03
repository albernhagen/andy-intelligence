import { describe, expect, it } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { AGENTS_PATH, BRIEF_PATH, OVERVIEW_PATH } from "@andy/domain";
import { renderApp } from "@/test/harness";

/** AI-494: the architecture foundation in Project settings → Setup. */

const REPO = "albernhagen/andy-intelligence";
const BRIEF = "# Project brief — Trail log\n\n## Idea\n\nA log of runs.\n";

async function open(prepare: (h: ReturnType<typeof renderApp>) => void = () => {}) {
  const h = renderApp("/p/ai/settings#setup", { githubConnected: true });
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  prepare(h);
  await h.queryClient.invalidateQueries();
  const list = await screen.findByRole("list", { name: "Architecture files" }, { timeout: 5000 });
  return { h, list: within(list) };
}

describe("architecture foundation", () => {
  it("GivenAMergedBrief_WhenOpenArchitecturePrIsPressed_ThenThePrIsLinkedAndTheButtonDisabled", async () => {
    const { h, list } = await open((h) => {
      h.codeHost.files.set(BRIEF_PATH, BRIEF);
      h.codeHost.files.set(AGENTS_PATH, "# Agent rules\n");
    });
    expect(list.getAllByText("Missing")).toHaveLength(3);
    expect(list.getByText(OVERVIEW_PATH)).toBeTruthy();
    const button = screen.getByRole("button", { name: "Open architecture PR" });
    fireEvent.click(button);
    expect(await screen.findByText(/PR #1000 opened/)).toBeTruthy();
    expect(h.codeHost.proposals).toHaveLength(1);
    expect(
      (screen.getByRole("button", { name: "Open architecture PR" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("GivenNoBrief_WhenTheSectionRenders_ThenTheButtonIsDisabledWithTheReason", async () => {
    await open();
    expect(
      await screen.findByText(/No PR: the brief isn't on the default branch yet/),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Open architecture PR" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
