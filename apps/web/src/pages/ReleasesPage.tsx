import { useState } from "react";
import { useParams } from "@tanstack/react-router";
import { PageHeader } from "@/components/PageHeader";
import { ViewTabs } from "@/components/ViewTabs";
import { Loading, QueryError } from "@/components/Status";
import {
  EnvironmentReleases,
  RunbookLink,
  rollbackLine,
} from "@/components/releases/EnvironmentReleases";
import { ReleaseActions } from "@/components/releases/ReleaseActions";
import { EmptyState } from "@/components/ui/empty-state";
import { Segmented } from "@/components/ui/segmented";
import { showsError } from "@/lib/live";
import { useProjects } from "@/lib/queries";
import { useRollback } from "@/lib/release-queries";
import { cn } from "@/lib/utils";

/**
 * Releases (AI-189: M6.10, ADR-0114) under `/p/<project>/releases`: one column per environment
 * the project has, each listing its deployments newest first, led by what shipped and the live one
 * marked (AI-550); a deployment expands to its release notes. A side-navigation destination
 * (AI-550). Promote is AI-199: M6.12's `ReleaseActions`, above the columns; rollback is per release.
 * Project-scoped only: releases are per project.
 */
export function ReleasesPage() {
  const { projectId = "" } = useParams({ strict: false });
  const projects = useProjects();
  const [picked, setPicked] = useState<"prod" | "dev">("prod");
  // One rollback write for the page: the one-a-minute cap is per project, not per column.
  const rollback = useRollback(String(projectId));

  const header = <PageHeader title="Insights" tabs={<ViewTabs under="insights" />} />;

  if (projects.isPending) return <Loading />;
  if (projects.data === undefined || showsError(projects))
    return (
      <QueryError
        error={projects.error}
        what="the projects"
        onRetry={() => void projects.refetch()}
      />
    );
  const project = projects.data.find((p) => p.id === projectId);
  if (!project) return <p className="text-muted-foreground">Project not found.</p>;

  if (project.deployKind === "none")
    return (
      <section>
        {header}
        <EmptyState
          title="This project doesn't deploy."
          description="Its deploy kind is none, so it has no environments or deployments. Pick a deploy kind in the project's settings. Cloud Run also needs its environments set up with the deploy runbook."
          action={<RunbookLink />}
        />
      </section>
    );

  // The environments setting is read only for Cloud Run; an own workflow's runs are all prod.
  const ownWorkflow = project.deployKind === "own-workflow";
  const environments: ("dev" | "prod")[] =
    project.environments === "dev-and-prod" && !ownWorkflow ? ["dev", "prod"] : ["prod"];
  const repo = project.repos[0] ?? null;
  const line = rollbackLine(rollback);
  return (
    <section>
      {header}
      <div className="space-y-4">
        <ReleaseActions
          projectId={projectId}
          deployKind={project.deployKind}
          environments={project.environments}
        />
        {line && (
          <p role="status" className="text-sm text-muted-foreground">
            {line}
          </p>
        )}
        {environments.length > 1 && (
          // Below sm the columns show one at a time (design.md "Phone").
          <Segmented
            label="Environment"
            value={picked}
            options={environments.map((e) => ({ value: e, label: e }))}
            onChange={setPicked}
            className="sm:hidden"
          />
        )}
        <div className={cn("grid items-start gap-4", environments.length > 1 && "sm:grid-cols-2")}>
          {environments.map((e) => (
            <div key={e} className={cn("min-w-0", e !== picked && "max-sm:hidden")}>
              <EnvironmentReleases
                projectId={projectId}
                environment={e}
                repo={repo}
                rollback={rollback}
                ownWorkflow={ownWorkflow}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
