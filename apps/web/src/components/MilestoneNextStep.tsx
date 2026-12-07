import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import type { Milestone } from "@/lib/roadmap";
import { cn } from "@/lib/utils";
import { WorkflowStrip } from "@/components/WorkflowStrip";

/** The id of the milestone page's interview section, the target of every next-step link. */
export const INTERVIEW_ANCHOR = "milestone-interview";

/**
 * A milestone's next step (AI-453), on its roadmap row and its own page: one line that leads
 * into its interview with Claude (ADR-0181, ADR-0182), even once it has epics (AI-517), reopens
 * one under way, or, with chat off,
 * says why and names the other way. Derived by the API (`nextStep`); nothing when there is none.
 */
export function MilestoneNextStep({
  projectId,
  milestone: m,
  onPage = false,
  className,
}: {
  projectId: string;
  milestone: Milestone;
  /** On the milestone's own page, whose interview section already says why it can't start. */
  onPage?: boolean;
  className?: string;
}) {
  const step = m.nextStep;
  if (!step) return null;
  if (onPage && (step.kind === "chat_off" || step.kind === "interview_busy")) return null;
  const interview = (label: string, milestoneId = m.id) => (
    <Link
      to="/p/$projectId/m/$milestoneId"
      params={{ projectId, milestoneId }}
      hash={INTERVIEW_ANCHOR}
      className={LINK}
    >
      {label}
    </Link>
  );
  const refine = step.kind === "refine_interview";
  let line: ReactNode;
  if (step.kind === "start_interview") {
    line = <>No epics yet. {interview("Interview with Claude")} to draft its epics and tickets.</>;
  } else if (step.kind === "continue_interview") {
    line = (
      <>
        {step.accepting
          ? "Accepting the interview's proposal didn't finish."
          : step.proposal
            ? "A proposal from your interview waits for your accept."
            : "Your interview with Claude is under way."}{" "}
        {interview("Reopen the interview")}
      </>
    );
  } else if (step.kind === "refine_interview") {
    line = (
      <>
        {interview("Interview with Claude")} to refine it: Claude asks questions and proposes only
        the epics and tickets it still lacks.
      </>
    );
  } else if (step.kind === "interview_busy") {
    line = (
      <>
        No epics yet. Its interview with Claude can start once the one for{" "}
        {interview(step.name, step.milestoneId)} is accepted or started over.
      </>
    );
  } else {
    line = (
      <>
        No epics yet. Chat with Claude is off: {step.reason}.{" "}
        <Link to="/p/$projectId/settings" params={{ projectId }} hash="models" className={LINK}>
          Model routing
        </Link>{" "}
        turns it on. Or{" "}
        <Link
          to="/p/$projectId/m/$milestoneId"
          params={{ projectId, milestoneId: m.id }}
          className={LINK}
        >
          add an epic
        </Link>{" "}
        and use Breakdown to draft its tickets.
      </>
    );
  }
  return (
    <p
      data-next-step={step.kind}
      className={cn("text-sm", refine && "text-muted-foreground", className)}
    >
      {/* Optional, not owed: its own quieter label beside a real next step (drafts waiting). */}
      <span className="font-medium">{refine ? "Refine:" : "Next step:"}</span> {line}
    </p>
  );
}

const LINK =
  "inline-flex min-h-11 items-center underline sm:min-h-0 focus-visible:outline-2 focus-visible:outline-ring";

/**
 * What leads a milestone (AI-536): its workflow strip, with the optional Refine line beside it
 * when it already has epics; the AI-453 next-step line where the roadmap has no strip.
 */
export function MilestoneLead({
  projectId,
  milestone: m,
  onPage = false,
  className,
}: {
  projectId: string;
  milestone: Milestone;
  onPage?: boolean;
  className?: string;
}) {
  if (!m.workflow) {
    return (
      <MilestoneNextStep
        projectId={projectId}
        milestone={m}
        onPage={onPage}
        className={className}
      />
    );
  }
  return (
    <>
      <div className={className}>
        <WorkflowStrip workflow={m.workflow} compact={!onPage} />
      </div>
      {/* Optional, not the lead: refining a milestone that already has epics (AI-517). */}
      {m.nextStep?.kind === "refine_interview" && (
        <MilestoneNextStep
          projectId={projectId}
          milestone={m}
          onPage={onPage}
          className={className}
        />
      )}
    </>
  );
}
