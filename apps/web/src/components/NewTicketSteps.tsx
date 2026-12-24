import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import type { Project, Ticket } from "@andy/contracts";
import { workflowSettings } from "@andy/domain";
import { RefineChat, refineChatApplies } from "@/components/RefineChat";
import { Loading, QueryError } from "@/components/Status";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { OptionCards, type OptionCard } from "@/components/ui/option-cards";
import { toast } from "@/components/ui/toast";
import { useProjects, queuedMessage, useStartRun } from "@/lib/queries";
import { useReadiness, useTicketByRef } from "@/lib/ticket-queries";
import { useSetUpNext } from "@/lib/idea-queries";

/** The New ticket wizard's last word (AI-632): `Created KEY: title`, with Open. */
export function useToastCreated() {
  const navigate = useNavigate();
  return (ticket: Pick<Ticket, "key" | "title" | "projectId">, description?: string) =>
    toast({
      title: `Created ${ticket.key}: ${ticket.title}`,
      description,
      action: {
        label: "Open",
        run: () =>
          void navigate({
            to: "/p/$projectId/t/$ticketRef",
            params: { projectId: ticket.projectId, ticketRef: ticket.key },
          }),
      },
    });
}

/** The new ticket as it is now (refine moves it); the created copy until the first read. */
function useLive(created: Ticket) {
  const read = useTicketByRef(created.projectId, created.key);
  return { ticket: read.data ?? created, error: read.error };
}

/**
 * Step 2: the refine chat with Claude (ADR-0187) on the new ticket, still in Ideas, so auto-refine
 * can't start an agent task under it. Apply writes the fields; with nothing left to ask the
 * ticket moves to Ready. Skippable: Start can send it to Up next for auto-refine instead.
 */
export function RefineStep({ created, onNext }: { created: Ticket; onNext: () => void }) {
  const { ticket, error } = useLive(created);
  const refined = ticket.stage !== "backlog";
  return (
    <div className="grid gap-3">
      {refineChatApplies(ticket) && <RefineChat ticket={ticket} />}
      {refined && (
        <p role="status" className="text-sm">
          Applied. {ticket.key} meets its Ready checklist and is{" "}
          {ticket.stage === "ready" ? "Ready" : ticket.stage}.
        </p>
      )}
      {!refined && ticket.needsAttention && (
        <p role="status" className="text-sm text-muted-foreground">
          {ticket.key} needs you: open questions wait in your inbox, or its Ready checklist still
          misses fields (Start lists them).
        </p>
      )}
      {error && <QueryError error={error} what="the new ticket" />}
      <DialogFooter>
        {/* The chat's Send and Apply lead while it is open; Next leads once it is applied. */}
        <Button type="button" variant={refined ? "default" : "outline"} onClick={onNext}>
          {refined ? "Next: start" : "Skip to start"}
        </Button>
      </DialogFooter>
    </div>
  );
}

type Where = "up-next" | "ideas" | "ready" | "build";

/** Where a new ticket can go from Start, worded by the project's automation (pure). */
export function startOptions(
  ticket: Pick<Ticket, "stage">,
  project: Pick<Project, "autoRefine" | "autoBuild" | "buildEnabled" | "mergeMode">,
): { options: OptionCard<Where>[]; initial: Where } {
  const s = workflowSettings(project);
  const merge =
    s.mergeMode === "manual"
      ? "you merge its PR"
      : `its PR merges on its own when clean (${s.mergeMode})`;
  const autoBuilds = s.autoBuild && project.buildEnabled;
  const build = autoBuilds ? "auto-build starts it in order" : "you start its build from its page";
  if (ticket.stage === "ready") {
    const options: OptionCard<Where>[] = [
      { value: "ready", label: "Keep Ready", description: `Then ${build}, and ${merge}.` },
    ];
    // With auto-build on, its dispatcher may already be starting this ticket: a second start
    // would race it, so Keep Ready is the only pick (PR 670 review).
    if (!autoBuilds)
      options.push({
        value: "build",
        label: "Start build now",
        description: project.buildEnabled
          ? `An agent builds it now and opens a PR; ${merge}.`
          : "Builds are off for this project (Project settings, Automation).",
        disabled: !project.buildEnabled,
      });
    return { options, initial: "ready" };
  }
  const options: OptionCard<Where>[] = [
    {
      value: "up-next",
      label: "Up next",
      description: s.autoRefine
        ? `Auto-refine readies it, then ${build}, and ${merge}.`
        : "You refine it on its page to make it Ready (auto-refine is off).",
    },
    {
      value: "ideas",
      label: "Leave in Ideas",
      description: "Parked: nothing runs until you move it.",
    },
  ];
  return { options, initial: "up-next" };
}

/**
 * Step 3: where the ticket goes, each option worded by the project's automation settings, the
 * default picked for it. Finish does that one write (Up next, or start the build) and closes.
 */
export function StartStep({ created, onDone }: { created: Ticket; onDone: () => void }) {
  const { ticket } = useLive(created);
  const projects = useProjects();
  const project = projects.data?.find((p) => p.id === ticket.projectId);
  const readiness = useReadiness({ projectId: ticket.projectId, ticketId: ticket.id });
  const toastCreated = useToastCreated();
  const upNext = useSetUpNext(ticket.projectId);
  const build = useStartRun({ projectId: ticket.projectId, ticketId: ticket.id });
  const [picked, setPicked] = useState<Where | null>(null);
  if (!project) return projects.error ? <QueryError error={projects.error} /> : <Loading />;
  const { options, initial } = startOptions(ticket, project);
  const where = picked && options.some((o) => o.value === picked) ? picked : initial;
  const missing = readiness.data && !readiness.data.met ? readiness.data.missing : [];

  const done = (description: string) => {
    toastCreated(ticket, description);
    onDone();
  };

  return (
    <div className="grid gap-3">
      {missing.length > 0 && (
        <p className="text-sm text-muted-foreground">
          Ready checklist still misses: {missing.join(", ")}.
        </p>
      )}
      <OptionCards
        label="Where it goes"
        value={where}
        onValueChange={setPicked}
        options={options}
      />
      <p className="text-xs text-muted-foreground">
        From {project.key}&apos;s automation settings.{" "}
        <Link
          to="/p/$projectId/settings"
          params={{ projectId: project.id }}
          hash="automation"
          className="underline underline-offset-2"
        >
          Change them
        </Link>
      </p>
      <DialogFooter>
        {where === "up-next" ? (
          <ActionButton
            mutation={upNext}
            variables={{ ticketId: ticket.id, upNext: true }}
            pending="Finishing…"
            done={false}
            onDone={() => done("In Up next.")}
          >
            Finish
          </ActionButton>
        ) : where === "build" ? (
          <ActionButton
            mutation={build}
            variables={{ step: "build" }}
            pending="Finishing…"
            done={false}
            onDone={(data) =>
              done(queuedMessage(data) ? `${queuedMessage(data)}.` : "Build started.")
            }
          >
            Finish
          </ActionButton>
        ) : (
          <Button type="button" onClick={() => done(where === "ready" ? "Ready." : "In Ideas.")}>
            Finish
          </Button>
        )}
      </DialogFooter>
    </div>
  );
}
