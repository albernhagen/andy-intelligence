import type { Project, SectionProposalRow } from "@andy/contracts";
import { SECTIONS } from "./sections";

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

/**
 * AI-1331: where Andy decides a project's doc edits: the first proposed section on its Product or
 * Architecture page, as the inbox list's own link opens it.
 */
export function sectionProposalHref(row: Pick<SectionProposalRow, "projectId" | "sections">) {
  const first = row.sections[0];
  if (!first) return `/p/${row.projectId}/product`;
  const hash = first.id.split(".")[1] ?? first.id;
  return `/p/${row.projectId}/${SECTIONS[first.id].page}#${hash}`;
}

/** AI-1331: a doc-edits decision's title: how many, and which sections. */
export function sectionProposalTitle(row: Pick<SectionProposalRow, "sections">) {
  const n = row.sections.length;
  const names = row.sections.map((s) => SECTIONS[s.id].title).join(", ");
  return `${n} proposed doc ${n === 1 ? "edit" : "edits"}: ${names}`;
}
