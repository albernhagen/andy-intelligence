import {
  securityFromMain,
  type ParseYaml,
  type ReviewDispatches,
  type WorkflowChecks,
} from "@andy/domain";
import { parseDocument } from "yaml";

/** Strict YAML for the workflow rule (AI-1434): throws rather than guess what GitHub would read. */
export const parseWorkflowYaml: ParseYaml = (text) => {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0 || doc.warnings.length > 0) throw new Error("not plain YAML");
  return doc.toJS({ maxAliasCount: 0 }) as unknown;
};

/** What both merge checks read of the reviews started from main; null when no review can start. */
export const workflowChecks = (
  reviews: Pick<ReviewDispatches, "passedOn" | "reviewedFromMain" | "reviewsOn"> | null,
): WorkflowChecks | null =>
  reviews && {
    parseYaml: parseWorkflowYaml,
    reviewed: (...head) => reviews.passedOn(...head),
    securityReview: (head) => securityFromMain(reviews, head),
  };
