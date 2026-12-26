import {
  type Worker,
  type WorkerChoice,
  type Project,
  type Stage,
  type Ticket,
  type TicketType,
} from "@andy/contracts";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { OptionCards, type OptionCard } from "@/components/ui/option-cards";
import { QueryError } from "@/components/Status";
import { workerStatus } from "@/lib/needs-you";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { useSetWorker, useTicketRouting, useWorker } from "@/lib/ticket-queries";
import { layerText } from "@/lib/route-layers";
import { PickerRow } from "@/components/SettingRow";
import { SETTING_LABELS, WORKER_OPTIONS } from "@/lib/settings-labels";

/** Who does the work (ADR-0082): markers, the ticket's one-click switch, the project default. */

/** "Mine" and "Waiting on you", or "Needs a worker". Never an inbox item. */
export function WorkerBadges(props: { worker: Worker; stage: Stage; type: TicketType | null }) {
  const { mine, waiting, needsWorker } = workerStatus(props.worker, props.stage, props.type);
  return (
    <>
      {mine && <Badge>Mine</Badge>}
      {waiting && <Badge variant="attention">Waiting on you</Badge>}
      {needsWorker && <Badge variant="attention">Needs a worker</Badge>}
    </>
  );
}

/** The ticket's own pick, or "default": the worker comes from its epic or the project. */
type TicketWorkerPick = WorkerChoice | "default";

/** What Andy picks here. `session` is set only by a session (MCP `set_worker`, AI-1267). */
const ANDY_PICKS = ["agent", "me"] as const;

/** Every resolved worker in words; `session` isn't a project default, so it isn't in `WORKER_OPTIONS`. */
const WORKER_TEXT: Record<Worker, { label: string; description: string }> = {
  ...WORKER_OPTIONS,
  session: {
    label: "A session",
    description: "A project session builds it by hand. No build starts; nothing waits on you.",
  },
};

/**
 * The ticket's worker (AI-375, handed over from AI-372): every choice as an option card, from
 * the same list as the project default (`WORKER_OPTIONS`), plus "Use project default", which
 * says where the worker then comes from (its epic or the project, AI-282: M9).
 */
export function WorkerControl({ ticket }: { ticket: Ticket }) {
  const path = { projectId: ticket.projectId, ticketId: ticket.id };
  const view = useWorker(path).data;
  const source = useTicketRouting(path).data?.worker;
  const set = useSetWorker(path);
  if (!view) return null;
  const from = source ? layerText(source) : "project default";
  const held = view.override === "session";
  const options: OptionCard<TicketWorkerPick>[] = [
    ...ANDY_PICKS.map((w) => ({ value: w, ...WORKER_OPTIONS[w] })),
    // Read-only: only a session sets it; Andy hands it back with the button below.
    ...(held ? [{ value: "session" as const, ...WORKER_TEXT.session, disabled: true }] : []),
    {
      value: "default",
      label: "Use project default",
      description:
        view.override === null
          ? `Now ${WORKER_TEXT[view.worker].label.toLowerCase()}, from the ${from}.`
          : `Whatever the ${from} says.`,
    },
  ];
  return (
    <div className="space-y-1">
      <p className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">Worker</span>
        <WorkerBadges worker={view.worker} stage={ticket.stage} type={ticket.type} />
      </p>
      <OptionCards
        label="Worker"
        className="sm:grid-cols-1"
        value={view.override ?? "default"}
        disabled={set.isPending}
        onValueChange={(v) => set.mutate({ worker: v === "default" ? null : v })}
        options={options}
      />
      {held && (
        // The card list shows the result and the error line below shows a failure.
        <ActionButton
          type="button"
          variant="outline"
          size="sm"
          mutation={set}
          variables={{ worker: "agent" }}
          pending="Handing back…"
          done={false}
          showError={false}
        >
          Hand back to the agent
        </ActionButton>
      )}
      {set.error && <QueryError error={set.error} />}
      {set.data?.blocked && (
        <p className="text-xs text-muted-foreground">Build still waits: {set.data.blocked}</p>
      )}
    </div>
  );
}

/** Who works a ticket that has no pick of its own; applies to existing tickets too. */
export function DefaultWorkerSelect({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <PickerRow
      label={SETTING_LABELS.defaultWorker}
      description="Who works a ticket that has no pick of its own; applies to existing tickets too."
      value={project.defaultWorker}
      options={WORKER_OPTIONS}
      disabled={update.isPending}
      onValueChange={(defaultWorker) => update.mutate({ defaultWorker })}
      state={update}
    />
  );
}
