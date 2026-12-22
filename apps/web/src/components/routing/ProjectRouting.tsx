import { useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { alwaysOnProviders } from "@andy/domain";
import { LayerOrderHint } from "@/components/RouteLayers";
import { Loading, QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { useConfirmRouting, useRouting } from "@/lib/routing-queries";
import { PROVIDER_LABELS } from "@/lib/settings-labels";
import { RoutingEditor } from "./RoutingEditor";

/**
 * Project settings → Models (AI-435, ADR-0175): this project's model routing. A project with
 * its own routing runs exactly that; one without runs on the global defaults (Settings → Default models)
 * until it saves here, or keeps the defaults as its own with one button (AI-439). Leaving the page or the section with unsaved changes asks first. Its
 * changes are in the project's Changes section.
 */
export function ProjectRouting({ projectId }: { projectId: string }) {
  const routing = useRouting(projectId);
  const confirm = useConfirmRouting(projectId);
  const [dirty, setDirty] = useState(0);
  useBlocker({
    // Any navigation, as another section is the same path with another hash, which the blocker's
    // locations don't carry.
    shouldBlockFn: () =>
      dirty > 0 &&
      !window.confirm(
        `Discard ${dirty === 1 ? "1 unsaved routing change" : `${dirty} unsaved routing changes`}?`,
      ),
    enableBeforeUnload: () => dirty > 0,
  });
  if (routing.isPending) return <Loading />;
  if (routing.isError)
    return (
      <QueryError
        error={routing.error}
        what="the routing settings"
        onRetry={() => void routing.refetch()}
      />
    );
  const project = routing.data.projects.find((p) => p.projectId === projectId);
  if (!project) return <p className="text-muted-foreground">Project not found.</p>;
  const locked = alwaysOnProviders(projectId);
  return (
    <section aria-label="Models" className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {project.config
          ? "This project has its own routing."
          : "This project uses the global defaults (Settings → Default models); saving here gives it its own routing."}
        {locked.length > 0 &&
          ` ${locked.map((k) => PROVIDER_LABELS[k].name).join(", ")} stays on for this project.`}
      </p>
      {!project.config && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-11 sm:h-9"
            disabled={confirm.isPending || dirty > 0}
            onClick={() => confirm.mutate(undefined)}
          >
            Keep these as this project's routing
          </Button>
          <span className="text-xs text-muted-foreground">
            Saves the routing shown without changes, so a later change to the global defaults
            doesn't move it.
          </span>
          {confirm.error && <QueryError error={confirm.error} />}
        </div>
      )}
      <RoutingEditor
        key={projectId}
        projectId={projectId}
        start={project.effective}
        ifUpdatedAt={project.config?.updatedAt ?? null}
        onDirtyChange={setDirty}
      />
      <LayerOrderHint />
    </section>
  );
}
