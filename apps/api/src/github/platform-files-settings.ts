import type { Project } from "@andy/contracts";

/** The deploy kinds platform files know: an own workflow has no files of its own (ADR-0763). */
export type PlatformFilesKind = Exclude<Project["deployKind"], "own-workflow">;

type FilesSettings = Pick<Project, "deployKind" | "environments">;

/**
 * The deploy settings a project's platform files are rendered with. An `own-workflow` project gets
 * the files of a `none` one (ADR-0763): it deploys with its own workflow and Terraform, so there is
 * no third set, and its `.andy/baseline.json` record keeps a kind every CLI version knows.
 */
export function platformFilesSettings({ deployKind, environments }: FilesSettings): {
  deployKind: PlatformFilesKind;
  environments: Project["environments"];
} {
  return { deployKind: deployKind === "own-workflow" ? "none" : deployKind, environments };
}
