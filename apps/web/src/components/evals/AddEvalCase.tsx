import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Run } from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { ActionButton } from "@/components/ui/action-button";

/**
 * AI-1195 (ADR-0530): "Add as eval case" on an ended build, refine or fix task of a ticket: the
 * task becomes an active eval case pinned to the commit it started from. The API refuses, with
 * the reason shown beside the button, a task with no recorded starting commit or one already a
 * case; over the project's 20 active cases, the line after says which case it replaced. Owner
 * only, as every signed-in user is today; the API checks it. MCP: `add_task_eval_case`.
 */

const CASE_STEPS: ReadonlySet<Run["step"]> = new Set(["build", "refine", "fix"]);

/** Whether the page offers the action: an ended ticket task of a step a case can replay. */
export function offersEvalCase(
  run: Pick<Run, "step" | "status" | "ticketId" | "evalCase">,
): boolean {
  const ended = run.status !== "queued" && run.status !== "running";
  return ended && run.ticketId !== null && run.evalCase === null && CASE_STEPS.has(run.step);
}

export function AddEvalCase({ run }: { run: Pick<Run, "id" | "projectId"> }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/runs/{runId}/eval-case", {
          params: { path: { projectId: run.projectId, runId: run.id } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["task-evals"] }),
  });
  return (
    <ActionButton
      mutation={add}
      pending="Adding…"
      done={(data) => data.message}
      size="sm"
      variant="outline"
      className="h-11 sm:h-8"
    >
      Add as eval case
    </ActionButton>
  );
}
