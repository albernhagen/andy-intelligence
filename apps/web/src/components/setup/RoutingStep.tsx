import { Link } from "@tanstack/react-router";
import type { OnboardingStep } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { Loading, QueryError } from "@/components/Status";
import { RoutingSummary } from "@/components/routing/RoutingSummary";
import { MainButton, StepCard } from "@/components/setup/StepCard";
import { useConfirmRouting, useRouting } from "@/lib/routing-queries";

/**
 * Setup's Model routing step (AI-439): the routing the project runs on, in the two step groups.
 * Since AI-541 a project saves the global defaults as its own when created (an older one on its
 * first setup read), so the step is done without a click; the save button stays only for when
 * that save couldn't happen. Changing it happens in project settings → Models.
 */
export function RoutingStep({
  projectId,
  step,
  onNext,
}: {
  projectId: string;
  step: OnboardingStep;
  onNext: () => void;
}) {
  const routing = useRouting(projectId);
  const confirm = useConfirmRouting(projectId);
  const done = step.status === "done";
  const project = routing.data?.projects.find((p) => p.projectId === projectId);
  const save = () =>
    // eslint-disable-next-line no-restricted-syntax -- the step's main button (with its keyboard shortcut) also runs from the card's submit, and the card shows this write's error below
    confirm.mutate(undefined, {
      onSuccess: () =>
        toast({
          title: "Routing saved",
          description: "Saved as this project's own routing.",
        }),
    });
  const ready = project !== undefined && !confirm.isPending;
  return (
    <StepCard
      step="model_routing"
      title={step.label}
      meta="read live"
      onSubmit={done ? onNext : ready ? save : undefined}
      hint="Chat is paid per use and held by the spend caps; agent tasks use Claude quota."
      actions={
        <>
          <Button asChild variant="outline" className="h-11 sm:h-9">
            <Link to="/p/$projectId/settings" params={{ projectId }} hash="models">
              Change the routing
            </Link>
          </Button>
          {done ? (
            <MainButton onClick={onNext}>Go to the next step</MainButton>
          ) : (
            <MainButton onClick={save} disabled={!ready}>
              Save this routing
            </MainButton>
          )}
        </>
      }
    >
      <p className="text-sm">
        {done
          ? "Saved as this project's own routing from the global defaults, so there's nothing to confirm. A later change to the global defaults doesn't move it."
          : "This is what each step runs on, from the global defaults. It couldn't be saved as this project's own routing yet: save it, or change it first."}
      </p>
      {routing.isPending ? (
        <Loading />
      ) : routing.isError ? (
        <QueryError
          error={routing.error}
          what="the routing settings"
          onRetry={() => void routing.refetch()}
        />
      ) : project ? (
        <RoutingSummary config={project.effective} />
      ) : null}
      {step.status === "unknown" && (
        <p role="status" className="text-sm text-attention">
          Can't tell whether this is confirmed: {step.checks[0]?.detail}
        </p>
      )}
      {confirm.error && <QueryError error={confirm.error} />}
    </StepCard>
  );
}
