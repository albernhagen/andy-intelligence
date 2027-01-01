import type { Project } from "@andy/contracts";

type FilesSettings = Pick<Project, "deployKind" | "environments">;

/**
 * The deploy settings a project's platform files are rendered with. An `own-workflow` project gets
 * the files of a `none` one (ADR-0763): it deploys with its own workflow and Terraform, so there is
 * no third set, and its `.andy/baseline.json` record keeps a kind every CLI version knows.
 */
export function platformFilesSettings({ deployKind, environments }: FilesSettings) {
  return {
    deployKind: deployKind === "own-workflow" ? ("none" as const) : deployKind,
    environments,
  };
}
