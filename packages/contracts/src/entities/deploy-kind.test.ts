import { describe, expect, it } from "vitest";
import { buildProject } from "../ports/work-tracker-support";
import { Project, ProjectPatch, ProjectSettings } from "../index";

/** AI-387: M6.21: how a project ships (ADR-0114). */
describe("deploy kind", () => {
  it("GivenANewProject_WhenBuilt_ThenItDoesNotDeploy", () => {
    expect(buildProject({ name: "AI", key: "AI" }).deployKind).toBe("none");
  });

  it("GivenAProjectStoredBeforeTheSetting_WhenRead_ThenItDoesNotDeploy", () => {
    const older: Partial<Project> = buildProject({ name: "AI", key: "AI" });
    delete older.deployKind;
    expect(Project.parse(older).deployKind).toBe("none");
  });

  it("GivenAnUnknownKind_WhenParsed_ThenRejected", () => {
    const project = { ...buildProject({ name: "AI", key: "AI" }), deployKind: "vercel" };
    expect(Project.safeParse(project).success).toBe(false);
    expect(ProjectSettings.safeParse({ deployKind: "deploy" }).success).toBe(false);
  });

  it("GivenCloudRun_WhenParsedAsASetting_ThenAccepted", () => {
    expect(ProjectSettings.parse({ deployKind: "cloud-run" })).toEqual({ deployKind: "cloud-run" });
  });
});

/** AI-1515 (ADR-0763): a project that deploys with a workflow of its own. */
describe("own-workflow deploy kind", () => {
  it("GivenAProjectStoredBeforeTheFields_WhenRead_ThenItsKindIsKeptAndTheyAreNull", () => {
    for (const deployKind of ["none", "cloud-run"] as const) {
      const older: Partial<Project> = { ...buildProject({ name: "AI", key: "AI" }), deployKind };
      delete older.deployWorkflow;
      delete older.deployUrl;
      expect(Project.parse(older)).toMatchObject({
        deployKind,
        deployWorkflow: null,
        deployUrl: null,
      });
    }
  });

  it("GivenAWorkflowFileName_WhenParsed_ThenOnlyAPlainYamlFileNameIsAccepted", () => {
    const accepts = (deployWorkflow: string) => ProjectPatch.safeParse({ deployWorkflow }).success;
    expect(accepts("deploy-prod.yml")).toBe(true);
    expect(accepts("deploy_prod.yaml")).toBe(true);
    for (const bad of [
      "",
      ".yml",
      "../deploy.yml",
      ".github/workflows/deploy.yml",
      "a\\b.yml",
      "deploy.yml@main",
      "deploy.sh",
      "deploy.yml\n",
    ]) {
      expect(accepts(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("GivenALiveUrl_WhenParsed_ThenOnlyHttpsWithoutCredentialsIsAccepted", () => {
    const accepts = (deployUrl: string) => ProjectPatch.safeParse({ deployUrl }).success;
    expect(accepts("https://medi.example.com")).toBe(true);
    expect(accepts("http://medi.example.com")).toBe(false);
    expect(accepts("https://u:p@medi.example.com")).toBe(false);
  });

  it("GivenOwnWorkflow_WhenParsedAsASetting_ThenItCantBePickedYet", () => {
    expect(ProjectPatch.safeParse({ deployKind: "own-workflow" }).success).toBe(true);
    expect(ProjectSettings.safeParse({ deployKind: "own-workflow" }).success).toBe(false);
    expect(ProjectSettings.safeParse({ deployWorkflow: "deploy.yml" }).success).toBe(false);
    expect(ProjectSettings.safeParse({ deployUrl: "https://a.example" }).success).toBe(false);
  });
});
