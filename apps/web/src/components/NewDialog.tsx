import { useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import type { NewWorkSort, Ticket } from "@andy/contracts";
import { fallbackSort } from "@andy/domain";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";
import { saveLastProject, useProjectChoice } from "@/components/NewProjectField";
import { RefineStep, StartStep, useToastCreated } from "@/components/NewTicketSteps";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Switch } from "@/components/ui/switch";
import { ApiError } from "@/lib/api";
import { useCreateTicket, useSortNewWork, useTickets } from "@/lib/queries";
import type { Scope } from "@/lib/scope";
import { cn } from "@/lib/utils";

/**
 * The desktop sidebar's New button (AI-632, AI-682, AI-916), on every screen, with its `c` hint
 * (a phone has the + in its header). Outline, not filled: the screen's own next step keeps the
 * one primary (design.md); the indigo `+` and its place at the top make it easy to find. It opens
 * on one description box; Claude decides the kind.
 */
export function NewButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-keyshortcuts="c"
      className={cn("justify-between", className)}
      onClick={onClick}
    >
      <span className="flex items-center gap-2">
        <Plus aria-hidden className="size-4 text-primary" />
        New
      </span>
      <Kbd>c</Kbd>
    </Button>
  );
}

/** Epics a new ticket can go under: open, not archived, in key order. */
export function openEpics(tickets: readonly Ticket[]): Ticket[] {
  return tickets
    .filter(
      (t) => t.type === "epic" && !t.archived && t.stage !== "done" && t.stage !== "cancelled",
    )
    .sort((a, b) => keyNumber(a.key) - keyNumber(b.key));
}

const keyNumber = (key: string) => Number(key.split("-").pop());

type Step = "describe" | "confirm" | "refine" | "start";
const STEPS: readonly { id: Step; label: string }[] = [
  { id: "describe", label: "Describe" },
  { id: "confirm", label: "Confirm" },
  { id: "refine", label: "Refine" },
  { id: "start", label: "Start" },
];

/** The description, sorted (AI-916): its project and Claude's draft, or the fallback. */
interface Sorted {
  projectId: string;
  draft: NewWorkSort;
}

/**
 * New ticket (AI-632, AI-916; tickets only since AI-1005), from any screen. Andy describes the
 * work once; one chat turn drafts the ticket's title and description (`sort_new_work`). Then:
 * confirm (a title is enough, ADR-0058; **Save to Ideas** ends there), the refine chat on the new
 * ticket, still in Ideas so auto-refine can't race it (ADR-0233), then where it goes next,
 * defaulted from the project's automation settings (`create_ticket`, `refine_chat`,
 * `refine_chat_apply`, `promote`, `build`). Every write is a call MCP also makes. Epics and
 * milestones come from Plan this change on the Product page (AI-959, AI-1005).
 */
export function NewDialog({
  open,
  onOpenChange,
  scope,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: Scope;
}) {
  const [step, setStep] = useState<Step>("describe");
  const [sorted, setSorted] = useState<Sorted | null>(null);
  const [created, setCreated] = useState<Ticket | null>(null);
  const toastCreated = useToastCreated();
  // Each open starts fresh, on the description.
  useEffect(() => {
    if (open) {
      setStep("describe");
      setSorted(null);
      setCreated(null);
    }
  }, [open]);

  const finish = () => onOpenChange(false);
  // Closed after the ticket exists: say where it is.
  const changeOpen = (next: boolean) => {
    if (!next && created) toastCreated(created);
    onOpenChange(next);
  };
  const heading =
    step === "describe" ? "New" : created ? `New ticket · ${created.key}` : "New ticket";
  const draft = sorted?.draft;
  const project = sorted?.projectId;

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          <DialogDescription asChild>
            <ol aria-label="Steps" className="flex gap-3 text-xs">
              {(step === "describe" ? STEPS.slice(0, 1) : STEPS).map((s, i) => (
                <li
                  key={s.id}
                  aria-current={s.id === step ? "step" : undefined}
                  className={s.id === step ? "font-medium text-foreground" : undefined}
                >
                  {i + 1} {s.label}
                </li>
              ))}
            </ol>
          </DialogDescription>
        </DialogHeader>
        {open && step === "describe" && (
          <DescribeWork
            scope={scope}
            cancel={finish}
            onSorted={(next) => {
              setSorted(next);
              setStep("confirm");
            }}
          />
        )}
        {open && step === "confirm" && draft && <DraftNote draft={draft} />}
        {open && step === "confirm" && (
          <DescribeStep
            scope={scope}
            project={project}
            initial={draft && { title: draft.title, body: draft.body }}
            cancel={finish}
            onSaved={(ticket) => {
              toastCreated(ticket, "In Ideas.");
              finish();
            }}
            onNext={(ticket) => {
              setCreated(ticket);
              setStep("refine");
            }}
          />
        )}
        {open && step === "refine" && created && (
          <RefineStep created={created} onNext={() => setStep("start")} />
        )}
        {open && step === "start" && created && <StartStep created={created} onDone={finish} />}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Step 1 (AI-916): the project and one box. Continue drafts the ticket with one chat turn; if the
 * call itself fails, it goes on with Andy's own text and says why, so New never blocks on Claude.
 */
function DescribeWork(props: {
  scope: Scope;
  cancel: () => void;
  onSorted: (sorted: Sorted) => void;
}) {
  const { projectId, field, error } = useProjectChoice(props.scope);
  const sort = useSortNewWork();
  const [text, setText] = useState("");
  const canSubmit = projectId !== "" && text.trim() !== "" && !sort.isPending;

  return (
    <form
      aria-label="Describe the work"
      className="grid gap-3"
      // ActionButton starts the write; Enter in a field clicks it (AI-1128).
      onSubmit={(e) => e.preventDefault()}
    >
      {field}
      <Field label="What do you want done?">
        <MarkdownTextarea
          required
          autoFocus
          rows={5}
          placeholder="A bug, a fix or a small feature, in your own words"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      <p className="text-xs text-muted-foreground">
        Claude drafts the ticket for you to check. Bigger goals go on the Product page: Plan this
        change turns them into milestones and epics.
      </p>
      {error}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.cancel}>
          Cancel
        </Button>
        <ActionButton
          type="submit"
          mutation={sort}
          variables={{ projectId, text: text.trim() }}
          pending="Drafting…"
          done={false}
          disabled={!canSubmit}
          onDone={(draft) => props.onSorted({ projectId, draft })}
          // A refusal (no access, no project, bad text) stays here with its error; a network
          // or server failure goes on with Andy's text, so New never blocks on Claude.
          onFailed={(err) => {
            if (err instanceof ApiError && err.status < 500) return;
            props.onSorted({
              projectId,
              draft: fallbackSort(text.trim(), `couldn't draft it (${errorText(err)}).`),
            });
          }}
        >
          Continue
        </ActionButton>
      </DialogFooter>
    </form>
  );
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : "request failed");

/** Step 2's head: who drafted the ticket, or why it is Andy's own text (AI-916). */
function DraftNote({ draft }: { draft: NewWorkSort }) {
  return (
    <p aria-label="About this draft" className="text-sm text-muted-foreground">
      {draft.by === "claude" ? "Claude drafted this ticket from your description." : draft.reason}
    </p>
  );
}

/** Ticket step 2: project (unless step 1 picked it), title, description, epic; creates it in Ideas. */
function DescribeStep(props: {
  scope: Scope;
  project?: string | undefined;
  initial?: { title: string; body: string } | undefined;
  cancel: () => void;
  onSaved: (ticket: Ticket) => void;
  onNext: (ticket: Ticket) => void;
}) {
  const { projectId, field, error } = useProjectChoice(props.scope, props.project);
  const create = useCreateTicket();
  const [title, setTitle] = useState(props.initial?.title ?? "");
  const [body, setBody] = useState(props.initial?.body ?? "");
  const [epicId, setEpicId] = useState("");
  // AI-1150: marked Urgent as it is made; the history records it like an edit.
  const [urgent, setUrgent] = useState(false);

  // An epic from another project never goes with the ticket.
  useEffect(() => setEpicId(""), [projectId]);

  const canSubmit = projectId !== "" && title.trim() !== "" && !create.isPending;
  const fields = {
    projectId,
    title: title.trim(),
    body,
    parentId: epicId || null,
    upNext: false,
    urgent,
  };

  return (
    <form
      aria-label="New ticket"
      className="grid gap-3"
      // The two ActionButtons start the write; Enter in a field clicks the first (AI-1128).
      onSubmit={(e) => e.preventDefault()}
    >
      {field}
      <Field label="Title">
        <Input
          required
          autoFocus
          autoComplete="off"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </Field>
      <Field label="Description (optional)">
        <MarkdownTextarea value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
      {projectId && <EpicField projectId={projectId} value={epicId} onChange={setEpicId} />}
      <Switch
        label="Urgent"
        description="Its refine, build or fix takes the next free agent task slot first"
        checked={urgent}
        onCheckedChange={setUrgent}
      />
      <p className="text-xs text-muted-foreground">
        Next, Claude refines it with you in seconds; or save it to Ideas now.
      </p>
      {error}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.cancel}>
          Cancel
        </Button>
        <ActionButton
          type="submit"
          variant="outline"
          mutation={create}
          variables={fields}
          pending="Saving…"
          done={false}
          disabled={!canSubmit}
          onDone={(ticket) => {
            saveLastProject(projectId);
            props.onSaved(ticket);
          }}
        >
          Save to Ideas
        </ActionButton>
        <ActionButton
          type="submit"
          mutation={create}
          variables={fields}
          pending="Creating…"
          done={false}
          disabled={!canSubmit}
          onDone={(ticket) => {
            saveLastProject(projectId);
            props.onNext(ticket);
          }}
        >
          Next: refine
        </ActionButton>
      </DialogFooter>
    </form>
  );
}

/** The project's open epics; hidden while it has none. */
function EpicField(props: { projectId: string; value: string; onChange: (id: string) => void }) {
  const tickets = useTickets(props.projectId);
  const epics = useMemo(() => openEpics(tickets.data ?? []), [tickets.data]);
  if (epics.length === 0) return null;
  return (
    <Field label="Epic (optional)">
      <Select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        <option value="">No epic</option>
        {epics.map((e) => (
          <option key={e.id} value={e.id}>
            {e.key}: {e.title}
          </option>
        ))}
      </Select>
    </Field>
  );
}
