import { z } from "zod";
import { DeploymentUrl } from "./deployment";

/**
 * What a project with deploy kind `own-workflow` names (AI-1515, ADR-0763): the workflow of its own
 * that deploys, whose runs the platform records as prod deployments. Used by that kind only.
 */

/** A plain workflow file name, e.g. `deploy-prod.yml`: no folder, so it can't leave the workflows folder. */
export const DeployWorkflowFile = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*\.ya?ml$/, "a workflow file name, e.g. deploy-prod.yml");

/** Spread into `Project`; projects stored before AI-1515 read as null, unrewritten. */
export const projectOwnWorkflowFields = {
  /** The workflow file, under the repo's workflows folder. Null: no run is recorded. */
  deployWorkflow: DeployWorkflowFile.nullable().default(null),
  /** Where the project's prod answers; copied onto each deployment recorded. */
  deployUrl: DeploymentUrl.nullable().default(null),
};

/** Spread into `ProjectPatch`, and so into the settings a caller may change (AI-1517). */
export const projectOwnWorkflowPatch = {
  deployWorkflow: DeployWorkflowFile.nullable().optional(),
  deployUrl: DeploymentUrl.nullable().optional(),
};
