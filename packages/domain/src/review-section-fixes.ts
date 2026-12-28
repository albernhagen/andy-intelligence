import {
  SYSTEM_REVIEW_LIMITS,
  worstFirst,
  type SectionId,
  type WeeklyReviewOutput,
  type WeeklyReviewType,
} from "@andy/contracts";
import type { SectionEditService } from "./section-edits";
import { SECTIONS, sectionsOf } from "./sections";

/**
 * Weekly review fixes to Product and Architecture sections (AI-778, AI-1289, AI-1298): a finding
 * that names a section of the review's own page either proposes its corrected text (a pending
 * change) or, when another doc under `docs/` already covers it, a `docs/sections.json` entry
 * (named in the finding's evidence, never stored as a copy). Review text is untrusted data.
 */

type Finding = WeeklyReviewOutput["findings"][number];

function log(severity: "INFO" | "WARNING", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "weekly-reviews", ...fields }));
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * AI-1298: the `docs/sections.json` entry a finding proposes, when it names a section of the
 * review's own page and a doc under `docs/` that already covers it (`mapTo`); else null.
 */
function proposedMapping(
  type: WeeklyReviewType,
  finding: Pick<Finding, "section" | "mapTo">,
): { section: SectionId; path: string } | null {
  const { section, mapTo } = finding;
  if (!section || !mapTo || SECTIONS[section].page !== type) return null;
  return { section, path: mapTo };
}

/**
 * A finding's stored evidence: with a proposed mapping, its `docs/sections.json` entry is
 * appended, cutting the agent's text so the entry always fits the evidence cap. Pure.
 */
export function findingEvidence(type: WeeklyReviewType, finding: Finding): string {
  const mapping = proposedMapping(type, finding);
  if (!mapping) return finding.evidence;
  const entry = `Map it in docs/sections.json instead of copying the text: "${mapping.section}": "${mapping.path}"`;
  const room = SYSTEM_REVIEW_LIMITS.evidence - entry.length - 2;
  const text = finding.evidence.trim().slice(0, Math.max(0, room)).trim();
  return text ? `${text}\n\n${entry}` : entry;
}

/**
 * AI-778: each finding that names a section of the review's own page (architecture review:
 * architecture sections; product review: product ones) with a proposed edit becomes a pending
 * change on it. Worst findings first, one per section, so the worst finding's text wins. Stored
 * only as a pending change Andy must send. AI-1298: a finding that maps its section to a doc
 * already covering it (`mapTo`) claims the section with no copy stored. AI-1289: then the page's
 * earlier review fixes this review did not propose again are dropped, a mapped section's copy
 * too. Never throws. Returns how many were stored.
 */
export async function proposeSectionFixes(
  sections: Pick<SectionEditService, "propose" | "pruneReviewFixes">,
  projectId: string,
  type: WeeklyReviewType,
  output: WeeklyReviewOutput,
): Promise<number> {
  // Only the product and architecture reviews have pages of sections.
  if (output.notApplicable || (type !== "product" && type !== "architecture")) return 0;
  const seen = new Set<SectionId>();
  const mapped = new Set<SectionId>();
  let stored = 0;
  for (const f of worstFirst(output.findings)) {
    const { section, proposedEdit } = f;
    if (!section || seen.has(section) || mapped.has(section)) continue;
    // The section already lives in another doc: the finding proposes a map entry, not a copy.
    if (proposedMapping(type, f)) {
      mapped.add(section);
      continue;
    }
    if (!proposedEdit || SECTIONS[section].page !== type) continue;
    seen.add(section);
    try {
      if (await sections.propose(projectId, section, proposedEdit, f.title)) stored++;
    } catch (err) {
      log("WARNING", "section proposal failed", { projectId, section, error: errorText(err) });
    }
  }
  try {
    await sections.pruneReviewFixes(projectId, sectionsOf(type), seen);
  } catch (err) {
    log("WARNING", "review fixes not pruned", { projectId, error: errorText(err) });
  }
  return stored;
}
