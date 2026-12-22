import { useId, useState } from "react";
import { E2eCommand, e2eCommandWarning, type Project } from "@andy/contracts";
import { SettingRow } from "@/components/SettingRow";
import { ActionButton } from "@/components/ui/action-button";
import { Input } from "@/components/ui/input";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { SETTING_LABELS } from "@/lib/settings-labels";

/**
 * The end-to-end test command the integrator runs (AI-856). Empty shows the warning
 * "e2e command missing" until one is set.
 */
export function E2eCommandControl({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const id = useId();
  const [text, setText] = useState(project.e2eCommand);
  const parsed = E2eCommand.safeParse(text);
  const warning = e2eCommandWarning(project);
  return (
    <SettingRow
      label={SETTING_LABELS.e2eCommand}
      htmlFor={id}
      description="The one command the integrator runs for end-to-end tests, e.g. pnpm run test:e2e."
      state={update}
    >
      <div className="w-full space-y-2">
        <Input
          id={id}
          spellCheck={false}
          className="font-mono text-xs max-sm:text-base"
          value={text}
          disabled={update.isPending}
          aria-invalid={!parsed.success}
          onChange={(e) => setText(e.target.value)}
        />
        {warning && (
          <p role="status" className="text-xs font-medium text-muted-foreground">
            {warning}
          </p>
        )}
        {!parsed.success && (
          <p role="alert" className="text-xs text-destructive">
            {parsed.error.issues[0]?.message}
          </p>
        )}
        {/* The row's own heading shows "Saved" and its error line shows a failure. */}
        <ActionButton
          mutation={update}
          variables={{ e2eCommand: parsed.success ? parsed.data : text }}
          pending="Saving…"
          done={false}
          showError={false}
          size="sm"
          disabled={!parsed.success || parsed.data === project.e2eCommand}
        >
          Save e2e command
        </ActionButton>
      </div>
    </SettingRow>
  );
}
