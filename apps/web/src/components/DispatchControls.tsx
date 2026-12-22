import { useId, type ReactNode } from "react";
import {
  RUNS_AT_ONCE_MAX,
  RUNS_AT_ONCE_UNKNOWN_QUOTA_MAX,
  type DispatchDecision,
  type Project,
} from "@andy/contracts";
import { Input } from "@/components/ui/input";
import { SettingRow, SwitchRow } from "@/components/SettingRow";
import { useProjects } from "@/lib/queries";
import { useUpdateProject } from "@/lib/project-settings-queries";
import type { Scope } from "@/lib/scope";
import { cn } from "@/lib/utils";
import { dateTime } from "@/lib/format";
import { ActionButton } from "@/components/ui/action-button";

const DECISION_TEXT: Record<DispatchDecision, string> = {
  paused: "Nothing starts: you paused this project.",
  project_cap: "Nothing new starts: this project is at its agent-tasks-at-once dial.",
  global_cap: "Nothing new starts: agent tasks across all projects are at their cap.",
  prs_waiting_cap: "Nothing new starts: open agent PRs and tasks fill the cap.",
  quota_reserve: "Nothing new starts: subscription quota is at its reserve.",
  quota_warn: "Subscription quota is at warn: one agent task at a time across all projects.",
  spend_cap:
    "Nothing new starts: a paid agent task would pass a spend cap, or its cost is unknown.",
  started: "Last check started an agent task.",
  nothing_ready: "Nothing starts: no Ready ticket can start.",
  touches_overlap:
    "Nothing new starts: Ready tickets touch the same files as agent tasks in flight.",
  milestone_held: "Nothing starts: Ready tickets wait for their milestone's approval.",
  size_held: "Nothing starts: Ready tickets are larger than the Tolerance allows, or have no size.",
  epic_cap: "Nothing new starts: Ready tickets wait for their epic's runs at once.",
};

/** Why nothing is starting, or that a task started, in plain words (ADR-0079); nothing while auto-build is off. */
export function DispatchStatus({ project }: { project: Project }) {
  // A paused project says so whatever auto-build is, so a pause can't go unnoticed (AI-912).
  if (project.paused) {
    return <span className="ml-3 text-sm font-medium text-attention">{DECISION_TEXT.paused}</span>;
  }
  if (!project.autoBuild || !project.lastDispatch) return null;
  const { decision, at } = project.lastDispatch;
  return (
    <span className="ml-3 text-sm text-muted-foreground" title={dateTime(at)}>
      {DECISION_TEXT[decision]}
    </span>
  );
}

/**
 * The status line on a project's board, or null when there is none, so the board can tell whether
 * it takes room (on a phone it gets a row of its own, AI-975).
 */
export function useBoardDispatchStatus(projectId: string): ReactNode {
  const project = useProjects().data?.find((p) => p.id === projectId);
  if (!project) return null;
  if (!project.paused && (!project.autoBuild || !project.lastDispatch)) return null;
  return <DispatchStatus project={project} />;
}

/**
 * Andy's dial and pause switch, and the last dispatch decision (ADR-0079). Each saves on its own
 * and confirms at its own control (AI-372); `children` sits beside the dial (Clear quota idle).
 */
export function DispatchControls({
  project,
  children,
}: {
  project: Project;
  children?: ReactNode;
}) {
  const dial = useUpdateProject(project.id);
  const pause = useUpdateProject(project.id);
  const id = useId();
  return (
    <>
      <SettingRow
        label="Agent tasks at once"
        htmlFor={id}
        description={`Agent tasks this project may have in flight (1 to ${RUNS_AT_ONCE_MAX}). All projects together run at most ${RUNS_AT_ONCE_MAX} at once, ${RUNS_AT_ONCE_UNKNOWN_QUOTA_MAX} until a run reports how much subscription quota is left, and 1 once quota passes the warn level, so a high dial can't use up the subscription.`}
        state={dial}
      >
        <Input
          id={id}
          // Remount after a save or a refetch, so a refused value doesn't stay in the box.
          key={project.runsAtOnce}
          type="number"
          min={1}
          max={RUNS_AT_ONCE_MAX}
          className="w-16 tabular-nums max-sm:h-11 max-sm:text-base"
          defaultValue={project.runsAtOnce}
          disabled={dial.isPending}
          onBlur={(e) => {
            const value = Number(e.target.value);
            if (Number.isInteger(value) && value !== project.runsAtOnce) {
              dial.mutate({ runsAtOnce: value });
            }
          }}
        />
        <DispatchStatus project={project} />
        {children}
      </SettingRow>
      <SwitchRow
        label="Paused"
        description="Auto-build starts nothing here; agent tasks in flight finish."
        checked={project.paused}
        disabled={pause.isPending}
        onCheckedChange={(paused) => pause.mutate({ paused })}
        // A click on the text must not pause: it is often the click that blurs the dial (AI-912).
        textToggles={false}
        state={pause}
      />
    </>
  );
}

/**
 * The project the header's pause button acts on: the one in scope, or the only project when the
 * scope is all projects. None when there are several and no project is picked.
 */
function scopedProject(projects: Project[] | undefined, scope: Scope): Project | undefined {
  if (!projects) return undefined;
  if (scope.kind === "project") return projects.find((p) => p.id === scope.projectId);
  return projects.length === 1 ? projects[0] : undefined;
}

/**
 * Pause and resume on a phone (AI-176): one tap in the header, from the inbox or any page. Same
 * `paused` setting as the settings page's switch (ADR-0079); hidden from `md` up, where that
 * page is a tap away.
 */
export function PhonePauseButton({ scope }: { scope: Scope }) {
  const project = scopedProject(useProjects().data, scope);
  return project ? <PauseButton key={project.id} project={project} /> : null;
}

function PauseButton({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const failed = !!update.error;
  return (
    // A failure shows on the button itself (red edge, label and title): the header has no room
    // for an error line.
    <ActionButton
      mutation={update}
      variables={{ paused: !project.paused }}
      pending={project.paused ? "Resuming…" : "Pausing…"}
      done={false}
      showError={false}
      variant="outline"
      aria-pressed={project.paused}
      aria-label={`${project.paused ? "Resume" : "Pause"} auto-build for ${project.name}${failed ? " (last change failed)" : ""}`}
      title={failed ? "The last change failed; tap to try again." : undefined}
      className={cn(
        "h-auto min-h-11 min-w-11 rounded-md border border-border px-2 text-xs font-medium disabled:opacity-50 md:hidden",
        project.paused ? "bg-attention/20 text-attention" : "bg-background text-foreground",
        failed && "border-destructive text-destructive",
      )}
    >
      {project.paused ? "Resume" : "Pause"}
    </ActionButton>
  );
}
