import { useState, type FormEvent } from "react";
import { type Ticket } from "@andy/contracts";
import { EPIC_TITLE_MAX } from "@andy/domain";
import { EpicBreakdownPanel } from "@/components/EpicBreakdown";
import { saveLastProject, useProjectChoice } from "@/components/NewProjectField";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import {
  EpicAttachError,
  useCreateEpicInMilestone,
  useProjects,
  useTicketByRef,
} from "@/lib/queries";
import { useRoadmap } from "@/lib/roadmap";
import type { Scope } from "@/lib/scope";

/**
 * The New dialog's epic (AI-682): it goes into its breakdown (ADR-0205), shown in place. The
 * breakdown stays on the epic's page, so closing early loses nothing. New milestone was removed
 * with the milestone interview (AI-959).
 */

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
