import { describe, expect, it } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";

/** AI-92: M5.8: the warn cap's idle reason on the project settings page. */

describe("dispatch status held by size (AI-725)", () => {
  it("GivenDispatchIdleOnTheSizeLimit_WhenTheSettingsPageOpens_ThenItSaysTicketsAreAboveTheLimit", async () => {
    const h = renderApp("/p/ai/settings#limits");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.tracker.updateProject("ai", {
      autoBuild: true,
      buildEnabled: true,
      lastDispatch: { decision: "size_held", at: "2026-12-10T08:00:00.000Z" },
    });
    await h.queryClient.invalidateQueries();
    const list = await screen.findByRole("region", { name: "Settings" });

    expect(
      await within(list).findByText(
        "Nothing starts: Ready tickets are larger than the Tolerance allows, or have no size.",
      ),
    ).toBeTruthy();
  });
});

describe("dispatch status at the warn cap", () => {
  it("GivenDispatchIdleOnTheWarnCap_WhenTheSettingsPageOpens_ThenItSaysOneAgentTaskAtATime", async () => {
    const h = renderApp("/p/ai/settings#limits");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.tracker.updateProject("ai", {
      autoBuild: true,
      buildEnabled: true,
      lastDispatch: { decision: "quota_warn", at: "2026-11-12T08:00:00.000Z" },
    });
    await h.queryClient.invalidateQueries();
    const list = await screen.findByRole("region", { name: "Settings" });

    expect(
      await within(list).findByText(
        "Subscription quota is at warn: one agent task at a time across all projects.",
      ),
    ).toBeTruthy();
  });
});

describe("pause switch (AI-912)", () => {
  it("GivenTheLimitsPage_WhenTheRowTextIsClicked_ThenPausedDoesNotChange", async () => {
    const h = renderApp("/p/ai/settings#limits");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.queryClient.invalidateQueries();
    const list = await screen.findByRole("region", { name: "Settings" });
    const text = await within(list).findByText(
      "Auto-build starts nothing here; agent tasks in flight finish.",
    );

    // The row text is not inside a label, so a click on it cannot reach the switch.
    expect(text.closest("label")).toBeNull();
    expect(within(list).getByText("Paused").closest("label")).toBeNull();
    fireEvent.click(text);
    fireEvent.click(within(list).getByText("Paused"));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await h.tracker.getProject("ai"))?.paused).toBe(false);
    expect(within(list).getByRole("switch", { name: "Paused" }).getAttribute("aria-checked")).toBe(
      "false",
    );
  });

  it("GivenAPausedProjectWithAutoBuildOff_WhenTheBoardOpens_ThenItShowsPaused", async () => {
    const h = renderApp("/p/ai");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.tracker.updateProject("ai", { paused: true });
    await h.queryClient.invalidateQueries();

    expect(await screen.findByText("Nothing starts: you paused this project.")).toBeTruthy();
  });
});
