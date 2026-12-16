import { useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  MILESTONE_NAME_MAX,
  MILESTONE_OUTCOME_MAX,
  type Milestone,
  type Ticket,
} from "@andy/contracts";
import { EPIC_TITLE_MAX } from "@andy/domain";
import { EpicBreakdownPanel } from "@/components/EpicBreakdown";
import { MilestoneInterview } from "@/components/MilestoneInterview";
import { saveLastProject, useProjectChoice } from "@/components/NewProjectField";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogFooter } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import {
  EpicAttachError,
  MilestoneApproveError,
  useCreateEpicInMilestone,
  useCreateMilestone,
  useMilestones,
  useProjects,
  useTicketByRef,
} from "@/lib/queries";
import { useRoadmap } from "@/lib/roadmap";
import type { Scope } from "@/lib/scope";

/**
 * The New dialog's milestone and epic (AI-682). Each goes into the planning step it already has,
 * shown in place: a milestone into its interview with Claude (ADR-0181), which proposes its epics
 * and tickets; an epic into its breakdown (ADR-0205). Both stay on their own pages, so closing
 * early loses nothing.
 */

/** `Created milestone M5: …`, with Open (its page). */
export function useToastMilestone() {
  const navigate = useNavigate();
  return (m: Pick<Milestone, "id" | "name" | "projectId">, description?: string) =>
    toast({
      title: `Created milestone ${m.name}`,
      description,
      action: {
        label: "Open",
        run: () =>
          void navigate({
            to: "/p/$projectId/m/$milestoneId",
            params: { projectId: m.projectId, milestoneId: m.id },
          }),
      },
    });
}

/** The next milestone's name prefix: one past the highest `M<n>` (glossary: "M4: Epics + …"). */
export function nextMilestoneName(names: readonly string[]): string {
  const numbers = names.map((n) => /^M(\d+)\b/i.exec(n.trim())?.[1]).filter(Boolean);
  const next = numbers.length > 0 ? Math.max(...numbers.map(Number)) + 1 : names.length + 1;
  return `M${next}: `;
}

/**
 * Milestone step 1: project, name (prefilled with the next M number), outcome, and Approve now.
 * Only an approved milestone is interviewed and built (`milestoneInterviewProblem`), so Approve now
 * is on: it leads straight into the interview. Off, the milestone waits Not reviewed.
 */
export function DescribeMilestone(props: {
  scope: Scope;
  /** The project the description step picked (AI-916). */
  project?: string;
  /** Fields the sort drafted (AI-916): the name after the `M<n>: ` prefix, and the outcome. */
  initial?: { title: string; outcome: string };
  cancel: () => void;
  onCreated: (m: Milestone) => void;
}) {
  const { projectId, field, error } = useProjectChoice(props.scope, props.project);
  const milestones = useMilestones(projectId, projectId !== "");
  const create = useCreateMilestone();
  // null until Andy types: the field shows the next M number for the picked project.
  const [typedName, setName] = useState<string | null>(null);
  const [outcome, setOutcome] = useState(props.initial?.outcome ?? "");
  const [approve, setApprove] = useState(true);
  const name =
    typedName ??
    (
      nextMilestoneName((milestones.data ?? []).map((m) => m.name)) + (props.initial?.title ?? "")
    ).slice(0, MILESTONE_NAME_MAX);
  const canSubmit =
    projectId !== "" && name.trim() !== "" && outcome.trim() !== "" && !create.isPending;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    create.mutate(
      { projectId, name: name.trim(), outcome: outcome.trim(), approve },
      {
        onSuccess: (m) => {
          saveLastProject(projectId);
          props.onCreated(m);
        },
        // It exists, Not reviewed: a retry would create a second one, so the fields clear.
        onError: (err) => {
          if (err instanceof MilestoneApproveError) {
            setName(null);
            setOutcome("");
          }
        },
      },
    );
  }

  return (
    <form aria-label="New milestone" className="grid gap-3" onSubmit={submit}>
      {field}
      <Field label="Name">
        <Input
          required
          autoFocus
          autoComplete="off"
          maxLength={MILESTONE_NAME_MAX}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label="Outcome">
        <Input
          required
          autoComplete="off"
          maxLength={MILESTONE_OUTCOME_MAX}
          placeholder="What is true when it's done, in a sentence"
          value={outcome}
          onChange={(e) => setOutcome(e.target.value)}
        />
      </Field>
      <Checkbox
        label="Approve it now"
        description="Only an approved milestone is interviewed and built. Off: it waits Not reviewed on the roadmap."
        checked={approve}
        onCheckedChange={(v) => setApprove(v === true)}
      />
      <p className="text-xs text-muted-foreground">
        Next, Claude interviews you about it and proposes its epics and tickets.
      </p>
      {error}
      {create.error && <QueryError error={create.error} />}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.cancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {create.isPending ? "Creating…" : approve ? "Next: interview" : "Create"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Epic step 1: project, title (the epic title rule, `EPIC_TITLE_RULE`, as its hint), outcome and
 * milestone, defaulted to the first approved one not done: a breakdown needs an approved milestone.
 */
export function DescribeEpic(props: {
  scope: Scope;
  /** The project the description step picked (AI-916). */
  project?: string;
  /** Fields the sort drafted (AI-916). */
  initial?: { title: string; outcome: string };
  cancel: () => void;
  onCreated: (epic: Ticket) => void;
}) {
  const { projectId, field, error } = useProjectChoice(props.scope, props.project);
  const roadmap = useRoadmap(projectId || undefined);
  const milestones = roadmap.data?.projects[0]?.milestones ?? [];
  const open = milestones.filter((m) => !m.done);
  const create = useCreateEpicInMilestone(projectId);
  const [title, setTitle] = useState(props.initial?.title.slice(0, EPIC_TITLE_MAX) ?? "");
  const [outcome, setOutcome] = useState(props.initial?.outcome ?? "");
  // null until Andy picks: the first approved milestone not done, else none.
  const [picked, setPicked] = useState<string | null>(null);
  const fallback = open.find((m) => m.status === "approved")?.id ?? "";
  // "" is No milestone; a pick from another project falls back.
  const milestoneId =
    picked === "" || (picked !== null && open.some((m) => m.id === picked)) ? picked : fallback;
  const canSubmit = projectId !== "" && title.trim() !== "" && !create.isPending;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    create.mutate(
      {
        title: title.trim(),
        outcome: outcome.trim() || undefined,
        milestoneId: milestoneId || null,
      },
      {
        onSuccess: (epic) => {
          saveLastProject(projectId);
          props.onCreated(epic);
        },
        // The epic exists with no milestone: a retry would create a second one.
        onError: (err) => {
          if (err instanceof EpicAttachError) {
            setTitle("");
            setOutcome("");
          }
        },
      },
    );
  }

  return (
    <form aria-label="New epic" className="grid gap-3" onSubmit={submit}>
      {field}
      <Field label="Title">
        <Input
          required
          autoFocus
          autoComplete="off"
          maxLength={EPIC_TITLE_MAX}
          placeholder="Group the board by epic"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </Field>
      <p className="-mt-2 text-xs text-muted-foreground">
        3 to 7 words, verb first: what someone can do when it ships.
      </p>
      <Field label="Outcome (optional)">
        <Input
          autoComplete="off"
          maxLength={300}
          placeholder="What is true when it's done"
          value={outcome}
          onChange={(e) => setOutcome(e.target.value)}
        />
      </Field>
      <Field label="Milestone">
        <Select value={milestoneId} onChange={(e) => setPicked(e.target.value)}>
          {open.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
              {m.status === "approved"
                ? ""
                : m.status === "parked"
                  ? " (parked)"
                  : " (not reviewed)"}
            </option>
          ))}
          <option value="">No milestone</option>
        </Select>
      </Field>
      <p className="text-xs text-muted-foreground">
        Next, Claude drafts its tickets, once its milestone is approved.
      </p>
      {error}
      {roadmap.error && <QueryError error={roadmap.error} what="the milestones" />}
      {create.error && <QueryError error={create.error} />}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.cancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {create.isPending ? "Creating…" : "Next: breakdown"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Milestone step 2: its interview with Claude, in place (the milestone page's own). */
export function InterviewStep({ milestone, onDone }: { milestone: Milestone; onDone: () => void }) {
  return (
    <div className="grid gap-3">
      <MilestoneInterview projectId={milestone.projectId} milestoneId={milestone.id} />
      <p className="text-xs text-muted-foreground">
        Accept creates its epics and tickets. Close any time: the interview stays on the
        milestone&apos;s page.
      </p>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </div>
  );
}

/** Epic step 2: its breakdown, in place (the epic panel's own). */
export function BreakdownStep({ created, onDone }: { created: Ticket; onDone: () => void }) {
  const read = useTicketByRef(created.projectId, created.key);
  const epic = read.data ?? created;
  const projects = useProjects();
  const autoPlan = projects.data?.find((p) => p.id === epic.projectId)?.autoPlan;
  return (
    <div className="grid gap-3">
      <EpicBreakdownPanel ticket={epic} />
      <p className="text-xs text-muted-foreground">
        Close any time: the breakdown stays on {epic.key}&apos;s page.
        {autoPlan ? " Auto-plan drafts it on its own once its milestone is current." : ""}
      </p>
      {read.error && <QueryError error={read.error} what="the new epic" />}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </div>
  );
}
