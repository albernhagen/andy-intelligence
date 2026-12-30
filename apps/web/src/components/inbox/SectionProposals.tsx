import { Link } from "@tanstack/react-router";
import type { SectionProposalRow } from "@andy/contracts";
import { SECTIONS } from "@andy/domain";
import { WhyYou } from "@/components/inbox/WhyYou";

/**
 * Weekly-review fixes waiting on Andy (AI-778): one row per project, however many sections the
 * review proposed edits for. The proposals are pending changes on the Product and Architecture
 * pages, where Andy reads, edits, discards or sends them. AI-1289: the row lists each section with
 * the review's reason, linking to the section on its page; the proposed text stays on the page.
 * The reason is agent text: shown as plain text.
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
          // The first proposal's page gets the main link.
          const page = r.sections[0] ? SECTIONS[r.sections[0].id].page : "product";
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
              <ul className="text-xs text-muted-foreground">
                {r.sections.map((s) => (
                  <li key={s.id}>
                    <Link
                      to={
                        SECTIONS[s.id].page === "product"
                          ? "/p/$projectId/product"
                          : "/p/$projectId/architecture"
                      }
                      params={{ projectId: r.projectId }}
                      hash={s.id.split(".")[1] ?? s.id}
                      className="inline-flex min-h-11 items-center underline-offset-2 hover:underline sm:min-h-0"
                    >
                      {SECTIONS[s.id].title}
                    </Link>
                    {s.reason ? `: ${s.reason}` : ""}
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">
                Read each fix on its page, then discard it or send it as one PR.
              </p>
              <WhyYou projectId={r.projectId} item={{ type: "doc_fixes", row: r }} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
