import { describe, expect, it } from "vitest";
import { RoutedStep, RunStep } from "./index";

/** ADR-0273: records stored before the removal still read. */
describe("stored runs of removed steps", () => {
  it("GivenARunOfTheRemovedModelCheck_WhenItsStepIsRead_ThenItParsesButIsNotRouted", () => {
    expect(RunStep.parse("scout")).toBe("scout");
    expect(RoutedStep.safeParse("scout").success).toBe(false);
  });
});
