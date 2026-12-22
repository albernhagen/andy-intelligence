import { useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { LayerOrderHint } from "@/components/RouteLayers";
import { RoutingChanges } from "@/components/routing/RoutingChanges";
import { RoutingEditor } from "@/components/routing/RoutingEditor";
import { ModelCatalogSection } from "@/components/models/ModelCatalog";
import { TaskEvalsSection } from "@/components/evals/TaskEvals";
import { GlobalSpendCaps } from "@/components/spend/GlobalSpendCaps";
import { Loading, QueryError } from "@/components/Status";
import { useRouting } from "@/lib/routing-queries";
import { SettingsTabs } from "@/components/SettingsTabs";

/**
 * Settings → Default models (AI-243: M9.8; rebuilt on direction A by AI-376): the global routing
 * defaults. Since AI-435 (ADR-0175) each project sets its own routing in its settings (Routing);
 * global is only what a project uses until it saves its own, never a ceiling. Four tier cards say
 * what each tier is for and which route runs now; steps pick a tier; providers are switches with
 * plain names. Every change collects in one save bar. Below: the change log, the model versions
 * the weekly refresh keeps current (AI-477), task evals (AI-700), and the global spend caps, which cap every project.
 */
export function ModelsPage() {
  const routing = useRouting();
  const [reverts, setReverts] = useState(0);
  // Unsaved changes in the editor: leaving or reloading asks first.
  const [dirty, setDirty] = useState(0);
  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname &&
      dirty > 0 &&
      !window.confirm(
        `Discard ${dirty === 1 ? "1 unsaved routing change" : `${dirty} unsaved routing changes`}?`,
      ),
    enableBeforeUnload: () => dirty > 0,
  });
  const data = routing.data;
  return (
    <section className="flex flex-col gap-4">
      <SettingsTabs />
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold">Default models</h1>
        <p className="text-sm text-muted-foreground">
          Default routing for projects that haven't set their own. Each project sets its routing in
          its settings, under Routing.
        </p>
      </header>
      {routing.isPending && <Loading />}
      {routing.isError && (
        <QueryError
          error={routing.error}
          what="the routing settings"
          onRetry={() => void routing.refetch()}
        />
      )}
      {data && (
        <>
          <RoutingEditor
            key={`global-${reverts}`}
            projectId={null}
            start={data.global}
            ifUpdatedAt={data.global.updatedAt}
            onDirtyChange={setDirty}
          />
          <LayerOrderHint />
          {/* A revert starts the editor again from the reverted routing. With unsaved changes it
              doesn't: the editor keeps them and offers Reload, as for any change made elsewhere. */}
          <RoutingChanges onReverted={() => dirty === 0 && setReverts((n) => n + 1)} />
          <ModelCatalogSection />
          <TaskEvalsSection />
          <GlobalSpendCaps />
        </>
      )}
    </section>
  );
}
