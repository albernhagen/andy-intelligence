import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-588, AI-589: the weekly review switches in a project's Automation settings. */

describe("weekly review switch", () => {
  it("GivenANewProject_WhenAndyTurnsTheArchitectureReviewOff_ThenOnlyThatTypeIsStoredOff", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });

    await harness.router.navigate({
      to: "/p/$projectId/settings",
      params: { projectId: "ai" },
      hash: "automation",
    });
    const sw = await screen.findByRole("switch", { name: /Weekly architecture review/ }, PAGE_LOAD);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByRole("switch", { name: /Weekly design review/ }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(screen.queryByRole("switch", { name: /Weekly product review/ })).toBeNull();
    await harness.user.click(sw);

    await expect
      .poll(async () => (await harness.tracker.getProject("ai"))?.systemReviews)
      .toEqual({ architecture: false, design: true, product: true });
  });
});
