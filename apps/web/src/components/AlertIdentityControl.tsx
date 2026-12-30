import { useId, useState } from "react";
import { AlertIdentity, type Project } from "@andy/contracts";
import { alertIdentityInUse, defaultAlertIdentity } from "@andy/domain";
import { SettingRow } from "@/components/SettingRow";
import { ActionButton } from "@/components/ui/action-button";
import { Input } from "@/components/ui/input";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { SETTING_LABELS } from "@/lib/settings-labels";

/** One line on which alert identity the alert route checks now, and where it comes from. */
export function alertIdentityStatus(
  project: Pick<Project, "alertIdentity" | "gcpProdProjectId">,
): string {
  if (project.alertIdentity === "off") return "Off: alert pushes are refused, and it stays off.";
  const inUse = alertIdentityInUse(project);
  if (project.alertIdentity !== null) return `In use: ${inUse} (your own).`;
  if (inUse) return `In use: ${inUse} (the default for the prod GCP project).`;
  return "None: this project has no prod GCP project ID, so alert pushes are refused until you save one.";
}

/**
 * The project's alert identity (AI-1347, AI-1375): the service account whose production alert
 * pushes open bug tickets. Never set, it uses the default for the prod GCP project; the owner can
 * save their own, turn it off (kept off), or go back to the default: the same values as MCP
 * `set_setting` `alertIdentity`.
 */
export function AlertIdentityControl({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  const id = useId();
  const own = project.alertIdentity === "off" ? "" : (project.alertIdentity ?? "");
  const [text, setText] = useState(own);
  const parsed = AlertIdentity.safeParse(text.trim().toLowerCase());
  const fallback = defaultAlertIdentity(project);
  return (
    <SettingRow
      label={SETTING_LABELS.alertIdentity}
      htmlFor={id}
      description="The service account whose production alerts open bug tickets in Up next."
      state={update}
    >
      <div className="w-full space-y-2">
        <p role="status" className="text-xs font-medium text-muted-foreground">
          {alertIdentityStatus(project)}
        </p>
        <Input
          id={id}
          spellCheck={false}
          className="font-mono text-xs max-sm:text-base"
          placeholder={fallback ?? "name@project.iam.gserviceaccount.com"}
          value={text}
          disabled={update.isPending}
          aria-invalid={text !== "" && !parsed.success}
          onChange={(e) => setText(e.target.value)}
        />
        {text !== "" && !parsed.success && (
          <p role="alert" className="text-xs text-destructive">
            {parsed.error.issues[0]?.message}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {/* The row's own heading shows "Saved" and its error line shows a failure. */}
          <ActionButton
            mutation={update}
            variables={{ alertIdentity: parsed.success ? parsed.data : text }}
            pending="Saving…"
            done={false}
            showError={false}
            size="sm"
            disabled={!parsed.success || parsed.data === project.alertIdentity}
          >
            Save alert identity
          </ActionButton>
          <ActionButton
            mutation={update}
            variables={{ alertIdentity: "off" }}
            pending="Saving…"
            done={false}
            showError={false}
            size="sm"
            variant="outline"
            disabled={project.alertIdentity === "off"}
          >
            Turn off
          </ActionButton>
          {project.alertIdentity !== null && (
            <ActionButton
              mutation={update}
              variables={{ alertIdentity: null }}
              pending="Saving…"
              done={false}
              showError={false}
              size="sm"
              variant="outline"
            >
              Use the default
            </ActionButton>
          )}
        </div>
      </div>
    </SettingRow>
  );
}
