import type { Project, SectionProposalRow } from "@andy/contracts";

/**
 * AI-778: the project's weekly-review proposals as one inbox row, each section with its reason
 * (AI-1289); null when it has none.
 */
export function sectionProposalRow(
  project: Pick<Project, "id" | "key" | "name" | "pendingSectionChanges">,
): SectionProposalRow | null {
  const sections = project.pendingSectionChanges
    .filter((c) => c.source === "review")
    .map((c) => ({ id: c.sectionId, reason: c.reason ?? null }));
  return sections.length === 0
    ? null
    : { projectId: project.id, projectKey: project.key, projectName: project.name, sections };
}
