import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { Run } from "@andy/contracts";
import { IdeateChat } from "@/components/IdeateChat";
import { STATUS_VARIANT } from "@/components/Runs";
import { Loading, QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";
import { useIdeateChat } from "@/lib/ideate-queries";
import { isActiveRun, useRun, useStartIdeate } from "@/lib/queries";
import { Markdown } from "@/components/Markdown";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";

/** IdeateTaskRequest's cap (IDEATE_LIMITS.idea). */
const IDEA_MAX = 4000;

/**
 * Ideate from the board. With chat on (AI-433, ADR-0180) Andy shapes the idea with Claude in
 * seconds and records the epic himself; the ideate agent task below is the fallback.
 */
export function IdeateForm({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const chat = useIdeateChat(projectId);
  const [agentMode, setAgentMode] = useState(false);
  // Which form shows waits for the chat's state, so it doesn't swap under Andy's typing.
  if (chat.isPending) return <Loading />;
  if (chat.data?.status.on && !agentMode) {
    return (
      <IdeateChat
        projectId={projectId}
        view={chat.data}
        onAgent={() => setAgentMode(true)}
        onClose={onClose}
      />
    );
  }
  return (
    <IdeateAgentForm
      projectId={projectId}
      onClose={onClose}
      chatOff={chat.data && !chat.data.status.on ? chat.data.status.reason : null}
      onChat={chat.data?.status.on ? () => setAgentMode(false) : undefined}
    />
  );
}

/**
 * The ideate agent task (AI-299, parity with MCP `start_ideate`): Andy types an idea and starts an
 * ideate agent task (`POST …/ideate/agent-task`, AI-134). It reads the brief and records its
 * result as MCP `ideate` does: an epic in Ideas with a spec draft PR, or a ticket with one
 * question. The task's own summary or refusal shows here, as untrusted plain text.
 */
function IdeateAgentForm({
  projectId,
  onClose,
  chatOff,
  onChat,
}: {
  projectId: string;
  onClose: () => void;
  /** Why chat with Claude is off, so the form says it; null when it is on or unknown. */
  chatOff: string | null;
  /** Switches back to the chat, when it is on. */
  onChat?: () => void;
}) {
  const [idea, setIdea] = useState("");
  const start = useStartIdeate(projectId);

  if (start.data) return <IdeateProgress run={start.data} onClose={onClose} />;
  return (
    <form
      aria-label="Ideate"
      className="max-w-2xl space-y-2 rounded-lg border border-border bg-raised p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (idea.trim()) start.mutate(idea.trim());
      }}
    >
      <Field label="Idea">
        <MarkdownTextarea
          name="idea"
          autoComplete="off"
          maxLength={IDEA_MAX}
          className="text-base sm:text-sm"
          value={idea}
          onChange={(e) => setIdea(e.target.value)}
        />
      </Field>
      <p className="text-xs text-muted-foreground">
        An agent task reads the brief and turns the idea into an epic in Ideas with a spec draft PR,
        or asks you one question. It uses Claude quota.
      </p>
      {chatOff && (
        <p className="text-xs text-muted-foreground">
          Chat with Claude is off: {chatOff}. Turn the Claude API on in{" "}
          <Link
            to="/p/$projectId/settings"
            params={{ projectId }}
            hash="models"
            className="underline"
          >
            this project&apos;s model settings
          </Link>{" "}
          to shape ideas in seconds.
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          className="h-11 sm:h-8"
          disabled={!idea.trim() || start.isPending}
        >
          Start ideate
        </Button>
        <Button type="button" variant="ghost" size="sm" className="h-11 sm:h-8" onClick={onClose}>
          Cancel
        </Button>
        {onChat && (
          <Button type="button" variant="ghost" size="sm" className="h-11 sm:h-8" onClick={onChat}>
            Chat with Claude instead
          </Button>
        )}
      </div>
      {start.error && <QueryError error={start.error} />}
    </form>
  );
}

/** The started task, polled until it ends; then what it recorded, or why it recorded nothing. */
function IdeateProgress({ run: started, onClose }: { run: Run; onClose: () => void }) {
  const polled = useRun(started.projectId, started.id);
  const run = polled.data ?? started;
  return (
    <section
      aria-label="Ideate agent task"
      className="max-w-2xl space-y-2 rounded-lg border border-border bg-raised p-3 text-sm"
    >
      <p className="flex flex-wrap items-center gap-2">
        <Link
          to="/p/$projectId/runs/$runId"
          params={{ projectId: run.projectId, runId: run.id }}
          className="underline-offset-2 hover:underline"
        >
          Agent task · ideate
        </Link>
        <Badge variant={STATUS_VARIANT[run.status]}>{run.status}</Badge>
      </p>
      {isActiveRun(run) && (
        <p className="text-muted-foreground">The epic lands in Ideas when it finishes.</p>
      )}
      {run.status === "succeeded" && run.summary && <Markdown breaks>{run.summary}</Markdown>}
      {run.status !== "succeeded" && run.error && (
        <p className="break-words text-destructive">{run.error}</p>
      )}
      <Button type="button" variant="outline" size="sm" className="h-11 sm:h-8" onClick={onClose}>
        Close
      </Button>
    </section>
  );
}
