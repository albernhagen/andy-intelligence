import { SECTION_EDIT_MAX_CHARS, type PendingSectionChange } from "@andy/contracts";
import { sectionNorm } from "./section-fixes";
import { pathParts, sliceHeading } from "./sections";

/** AI-1289 (ADR-0614): the default-branch text a pending section change is written against. */

/**
 * The section's text on the default branch as a change's `base`: the file, or the text under the
 * heading, trimmed; null when the file or heading is missing or empty; undefined when it is over
 * the section cap, so it is never compared.
 */
export function baseOf(fileText: string | null, path: string): string | null | undefined {
  const { anchor } = pathParts(path);
  const body =
    fileText === null ? null : anchor === null ? fileText : sliceHeading(fileText, anchor);
  const text = sectionNorm(body);
  if (!text) return null;
  return text.length > SECTION_EDIT_MAX_CHARS ? undefined : text;
}

/** A change's `base` field: left out when unknown (over the cap), so it is never compared. */
export const withBase = (base: string | null | undefined): Pick<PendingSectionChange, "base"> =>
  base === undefined ? {} : { base };
