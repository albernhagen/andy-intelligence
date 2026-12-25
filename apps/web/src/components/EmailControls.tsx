import type { Project } from "@andy/contracts";
import { Loading, QueryError } from "@/components/Status";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { useProjects } from "@/lib/queries";
import { SwitchRow } from "@/components/SettingRow";

/** Andy's steps to turn email on: a Resend key, then a Terraform apply (AI-476). */
export const EMAIL_RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/email-notifications.md";

/**
 * Needs-you email, one switch per project (AI-77; on Settings → Notifications since AI-1238, so
 * every notification has one home). Off, whatever a switch says, until email is configured
 * (runbook email-notifications.md); the page's banner says why. MCP twin: `set_setting`
 * `emailNotifications`.
 */
export function ProjectEmailSwitches({ configured }: { configured: boolean }) {
  const projects = useProjects();
  if (projects.isPending) return <Loading />;
  if (projects.error)
    return (
      <QueryError
        error={projects.error}
        what="the projects"
        onRetry={() => void projects.refetch()}
      />
    );
  return (
    <>
      {projects.data.map((p) => (
        <ProjectEmailSwitch key={p.id} project={p} configured={configured} />
      ))}
    </>
  );
}

function ProjectEmailSwitch({ project, configured }: { project: Project; configured: boolean }) {
  const update = useUpdateProject(project.id);
  return (
    <SwitchRow
      label={project.name}
      description="Email you when a ticket here starts to need you."
      checked={configured && project.emailNotifications}
      disabled={!configured || update.isPending}
      onCheckedChange={(emailNotifications) => update.mutate({ emailNotifications })}
      state={update}
    />
  );
}
