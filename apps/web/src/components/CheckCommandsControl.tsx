import { useId, useState } from "react";
import { DEFAULT_CHECK_COMMANDS, type Project } from "@andy/contracts";
import { SettingRow } from "@/components/SettingRow";
import { ActionButton } from "@/components/ui/action-button";
import { Textarea } from "@/components/ui/input";
import { parseCheckCommands } from "@/lib/check-commands";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { SETTING_LABELS } from "@/lib/settings-labels";

/**
 * The commands a project's agent tasks run as its checks (AI-670, ADR-0240): build, fix and sync
 * tasks are told to run them, and the platform runs them itself before it pushes an update from main or a fix.
 * One per line; empty goes back to the default pnpm checks.
 */
export function CheckCommandsControl({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const id = useId();
  const saved = project.checkCommands.join("\n");
  const [text, setText] = useState(saved);
  const parsed = parseCheckCommands(text);
  const changed = text.trim() !== saved;
  return (
    <SettingRow
      label={SETTING_LABELS.checkCommands}
      htmlFor={id}
      description={
        <>
          What build, fix and update-from-main tasks run to check their change, one command per
          line, in order; the platform runs them itself in the sandbox before it pushes an update
          from main or a fix. Empty: the default pnpm checks (
          {DEFAULT_CHECK_COMMANDS.map((c) => `\`${c}\``).join(", ")}).
        </>
      }
      state={update}
    >
      <div className="w-full space-y-2">
        <Textarea
          id={id}
          rows={4}
          spellCheck={false}
          className="font-mono text-xs max-sm:text-base"
          placeholder={DEFAULT_CHECK_COMMANDS.join("\n")}
          value={text}
          disabled={update.isPending}
          aria-invalid={"error" in parsed}
          aria-describedby={"error" in parsed ? `${id}-error` : undefined}
          onChange={(e) => setText(e.target.value)}
        />
        {"error" in parsed && (
          <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
            {parsed.error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {/* The row's own heading shows "Saved" and its error line shows a failure. */}
          <ActionButton
            mutation={update}
            variables={{ checkCommands: "commands" in parsed ? parsed.commands : [] }}
            pending="Saving…"
            done={false}
            showError={false}
            size="sm"
            disabled={!changed || "error" in parsed}
          >
            Save checks
          </ActionButton>
          {project.checkCommands.length > 0 && (
            <ActionButton
              mutation={update}
              variables={{ checkCommands: [] }}
              pending="Saving…"
              done={false}
              showError={false}
              onDone={() => setText("")}
              size="sm"
              variant="outline"
            >
              Use the default checks
            </ActionButton>
          )}
        </div>
      </div>
    </SettingRow>
  );
}
