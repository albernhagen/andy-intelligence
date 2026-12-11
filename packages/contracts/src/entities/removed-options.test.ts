import { describe, expect, it } from "vitest";
import { buildProject } from "../ports/work-tracker-support";
import { Project, ProjectSettings, RoutedStep, RunStep, TicketOverrides } from "../index";

/** ADR-0273: records stored before the removal still read. */
describe("stored runs of removed steps", () => {
  it("GivenARunOfTheRemovedModelCheck_WhenItsStepIsRead_ThenItParsesButIsNotRouted", () => {
    expect(RunStep.parse("scout")).toBe("scout");
    expect(RoutedStep.safeParse("scout").success).toBe(false);
  });
});

/** AI-767: the Runs on setting (ADR-0089) is gone; stored projects and tickets still read. */
describe("stored Runs on picks", () => {
  it("GivenAProjectStoredWithExecutorLocal_WhenRead_ThenItLoadsWithoutTheField", () => {
    const stored = { ...buildProject({ name: "AI", key: "AI" }), executor: "local" };
    const project = Project.parse(stored);
    expect(project.key).toBe("AI");
    expect("executor" in project).toBe(false);
  });

  it("GivenATicketOverrideOfExecutorLocal_WhenRead_ThenOnlyTheOtherOverridesRemain", () => {
    expect(TicketOverrides.parse({ executor: "local", tier: "cheap" })).toEqual({ tier: "cheap" });
  });

  it("GivenTheRunsOnSetting_WhenChangedAsAProjectSetting_ThenRefused", () => {
    expect(ProjectSettings.safeParse({ executor: "local" }).success).toBe(false);
  });
});
