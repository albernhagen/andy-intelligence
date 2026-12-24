import { useState, type ReactNode } from "react";
import { TicketKey } from "@/components/TicketKey";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ActionButton } from "@/components/ui/action-button";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryError } from "@/components/Status";
import { ExternalButton, HandStep, MarkedLine, canMark } from "@/components/setup/HandStep";
import { RepoLimits } from "@/components/setup/RepoLimits";
import { RoutingStep } from "@/components/setup/RoutingStep";
import { MainButton, StepCard, StepPosition } from "@/components/setup/StepCard";
import { SystemProgress } from "@/components/setup/SystemProgress";
import {
  planApprovalProgress,
  usePlanApprovalFinished,
  usePlanChange,
} from "@/lib/plan-change-queries";
import { useMarkStep, useSetupFacts, useStartRefine } from "@/lib/setup-queries";
import {
  andyStepPosition,
  canOpen,
  onboardingStep,
  planChangeApprovalRunning,
  setupComplete,
  setupSteps,
  waitingOn,
  type SetupStep,
  type SetupStepKey,
} from "@andy/domain";
import type { ProvingRefine } from "@andy/contracts";
import { cn } from "@/lib/utils";

/**
 * `/p/<project>/setup` (AI-373, AI-381, AI-566): a new project's path from its repo to the first
 * agent task. Andy's steps (merge the baseline PR, brief, plan, builds on, and any step
 * that needs his command or mark) are direction B's one-step cards, in order, the next one open;
 * the system's steps (the App, the token sync, agent tasks) are progress lines below it, each with
 * its live status and, while not done, why and where it is fixed. The repo's limits sit above the
 * card. Each step ticks itself off from the API's facts, or from a mark Andy stored.
 */
export function SetupPage() {
  const { projectId } = useParams({ from: "/p/$projectId/setup" });
  const navigate = useNavigate();
  const s = useSetupFacts(projectId);
  const [picked, setPicked] = useState<SetupStepKey | null>(null);

  if (s.error) return <QueryError error={s.error} what="this project's setup" onRetry={s.retry} />;
  if (!s.facts || !s.project)
    return (
      <div className="space-y-3" aria-busy>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-96 w-full" />
      </div>
    );

  const all = setupSteps(s.facts);
  const steps = all.filter((x) => x.owner === "andy");
  const system = s.facts.onboarding.steps.filter((x) => x.owner === "system");
  const current = steps.find((x) => x.state === "current")?.key ?? null;
  // A done step can be opened to see it; a later one can't be done before its turn.
  const pickedStep = picked ? steps.find((x) => x.key === picked) : undefined;
  const shown = pickedStep && canOpen(pickedStep) ? pickedStep.key : current;
  const toBoard = () => void navigate({ to: "/p/$projectId", params: { projectId } });
  const repo = s.facts.onboarding.repo;
  const at = shown ? andyStepPosition(s.facts, shown) : null;
  const held = waitingOn(s.facts);

  return (
    <div className="mx-auto grid max-w-5xl gap-6 sm:grid-cols-[14rem_1fr]">
      <nav aria-label={`Set up ${s.project.name}`} className="space-y-3">
        <p className="text-xs font-medium text-muted-foreground">Set up {s.project.name}</p>
        <p className="text-xs text-muted-foreground max-sm:hidden">Your steps</p>
        <ol className="space-y-1 max-sm:hidden">
          {steps.map((step, i) => (
            <li key={step.key}>
              <StepRow
                step={step}
                n={i + 1}
                active={step.key === shown}
                onPick={() => setPicked(step.key)}
              />
            </li>
          ))}
        </ol>
        <p className="sm:hidden text-sm font-medium">
          {current
            ? `Step ${andyStepPosition(s.facts, current).n} of ${steps.length}: ${steps.find((x) => x.key === current)!.label}`
            : held
              ? `Waiting on: ${held.blocker.label}`
              : setupComplete(s.facts)
                ? "Setup is done"
                : "Your steps are done"}
        </p>
        {repo && (
          <p className="text-xs text-muted-foreground max-sm:hidden">Created with repo {repo}.</p>
        )}
      </nav>
      <div className="min-w-0 space-y-3">
        <RepoLimits limits={s.facts.onboarding.limits} />
        <StepPosition.Provider value={at}>
          <StepBody
            shown={shown}
            projectId={projectId}
            name={s.project.name}
            s={s}
            onBoard={toBoard}
            onNext={() => setPicked(null)}
          />
        </StepPosition.Provider>
        <SystemProgress steps={system} />
      </div>
    </div>
  );
}

function StepRow({
  step,
  n,
  active,
  onPick,
}: {
  step: SetupStep;
  /** Its place among Andy's steps. */
  n: number;
  active: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={!canOpen(step)}
      aria-current={active ? "step" : undefined}
      onClick={onPick}
      className={cn(
        "flex h-11 w-full items-center gap-2 rounded-md border px-2 text-left text-sm sm:h-9",
        "focus-visible:outline-2 focus-visible:outline-ring",
        active ? "border-border bg-raised font-medium" : "border-transparent",
        canOpen(step) ? "hover:bg-foreground/5" : "text-muted-foreground",
      )}
    >
      {step.state === "done" ? (
        <span className="inline-flex size-5 items-center justify-center rounded-full bg-success text-background">
          <Check className="size-3" aria-hidden />
          <span className="sr-only">Done:</span>
        </span>
      ) : (
        <span
          className={cn(
            "inline-flex size-5 items-center justify-center rounded-full border text-2xs tabular-nums",
            step.state === "current" ? "border-primary text-primary" : "border-border",
          )}
        >
          {n}
        </span>
      )}
      {step.label}
    </button>
  );
}

function StepBody({
  shown,
  projectId,
  name,
  s,
  onBoard,
  onNext,
}: {
  shown: SetupStepKey | null;
  projectId: string;
  name: string;
  s: ReturnType<typeof useSetupFacts>;
  onBoard: () => void;
  onNext: () => void;
}) {
  const facts = s.facts!;
  const next = <MainButton onClick={onNext}>Go to the next step</MainButton>;
  // AI-747, AI-961: approved milestones mean planned (a plan change, or planned before this path).
  const approved = facts.milestones?.approved ?? 0;
  const toRoadmap = (
    <Button asChild variant="outline" className="h-11 sm:h-9">
      <Link to="/p/$projectId/board/plan" params={{ projectId }}>
        Open the roadmap
      </Link>
    </Button>
  );
  switch (shown) {
    case null:
      return <DoneCard projectId={projectId} name={name} facts={facts} onBoard={onBoard} />;
    case "repo_app":
    case "baseline_pr":
    case "repo_settings":
    case "deploy_env":
    case "reusable_workflows":
    case "reviewer_token":
    case "agent_environment":
      return <HandStep projectId={projectId} step={onboardingStep(facts, shown)} onNext={onNext} />;
    case "model_routing":
      return (
        <RoutingStep
          projectId={projectId}
          step={onboardingStep(facts, "model_routing")}
          onNext={onNext}
        />
      );
    case "brief":
      if (facts.briefOnDefaultBranch === true)
        return (
          <StepCard step="brief" title="The brief is merged" onSubmit={onNext} actions={next}>
            <p className="text-sm">
              <code>docs/product/brief.md</code> is on the default branch. Agents read it as data.
            </p>
          </StepCard>
        );
      if (approved > 0)
        return (
          <StepCard
            step="brief"
            title="Planned before the brief step"
            onSubmit={onNext}
            actions={
              <>
                {toRoadmap}
                {next}
              </>
            }
          >
            <p className="text-sm">
              The roadmap already has approved milestones, planned before this setup path, so the
              brief step is skipped.
            </p>
          </StepCard>
        );
      if (s.brief && !s.brief.readable)
        return (
          <StepCard
            step="brief"
            title="Can't read the project's repo"
            actions={
              <Button asChild className="h-11 sm:h-9">
                <Link to="/settings/github">Open GitHub settings</Link>
              </Button>
            }
          >
            <p role="alert" className="text-sm text-destructive">
              {s.brief.problem}. The brief is a file on the repo, so the repo comes first.
            </p>
          </StepCard>
        );
      // AI-960: the brief is the top of the Product page; its docs PR writes the file.
      return (
        <StepCard
          step="brief"
          title="Write the brief on the Product page"
          actions={
            <Button asChild className="h-11 sm:h-9">
              <Link to="/p/$projectId/product" params={{ projectId }}>
                Open the Product page
              </Link>
            </Button>
          }
        >
          <p className="text-sm">
            The brief is the top of the Product page: what the product is, who it is for, and its
            goals. Press <strong>Draft empty sections</strong> there and an agent drafts every empty
            section from the repo. Read and edit the drafts, then press <strong>Send</strong>: its
            pull request writes <code>docs/product/brief.md</code>. This step is done once that pull
            request merges.
          </p>
        </StepCard>
      );
    case "plan":
      return (
        <PlanApproving projectId={projectId}>
          <PlanStep
            projectId={projectId}
            facts={facts}
            next={next}
            toRoadmap={toRoadmap}
            onNext={onNext}
          />
        </PlanApproving>
      );
    case "proving_refine":
      return <RefineStep projectId={projectId} facts={facts} onNext={onNext} onBoard={onBoard} />;
    case "builds_on":
      return (
        <BuildsOnStep
          projectId={projectId}
          on={onboardingStep(facts, "builds_on").status === "done"}
        />
      );
  }
}

/** The plan step (AI-961): done once a milestone is approved; else plan the first change. */
function PlanStep({
  projectId,
  facts,
  next,
  toRoadmap,
  onNext,
}: {
  projectId: string;
  facts: NonNullable<ReturnType<typeof useSetupFacts>["facts"]>;
  next: ReactNode;
  toRoadmap: ReactNode;
  onNext: () => void;
}) {
  const approved = facts.milestones?.approved ?? 0;
  if (approved > 0)
    return (
      <StepCard
        step="plan"
        title="Milestones are approved"
        onSubmit={onNext}
        actions={
          <>
            {toRoadmap}
            {next}
          </>
        }
      >
        <p className="text-sm">
          {approved} of {facts.milestones?.total ?? approved} milestones on the roadmap are
          approved.
        </p>
      </StepCard>
    );
  // AI-961: the first plan is a plan change, drafted from the Product page's edits.
  return (
    <StepCard
      step="plan"
      title="Plan the first change"
      actions={
        <>
          <Button asChild variant="outline" className="h-11 sm:h-9">
            <Link to="/p/$projectId/plan" params={{ projectId }}>
              Open the plan change
            </Link>
          </Button>
          <Button asChild className="h-11 sm:h-9">
            <Link to="/p/$projectId/product" params={{ projectId }}>
              Open the Product page
            </Link>
          </Button>
        </>
      }
    >
      <p className="text-sm">
        On the Product page, press <strong>Plan this change</strong>. Claude drafts milestones,
        epics and first tickets from the brief and your edits, with any questions it has. Approve it
        on the plan change page and its milestones land on the roadmap, approved. This step is done
        then.
      </p>
    </StepCard>
  );
}

/**
 * AI-896: while a plan change approval creates its records (queued in the background, or another
 * tab's), the plan step shows its progress instead; when it finishes, everything reloads.
 */
function PlanApproving({ projectId, children }: { projectId: string; children: ReactNode }) {
  const read = usePlanChange(projectId);
  const pc = read.data?.planChange;
  usePlanApprovalFinished(projectId, pc);
  if (pc?.status !== "approving") return <>{children}</>;
  const running = planChangeApprovalRunning(pc, new Date());
  return (
    <StepCard
      step="plan"
      title={running ? "Approving the plan change" : "The plan change approval stopped part way"}
      actions={
        <Button asChild className="h-11 sm:h-9">
          <Link to="/p/$projectId/plan" params={{ projectId }}>
            Open the plan change
          </Link>
        </Button>
      }
    >
      <p role="status" className="text-sm tabular-nums">
        {planApprovalProgress(pc)}.{" "}
        {running
          ? "It runs in the background; this step is done when its milestones are approved."
          : "Finish it on the plan change page."}
      </p>
    </StepCard>
  );
}

/**
 * No card of Andy's is left (AI-566): setup is done, with the roadmap next; or the system's steps
 * are still going, listed below the card.
 */
function DoneCard({
  projectId,
  name,
  facts,
  onBoard,
}: {
  projectId: string;
  name: string;
  facts: NonNullable<ReturnType<typeof useSetupFacts>["facts"]>;
  onBoard: () => void;
}) {
  const navigate = useNavigate();
  const toRoadmap = () => void navigate({ to: "/p/$projectId/board/plan", params: { projectId } });
  const held = waitingOn(facts);
  if (held)
    return (
      <StepCard
        step={held.next.key}
        title={`Waiting on: ${held.blocker.label}`}
        onSubmit={onBoard}
        actions={<MainButton onClick={onBoard}>Open the board</MainButton>}
      >
        <p className="text-sm">
          Your next step, {held.next.label}, opens once the system finishes {held.blocker.label}.
          Its line below says what is left, or why it stopped and where to fix it.
        </p>
      </StepCard>
    );
  if (!setupComplete(facts))
    return (
      <StepCard
        step="builds_on"
        title="Your steps are done"
        onSubmit={onBoard}
        actions={<MainButton onClick={onBoard}>Open the board</MainButton>}
      >
        <p className="text-sm">
          The system is still finishing the steps below. Each line turns green on its own; one that
          stops says why and links to where it is fixed.
        </p>
      </StepCard>
    );
  return (
    <StepCard
      step="builds_on"
      title={`${name} is set up`}
      onSubmit={toRoadmap}
      actions={<MainButton onClick={toRoadmap}>Open the plan</MainButton>}
    >
      <p className="text-sm">
        Every setup step is done and builds are on. Ready tickets in approved milestones are built
        from here; the plan (Board → Plan) shows what comes next.
      </p>
      <RefineResult refine={facts.onboarding.refine} />
    </StepCard>
  );
}

/** The proving refine's result (runbook step 8): what the newest refine task did. */
function RefineResult({ refine }: { refine: ProvingRefine }) {
  if (refine.status === "none" || refine.status === "unknown") return null;
  const text = {
    running: "A refine task is running",
    succeeded: "The refine succeeded",
    failed: "The last refine failed",
  }[refine.status];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm">
      <span>
        {text}
        {refine.ticketKey && (
          <>
            {" on "}
            <TicketKey ticketKey={refine.ticketKey} />
          </>
        )}
        {refine.error && <span className="block text-xs text-destructive">{refine.error}</span>}
      </span>
      <Badge
        variant={
          refine.status === "succeeded"
            ? "success"
            : refine.status === "running"
              ? "running"
              : "danger"
        }
      >
        {refine.status === "succeeded"
          ? "Done"
          : refine.status === "running"
            ? "Running"
            : "Failed"}
      </Badge>
    </div>
  );
}

/**
 * Step 10: one refine proves the agent environment's token (runbook step 8). Offers to start it
 * on an Up-next ticket and shows the task's result; read live from the project's agent tasks.
 */
function RefineStep({
  projectId,
  facts,
  onNext,
  onBoard,
}: {
  projectId: string;
  facts: NonNullable<ReturnType<typeof useSetupFacts>["facts"]>;
  onNext: () => void;
  onBoard: () => void;
}) {
  const start = useStartRefine(projectId);
  const mark = useMarkStep(projectId);
  const step = onboardingStep(facts, "proving_refine");
  const refine = facts.onboarding.refine;
  const candidate = refine.candidate;
  const done = step.status === "done";
  const canStart = !done && refine.status !== "running" && candidate !== null;
  const startRefine = (ticketId: string) => () =>
    // eslint-disable-next-line no-restricted-syntax -- the step's main button (with its keyboard shortcut) also runs from the card's submit, and the card shows this write's error below
    start.mutate(ticketId);
  const main = done ? (
    <MainButton onClick={onNext}>Go to the next step</MainButton>
  ) : canStart ? (
    <MainButton onClick={startRefine(candidate.id)} disabled={start.isPending}>
      Start the first refine
    </MainButton>
  ) : (
    <MainButton onClick={onBoard}>Open the board</MainButton>
  );
  return (
    <StepCard
      step="proving_refine"
      title={step.label}
      meta="read live"
      onSubmit={done ? onNext : canStart ? startRefine(candidate.id) : onBoard}
      hint="A refine uses Claude quota: one agent task of a few minutes."
      actions={
        <>
          {refine.url && <ExternalButton label="Open the refine's run" url={refine.url} />}
          {!done && !candidate && refine.status !== "running" && (
            <Button asChild variant="outline" className="h-11 sm:h-9">
              <Link to="/p/$projectId/board/plan" params={{ projectId }}>
                Open the roadmap
              </Link>
            </Button>
          )}
          {canMark(step) && !step.marked && (
            <ActionButton
              mutation={mark}
              variables={{ step: "proving_refine", done: true }}
              pending="Marking…"
              done={false}
              // The card shows this write's error below.
              showError={false}
              variant="outline"
              className="h-11 sm:h-9"
            >
              Mark done
            </ActionButton>
          )}
          {main}
        </>
      }
    >
      <p className="text-sm">{step.instruction}</p>
      {!done && refine.status !== "running" && (
        <p className="text-sm text-muted-foreground">
          {candidate ? (
            <>
              It runs on{" "}
              <TicketKey ticketKey={candidate.key} title={candidate.title} keyClassName="" />.
            </>
          ) : (
            "No ticket is in Up next yet. Tickets come from epics: on the roadmap, open a milestone's epic and press Draft tickets, approve them, then move one to Up next on the board (auto-refine then starts it)."
          )}
        </p>
      )}
      <RefineResult refine={refine} />
      {refine.status === "unknown" && (
        <p className="text-sm text-muted-foreground">{step.checks[0]?.detail}</p>
      )}
      {step.marked && (
        <MarkedLine mark={step.marked} step="proving_refine" write={mark} />
      )}
      {start.error && <QueryError error={start.error} />}
      {mark.error && <QueryError error={mark.error} />}
    </StepCard>
  );
}

/** Step 11: builds on, set in project settings by Andy only (ADR-0063). */
function BuildsOnStep({ projectId, on }: { projectId: string; on: boolean }) {
  const navigate = useNavigate();
  const toSettings = () => void navigate({ to: "/p/$projectId/settings", params: { projectId } });
  return (
    <StepCard
      step="builds_on"
      title="Turn builds on"
      meta="read live"
      onSubmit={toSettings}
      hint="Builds stay off until you turn them on; agent tasks use Claude quota."
      actions={<MainButton onClick={toSettings}>Open build settings</MainButton>}
    >
      <ul className="divide-y divide-border rounded-md border border-border text-sm">
        <li className="flex items-center justify-between gap-2 p-3">
          <span>
            Builds on
            <span className="block text-xs text-muted-foreground">
              Agent tasks may build Ready tickets. Set in project settings, by you only.
            </span>
          </span>
          <Badge variant={on ? "success" : "attention"}>{on ? "On" : "Off"}</Badge>
        </li>
      </ul>
    </StepCard>
  );
}
