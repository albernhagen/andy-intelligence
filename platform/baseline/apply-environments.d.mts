// Types for the pure parts of apply-environments.mjs the API's TypeScript imports (AI-1483).
type TerraformEnvironment = "plan-approval" | "plan" | "apply-approval" | "apply";
/** What GitHub answered for an environment; any of it may be missing. */
export interface FoundEnvironment {
  data: {
    protection_rules?: {
      type?: string;
      prevent_self_review?: boolean;
      reviewers?: { type?: string; reviewer?: { id?: number } }[];
    }[];
    deployment_branch_policy?: { custom_branch_policies?: boolean } | null;
  };
  branches?: string[];
  secretsCheck?: boolean;
  secrets?: string[];
}
export function environmentSettings(
  env: TerraformEnvironment,
  reviewerId: number | null,
): Record<string, unknown>;
export function environmentDifference(
  env: TerraformEnvironment,
  found: FoundEnvironment,
  reviewerId: number | null,
): string | null;
