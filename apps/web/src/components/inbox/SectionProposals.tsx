import { Link } from "@tanstack/react-router";
import type { SectionId, SectionProposalRow } from "@andy/contracts";
import { SECTIONS } from "@andy/domain";

/**
 * Weekly-review fixes waiting on Andy (AI-778): one row per project, however many sections the
 * review proposed edits for. AI-1289: each fix is listed with why the review proposed it (the
 * finding's title, plain text) and links to its section, where Andy sees the change as a diff and
 * discards it or sends it. Fixes the default branch moved past are dropped before they get here.
 */
export function SectionProposalsWaiting({
  rows,
  showProject,
}: {
  rows: readonly SectionProposalRow[];
  showProject: boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <section aria-label="Proposed doc fixes" className="space-y-1">
      <ul className="space-y-0.5">
        {rows.map((r) => {
          const fixes = r.fixes.length
            ? r.fixes
            : r.sections.map((section) => ({ section, reason: null }));
          const first = fixes[0]?.section;
          return (
            <li key={r.projectId} className="rounded-md px-2 py-1 text-sm">
              {first && (
                <SectionLink projectId={r.projectId} section={first} className="font-medium">
                  {showProject ? `${r.projectName}: ` : ""}
                  {fixes.length} proposed doc {fixes.length === 1 ? "fix" : "fixes"}
                </SectionLink>
              )}
              <p className="text-xs text-muted-foreground">
                The weekly review found these sections out of date. Open each to see what changes,
                then discard it or send them as one PR.
              </p>
              <ul className="mt-1 space-y-0.5 text-xs">
                {fixes.map((f) => (
                  <li key={f.section}>
                    <SectionLink projectId={r.projectId} section={f.section}>
                      {SECTIONS[f.section].page === "product" ? "Product" : "Architecture"} →{" "}
                      {SECTIONS[f.section].title}
                    </SectionLink>
                    {f.reason ? <span className="text-muted-foreground">: {f.reason}</span> : null}
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Links to one section on its page: `#users` on the Product page, and so on. */
function SectionLink({
  projectId,
  section,
  className = "",
  children,
}: {
  projectId: string;
  section: SectionId;
  className?: string;
  children: React.ReactNode;
}) {
  const product = SECTIONS[section].page === "product";
  return (
    <Link
      to={product ? "/p/$projectId/product" : "/p/$projectId/architecture"}
      params={{ projectId }}
      hash={section.split(".")[1] ?? section}
      className={`underline-offset-2 hover:underline ${className}`}
    >
      {children}
    </Link>
  );
}
