import { describe, expect, it } from "vitest";
import { platformFilesSettings } from "./platform-files-settings";

describe("platformFilesSettings (AI-1515)", () => {
  it("GivenAnOwnWorkflowProject_WhenItsFilesAreRendered_ThenItGetsThoseOfAProjectWithNoDeploys", () => {
    const environments = "prod-only" as const;
    const kindFor = (deployKind: "none" | "cloud-run" | "own-workflow") =>
      platformFilesSettings({ deployKind, environments }).deployKind;
    expect(kindFor("own-workflow")).toBe("none");
    expect(kindFor("none")).toBe("none");
    expect(kindFor("cloud-run")).toBe("cloud-run");
  });
});
