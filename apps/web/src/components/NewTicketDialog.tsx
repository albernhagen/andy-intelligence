import { useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import type { Ticket } from "@andy/contracts";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";
import { RefineStep, StartStep, useToastCreated } from "@/components/NewTicketSteps";
import { QueryError } from "@/components/Status";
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
import { useCreateTicket, useProjects, useTickets } from "@/lib/queries";
import type { Scope } from "@/lib/scope";
import { cn } from "@/lib/utils";

/**
 * The shell's New ticket button (AI-632), on every screen: the desktop sidebar's top (with its
 * `c` hint) or a phone header's `+`. Outline, not filled: the screen's own next step keeps the one
 * primary (design.md); the indigo `+` and its place at the top make it easy to find.
 */
export function NewTicketButton({
  onClick,
  compact,
  className,
}: {
  onClick: () => void;
  compact?: boolean;
  className?: string;
}) {
  if (compact)
    return (
      <Button
        type="button"
        variant="outline"
        aria-label="New ticket"
        className={cn("size-11 px-0", className)}
        onClick={onClick}
      >
        <Plus aria-hidden className="size-5 text-primary" />
      </Button>
    );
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
        New ticket
      </span>
      <Kbd>c</Kbd>
    </Button>
  );
}

/** The project the dialog last created in, for when it opens outside a project (All projects). */
const LAST_PROJECT_KEY = "andy.newTicket.project";

function lastProject(): string | null {
  try {
    return localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

function saveLastProject(projectId: string) {
  try {
    localStorage.setItem(LAST_PROJECT_KEY, projectId);
  } catch {
    // Private mode: the next open starts from the first project instead.
  }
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

type Step = "describe" | "refine" | "start";
const STEPS: readonly { id: Step; label: string }[] = [
  { id: "describe", label: "Describe" },
  { id: "refine", label: "Refine" },
  { id: "start", label: "Start" },
];

/**
 * New ticket (AI-632): a three-step wizard for work below milestone and epic level, from any
 * screen. 1 Describe: a title is enough (ADR-0058); **Save to Ideas** ends there. 2 Refine: the
 * refine chat with Claude on the new ticket, still in Ideas so auto-refine can't race it (ADR-0187
 * amended). 3 Start: where it goes next, defaulted from the project's automation settings. Every
 * write is a call MCP also makes (`create_ticket`, `refine_chat`, `refine_chat_apply`, `promote`,
 * `build`).
 */
export function NewTicketDialog({
  open,
  onOpenChange,
  scope,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: Scope;
}) {
  const [step, setStep] = useState<Step>("describe");
  const [created, setCreated] = useState<Ticket | null>(null);
  const toastCreated = useToastCreated();
  // Each open starts a fresh wizard.
  useEffect(() => {
    if (open) {
      setStep("describe");
      setCreated(null);
    }
  }, [open]);

  const finish = () => onOpenChange(false);
  // Closed after the ticket exists but before Start finishes: say where it is.
  const changeOpen = (next: boolean) => {
    if (!next && created) toastCreated(created);
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{created ? `New ticket · ${created.key}` : "New ticket"}</DialogTitle>
          <DialogDescription asChild>
            <ol aria-label="Steps" className="flex gap-3 text-xs">
              {STEPS.map((s, i) => (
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
          <DescribeStep
            scope={scope}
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

/** Step 1: project, title, description, epic. Either button creates the ticket in Ideas. */
function DescribeStep(props: {
  scope: Scope;
  cancel: () => void;
  onSaved: (ticket: Ticket) => void;
  onNext: (ticket: Ticket) => void;
}) {
  const { scope } = props;
  const projects = useProjects();
  const create = useCreateTicket();
  const ids = useMemo(() => (projects.data ?? []).map((p) => p.id), [projects.data]);
  const preferred = scope.kind === "project" ? scope.projectId : lastProject();
  const [chosen, setChosen] = useState<string | null>(null);
  // The scope's project, else the last one used, else the first listed.
  const projectId = chosen ?? (preferred && ids.includes(preferred) ? preferred : (ids[0] ?? ""));
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [epicId, setEpicId] = useState("");
  // Which button submitted: Save to Ideas ends here, Next goes on to Refine.
  const [then, setThen] = useState<"save" | "next">("next");

  // An epic from another project never goes with the ticket.
  useEffect(() => setEpicId(""), [projectId]);

  const canSubmit = projectId !== "" && title.trim() !== "" && !create.isPending;

  return (
    <form
      aria-label="New ticket"
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        const by = e.nativeEvent.submitter?.getAttribute("value");
        const next = by === "save" ? "save" : "next";
        setThen(next);
        create.mutate(
          { projectId, title: title.trim(), body, parentId: epicId || null, upNext: false },
          {
            onSuccess: (ticket) => {
              saveLastProject(projectId);
              if (next === "save") props.onSaved(ticket);
              else props.onNext(ticket);
            },
          },
        );
      }}
    >
      {ids.length > 1 && (
        <Field label="Project">
          <Select value={projectId} onChange={(e) => setChosen(e.target.value)}>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.key}: {p.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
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
      <p className="text-xs text-muted-foreground">
        A title is enough. Next, Claude refines it with you in seconds; or save it to Ideas now.
      </p>
      {projects.error && <QueryError error={projects.error} what="your projects" />}
      {create.error && <QueryError error={create.error} />}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={props.cancel}>
          Cancel
        </Button>
        <Button type="submit" variant="outline" value="save" disabled={!canSubmit}>
          Save to Ideas
        </Button>
        <Button type="submit" value="next" disabled={!canSubmit}>
          {create.isPending && then === "next" ? "Creating…" : "Next: refine"}
        </Button>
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
