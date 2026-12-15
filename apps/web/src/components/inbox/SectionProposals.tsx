import { Link } from "@tanstack/react-router";
import type { SectionProposalRow } from "@andy/contracts";
import { SECTIONS } from "@andy/domain";

/**
 * Weekly-review fixes waiting on Andy (AI-778): one row per project, however many sections the
 * review proposed edits for. The proposals are pending changes on the Product and Architecture
 * pages, where Andy reads, edits, discards or sends them. Only section titles show here: the
 * proposed text is agent-written and stays on those pages.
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
          // The first proposal's page gets the main link; a row spanning both pages links to both.
          const pages = [...new Set(r.sections.map((s) => SECTIONS[s].page))];
          const page = pages[0];
          const other = pages.find((p) => p !== page);
          const titles = r.sections.map((s) => SECTIONS[s].title).join(", ");
          return (
            <li key={r.projectId} className="rounded-md px-2 py-1 text-sm">
              <Link
                to={page === "product" ? "/p/$projectId/product" : "/p/$projectId/architecture"}
                params={{ projectId: r.projectId }}
                className="font-medium underline-offset-2 hover:underline"
              >
                {showProject ? `${r.projectName}: ` : ""}
                {r.sections.length} proposed doc {r.sections.length === 1 ? "fix" : "fixes"}
              </Link>
              <p className="text-xs text-muted-foreground">
                The weekly review found {titles} out of date. Read each fix on its page, then
                discard it or send it as one PR.
                {other ? (
                  <>
                    {" "}
                    <Link
                      to={
                        other === "product" ? "/p/$projectId/product" : "/p/$projectId/architecture"
                      }
                      params={{ projectId: r.projectId }}
                      className="underline-offset-2 hover:underline"
                    >
                      Open the {other} page
                    </Link>
                  </>
                ) : null}
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
