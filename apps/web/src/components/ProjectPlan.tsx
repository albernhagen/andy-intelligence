import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProjectPlan as Plan } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { DraftQuestions, type RedraftOutcome } from "@/components/DraftQuestions";
import { QueryError } from "@/components/Status";
import { useAnswerPlanQuestion, useRedraftPlan } from "@/lib/setup-queries";
import { unwrap, useApi } from "@/lib/api";
import { kickAutoPlan } from "@/lib/auto-plan-kick";
import { useLivePoll } from "@/lib/live";
import { useMilestones } from "@/lib/queries";
import { Markdown, InlineMarkdown } from "@/components/Markdown";
import { WhyYou } from "@/components/inbox/WhyYou";

/**
 * Project plans (AI-108, AI-65): a new project's milestones, proposed from the plan-project
 * procedure, wait here and in the Needs-you inbox until Andy approves (one epic per milestone)
 * or rejects with a reason. All plan text is untrusted: shown as plain text, never markdown.
 */

/** The project's plan on its settings page: none yet, waiting (with the decision), or decided. */
export function ProjectPlanPanel({ projectId }: { projectId: string }) {
  const api = useApi();
  const plan = useQuery({
    // Polled, so a plan a plan-project task proposes shows without a reload (AI-320).
    ...useLivePoll("slow"),
    queryKey: ["project-plan", projectId],
    queryFn: async () =>
      unwrap(await api.GET("/api/projects/{projectId}/plan", { params: { path: { projectId } } })),
  });
  if (plan.error)
    return (
      <QueryError error={plan.error} what="the project plan" onRetry={() => void plan.refetch()} />
    );
  const current = plan.data?.plan;
  if (plan.data === undefined) return null;
  return (
    <section aria-label="Project plan" className="space-y-2 rounded-md border border-border p-3">
      <h3 className="text-sm font-medium">Project plan</h3>
      {current === null || current === undefined ? (
        <>
          <p className="text-sm text-muted-foreground">
            No plan yet: start a plan-project agent task, or ask a Claude session to plan this
            project. Its proposed milestones show here for you to approve.
          </p>
          <StartPlanTask projectId={projectId} />
        </>
      ) : current.status === "proposed" || current.status === "approving" ? (
        <WaitingPlan projectId={projectId} plan={current} />
      ) : current.status === "approved" ? (
        <p className="text-sm">Approved: {current.epicIds.length} epics created.</p>
      ) : (
        <>
          <p className="text-sm">
            Rejected: <InlineMarkdown>{current.reason ?? ""}</InlineMarkdown>. Start a new
            plan-project agent task, or ask a Claude session for a new plan.
          </p>
          <StartPlanTask projectId={projectId} />
        </>
      )}
    </section>
  );
}

/**
 * Starts a plan-project agent task (AI-320; the route AI-134 added, as MCP `start_plan_project`):
 * owner only, refused while one is in flight or at the agent-task caps. The task reads the brief
 * and proposes the plan, which then shows in this panel.
 */
function StartPlanTask({ projectId }: { projectId: string }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const start = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan/agent-task", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  if (start.data)
    return (
      <p className="text-sm">
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId, runId: start.data.id }}
          className="underline underline-offset-2"
        >
          Agent task · plan-project
        </Link>{" "}
        started. Its plan shows here when it finishes.
      </p>
    );
  return (
    <div className="space-y-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-11 sm:h-8"
        disabled={start.isPending}
        onClick={() => start.mutate()}
      >
        Start plan-project task
      </Button>
      <p className="text-xs text-muted-foreground">Reads the brief; uses Claude quota.</p>
      {start.error && <QueryError error={start.error} />}
    </div>
  );
}

/**
 * Plans waiting for Andy (every project's, or one project's), for the inbox and the shell's
 * Needs-you counts; polled like the waiting breakdowns, so a new plan reaches the header (AI-478).
 */
export function useWaitingPlans(projectId?: string) {
  const api = useApi();
  const waiting = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["project-plans-waiting"],
    queryFn: async () => unwrap(await api.GET("/api/project-plans/waiting")),
  });
  const shown = (waiting.data ?? []).filter((w) => !projectId || w.projectId === projectId);
  return { shown, error: waiting.error, refetch: waiting.refetch };
}

/** Every project's waiting plan, for the inbox; with `projectId`, only that project's. */
export function ProjectPlansWaiting({ projectId }: { projectId?: string }) {
  const { shown, error, refetch } = useWaitingPlans(projectId);
  if (error)
    return (
      <QueryError error={error} what="the waiting project plans" onRetry={() => void refetch()} />
    );
  if (shown.length === 0) return null;
  return (
    <section aria-label="Project plans" className="space-y-2">
      {shown.map((w) => (
        <article
          key={w.projectId}
          aria-label={`${w.key}: ${w.name}: plan`}
          // AI-544: a stop for j / k; 1 focuses Approve.
          tabIndex={0}
          data-nav-item
          className="space-y-2 rounded-md border border-border p-3 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <h3 className="text-sm font-medium">
            {w.key}: {w.name}: plan waiting for you
          </h3>
          <WhyYou projectId={w.projectId} item={{ type: "plan" }} />
          <WaitingPlan projectId={w.projectId} plan={w.plan} />
        </article>
      ))}
    </section>
  );
}

/**
 * "Approve: create 3 epics" or, when the plan adopts existing milestones (AI-748), "Approve:
 * create 2 epics, adopt 5 milestones", so the button says exactly what approval does.
 */
export function planApproveLabel(items: readonly { milestoneId?: string | undefined }[]): string {
  const adopted = items.filter((m) => m.milestoneId).length;
  const created = items.length - adopted;
  const create = `create ${created} ${created === 1 ? "epic" : "epics"}`;
  if (adopted === 0) return `Approve: ${create}`;
  const adopt = `adopt ${adopted} existing ${adopted === 1 ? "milestone" : "milestones"}`;
  return created === 0 ? `Approve: ${adopt}` : `Approve: ${create}, ${adopt}`;
}

/** AI-748: which existing milestone a planned item adopts; approval creates nothing for it. */
function AdoptsLine({ projectId, milestoneId }: { projectId: string; milestoneId: string }) {
  const milestones = useMilestones(projectId);
  if (!milestones.data) return null;
  const found = milestones.data.find((m) => m.id === milestoneId);
  const kind = found?.status === "parked" ? "parked" : "existing";
  return (
    <span className="block text-xs text-muted-foreground">
      {found
        ? `Adopts ${kind} milestone ${found.name}: approval approves it and creates no new epic.`
        : "Adopts a milestone that no longer exists: approval refuses it; reject the plan and submit it again."}
    </span>
  );
}

/** A proposed plan's milestones in order, with Approve and Reject (a reason is required). */
function WaitingPlan({ projectId, plan }: { projectId: string; plan: Plan }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const approving = plan.status === "approving";
  const created = plan.proposal.milestones.filter((m) => !m.milestoneId).length;
  const decide = useMutation({
    mutationFn: async (body: { decision: "approved" } | { decision: "rejected"; reason: string }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan/decision", {
          params: { path: { projectId } },
          body,
        }),
      ),
    onSuccess: (_data, body) => {
      // AI-546: the plan's approved milestones get their epics' tickets drafted (auto-plan).
      if (body.decision === "approved") kickAutoPlan(api, queryClient, projectId);
      return queryClient.invalidateQueries();
    },
  });
  return (
    <div className="space-y-2 text-sm">
      <Markdown breaks>{plan.proposal.summary}</Markdown>
      <ol aria-label="Milestones" className="list-decimal space-y-1 pl-5">
        {plan.proposal.milestones.map((m, i) => (
          <li key={i}>
            <span className="font-medium">{m.title}</span>:{" "}
            <InlineMarkdown>{m.goal}</InlineMarkdown>
            {m.milestoneId && <AdoptsLine projectId={projectId} milestoneId={m.milestoneId} />}
            <span className="block text-xs text-muted-foreground">
              Done when: {m.doneWhen.join("; ")}
            </span>
            {m.case && (
              // ADR-0149: approving the plan approves its milestones, so the case shows here.
              <span className="block text-xs text-muted-foreground">
                Serves: {m.case.serves}. Expected return: {m.case.expectedReturn} Cheapest test:{" "}
                {m.case.cheapestTest}
              </span>
            )}
          </li>
        ))}
      </ol>
      {!approving && <PlanQuestions projectId={projectId} plan={plan} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          className="h-11 sm:h-8"
          data-nav-choice
          disabled={decide.isPending}
          onClick={() => decide.mutate({ decision: "approved" })}
        >
          {approving
            ? `Finish approval: ${plan.epicIds.length} of ${created} epics created`
            : planApproveLabel(plan.proposal.milestones)}
        </Button>
        {!approving && (
          <RejectControls
            decide={(r) => decide.mutate({ decision: "rejected", reason: r })}
            pending={decide.isPending}
          />
        )}
      </div>
      {decide.error && <QueryError error={decide.error} />}
    </div>
  );
}

/**
 * The waiting plan's open decisions (AI-486), answerable here, in the inbox and on the approve
 * step; the last required answer redrafts the plan (a chat turn, or a plan-project task).
 */
export function PlanQuestions({ projectId, plan }: { projectId: string; plan: Plan }) {
  const answer = useAnswerPlanQuestion(projectId);
  const redraft = useRedraftPlan(projectId);
  const outcome: RedraftOutcome | null = redraft.data ?? answer.data?.redraft ?? null;
  return (
    <DraftQuestions
      questions={plan.proposal.questions}
      answers={plan.answers}
      pending={answer.isPending || redraft.isPending}
      outcome={outcome}
      error={answer.error ?? redraft.error}
      onAnswer={(question, text) => {
        redraft.reset();
        answer.mutate({ draftedAt: plan.proposedAt, question, answer: text });
      }}
      onRedraft={() => {
        answer.reset();
        redraft.mutate();
      }}
    />
  );
}

/**
 * A rejection needs a reason; only before approval starts. The epic breakdown (AI-383) reuses it
 * as "Send back" with its own labels.
 */
export function RejectControls({
  decide,
  pending,
  action = "Reject",
  inputLabel = "Reason to reject",
  placeholder = "Why reject? (required)",
}: {
  decide: (reason: string) => void;
  pending: boolean;
  action?: string;
  inputLabel?: string;
  placeholder?: string;
}) {
  const [reason, setReason] = useState("");
  return (
    <>
      <input
        aria-label={inputLabel}
        className="h-11 min-w-48 flex-1 rounded-md border border-border px-2 py-1 text-base sm:h-auto sm:text-sm"
        placeholder={placeholder}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <Button
        size="sm"
        variant="outline"
        className="h-11 sm:h-8"
        disabled={pending || reason.trim() === ""}
        onClick={() => decide(reason.trim())}
      >
        {action}
      </Button>
    </>
  );
}
