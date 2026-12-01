import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { useProjectPlan, useSetupFacts } from "@/lib/setup-queries";
import { STEP_COUNT, nextStep, showsSetupBar, stepNumber, stepsLeft } from "@/lib/setup-steps";

/**
 * The board's setup bar (AI-373): while a new project has unfinished setup steps, which one is
 * next, how many are left and one button that opens it. Shown until setup is finished (AI-430),
 * for a project with no stories yet or one with a plan; a project with stories and no plan (made
 * before this path) reads only its plan, never the other setup facts.
 */
export function SetupNextStep({
  projectId,
  storyCount,
}: {
  projectId: string;
  storyCount: number;
}) {
  const plan = useProjectPlan(projectId, storyCount > 0);
  const wanted = storyCount === 0 || (plan.data?.plan ?? null) !== null;
  const s = useSetupFacts(projectId, wanted);
  if (!wanted || !s.facts || !s.project) return null;
  if (!showsSetupBar(storyCount, s.facts)) return null;
  const step = nextStep(s.facts)!;
  const left = stepsLeft(s.facts);
  return (
    <section
      aria-label="Setup"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-raised px-3 py-2"
    >
      <p className="text-sm">
        <span className="text-muted-foreground">
          Set up {s.project.name} · step {stepNumber(step.key)} of {STEP_COUNT}:
        </span>{" "}
        <span className="font-medium">{step.label}</span>{" "}
        <span className="text-muted-foreground">
          ({left} {left === 1 ? "step" : "steps"} left)
        </span>
      </p>
      <Button asChild size="sm" className="h-11 sm:h-8">
        <Link to="/p/$projectId/setup" params={{ projectId }}>
          {step.label}
        </Link>
      </Button>
    </section>
  );
}
