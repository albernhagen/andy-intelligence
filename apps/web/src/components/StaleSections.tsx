import { Link } from "@tanstack/react-router";
import { SECTIONS, SECTION_STALE_DAYS, staleSections } from "@andy/domain";
import { dateOnly } from "@/lib/format";
import { useSections } from "@/lib/doc-page-queries";

/**
 * AI-778: the Product and Architecture sections written but not confirmed in the last 30 days
 * (never confirmed counts), on the State page. A merged docs PR, a review or Andy confirms one.
 * Shows nothing while the sections load, fail to read or none is stale.
 */
export function StaleSections({ projectId }: { projectId: string }) {
  const product = useSections(projectId, "product");
  const architecture = useSections(projectId, "architecture");
  const now = new Date();
  const rows = [product.data, architecture.data].flatMap((d) =>
    d?.readable ? staleSections(d.sections, now).map((s) => ({ ...s, page: d.page })) : [],
  );
  if (rows.length === 0) return null;
  return (
    <section aria-label="Sections not confirmed" className="space-y-2 rounded-md border p-3">
      <h3 className="heading-section">
        Not confirmed in {SECTION_STALE_DAYS} days{" "}
        <span className="text-muted-foreground tabular-nums">{rows.length}</span>
      </h3>
      <ul className="space-y-1 text-sm">
        {rows.map((r) => (
          <li key={r.id}>
            <Link
              to={r.page === "product" ? "/p/$projectId/product" : "/p/$projectId/architecture"}
              params={{ projectId }}
              className="underline-offset-2 hover:underline"
            >
              {SECTIONS[r.id].title}
            </Link>{" "}
            <span className="text-muted-foreground">
              ({r.page};{" "}
              {r.confirmedAt ? `last confirmed ${dateOnly(r.confirmedAt)}` : "never confirmed"})
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
