import type { SectionId, SectionView, WhatChanged, WhatChangedEntry } from "@andy/contracts";

/**
 * What changed since Andy last looked (AI-784). The times are kept in this browser's storage, so
 * no store is added: when he last opened Insights' State view, and when he last opened each
 * Product or Architecture section. A first visit counts the last `FIRST_VISIT_DAYS` days.
 */

export const FIRST_VISIT_DAYS = 7;
/** The longest look back a read asks for (the read's own cap is 90 days). */
export const LOOK_BACK_MAX_DAYS = 30;
const DAY_MS = 86_400_000;

const lookedKey = (projectId: string) => `andy.whatChanged.looked.${projectId}`;
const seenKey = (projectId: string, id: SectionId) => `andy.whatChanged.seen.${projectId}.${id}`;

function readTime(key: string): string | null {
  try {
    const value = window.localStorage.getItem(key);
    return value && !Number.isNaN(Date.parse(value)) ? value : null;
  } catch {
    return null;
  }
}

function writeTime(key: string, at: string): void {
  try {
    window.localStorage.setItem(key, at);
  } catch {
    // Not remembering is fine: the next visit counts from the default window.
  }
}

/** The start of a window `days` long ending now (by default a first visit's). */
export function defaultSince(now: number, days = FIRST_VISIT_DAYS): string {
  return new Date(now - days * DAY_MS).toISOString();
}

/** When Andy last opened What changed, kept no older than `LOOK_BACK_MAX_DAYS`. */
export function lastLooked(projectId: string, now: number): string {
  const at = readTime(lookedKey(projectId));
  if (!at) return defaultSince(now);
  return new Date(Math.max(Date.parse(at), now - LOOK_BACK_MAX_DAYS * DAY_MS)).toISOString();
}

export function markLooked(projectId: string, at: string): void {
  writeTime(lookedKey(projectId), at);
}

/** When Andy last opened a section; null when never. */
export function sectionSeen(projectId: string, id: SectionId): string | null {
  return readTime(seenKey(projectId, id));
}

export function markSectionSeen(projectId: string, id: SectionId, at: string): void {
  writeTime(seenKey(projectId, id), at);
}

/** Entries merged after `since`. */
export function after(entries: readonly WhatChangedEntry[], since: string): WhatChangedEntry[] {
  const from = Date.parse(since);
  return entries.filter((e) => Date.parse(e.mergedAt) > from);
}

/** Whether a changed repo file belongs to a section: its file, or a file in its folder. */
export function inSection(section: Pick<SectionView, "path">, file: string): boolean {
  const path = section.path;
  if (path.endsWith("/")) return file.startsWith(path);
  return file === path.split("#")[0];
}

/**
 * The newest merge time per section changed after Andy last opened it (else after `since`). Paths
 * map by the page's own layout, so a project's `docs/sections.json` is honoured.
 */
export function changedSections(
  changes: WhatChanged,
  sections: readonly Pick<SectionView, "id" | "path">[],
  seenOf: (id: SectionId) => string | null,
  since: string,
): Map<SectionId, string> {
  const marks = new Map<SectionId, string>();
  const entries = [...changes.product, ...changes.tech];
  for (const s of sections) {
    const from = Date.parse(seenOf(s.id) ?? since);
    for (const e of entries) {
      if (Date.parse(e.mergedAt) <= from) continue;
      if (!e.paths.some((p) => inSection(s, p))) continue;
      const known = marks.get(s.id);
      if (!known || e.mergedAt > known) marks.set(s.id, e.mergedAt);
    }
  }
  return marks;
}

/** "4 product changes, 3 tech changes". */
export function unreadLine(product: number, tech: number): string {
  const n = (count: number, what: string) =>
    `${count} ${what} ${count === 1 ? "change" : "changes"}`;
  return `Since you last looked: ${n(product, "product")}, ${n(tech, "tech")}`;
}

/** The anchor of an entry's section on its page (the Product and Architecture pages' own). */
export function entryAnchor(e: Pick<WhatChangedEntry, "sectionId">): string {
  return sectionAnchorOf(e.sectionId);
}

/** `product.features` → `features`: a section's anchor on its page. */
function sectionAnchorOf(id: SectionId): string {
  return id.split(".")[1] ?? id;
}
