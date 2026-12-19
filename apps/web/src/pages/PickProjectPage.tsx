import { Link, useRouterState } from "@tanstack/react-router";
import { ViewTabs } from "@/components/ViewTabs";
import { Loading, QueryError } from "@/components/Status";
import { useProjects } from "@/lib/queries";
import { ProjectMark } from "@/components/ProjectMark";
import { showsError } from "@/lib/live";
import { DOC_PAGES } from "@/lib/product-pages";
import { scopePath, sectionFromPath } from "@/lib/scope";

/**
 * Stages, In flight, Product or Architecture under All projects: each shows one project, so ask which
 * (ADR-0059, AI-775). Picking one opens the same screen in that project.
 */
export function PickProjectPage() {
  const projects = useProjects();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const section = sectionFromPath(pathname);
  const doc = section === "product" || section === "architecture" ? section : null;
  // The board's Stages or In flight (AI-902): both show one project.
  const page = doc ?? (section === "in-flight" ? "in-flight" : "board");
  const title = doc ? DOC_PAGES[doc].label : "Board";
  return (
    <section className="max-w-2xl space-y-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="text-lg font-medium">{title}</h2>
        {!doc && <ViewTabs under="board" />}
      </div>
      <p className="text-muted-foreground">
        {doc ? `The ${title} page` : page === "board" ? "A board" : "In flight"} shows one project.
        Pick one:
      </p>
      {projects.isPending && <Loading />}
      {showsError(projects) && (
        <QueryError
          error={projects.error}
          what="the projects"
          onRetry={() => void projects.refetch()}
        />
      )}
      {projects.data?.length === 0 && (
        <p className="text-muted-foreground">
          No projects yet.{" "}
          <Link to="/projects" className="text-foreground underline-offset-2 hover:underline">
            Add project
          </Link>
        </p>
      )}
      {!!projects.data?.length && (
        <ul className="divide-y divide-border rounded-md border border-border">
          {projects.data.map((p) => (
            <li key={p.id}>
              <Link
                to={scopePath({ kind: "project", projectId: p.id }, page)}
                className="flex h-8 items-center gap-2 px-3 hover:bg-muted"
              >
                <ProjectMark project={p} /> {p.name}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
