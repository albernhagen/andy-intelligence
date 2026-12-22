import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Project } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { QueryError } from "@/components/Status";
import { unwrap, useApi } from "@/lib/api";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { SwitchRow } from "@/components/SettingRow";
import { SETTING_LABELS } from "@/lib/settings-labels";

/** Andy's steps to turn email on: a Resend key, then a Terraform apply (AI-476). */
export const EMAIL_RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/email-notifications.md";

/**
 * Needs-you email for one project (AI-77). Off, whatever the switch says, until email is
 * configured (runbook email-notifications.md); a test send counts toward the daily cap.
 */
export function EmailNotificationsControl({ project }: { project: Project }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["notify-email"],
    queryFn: async () => unwrap(await api.GET("/api/notify/email")),
  });
  const update = useUpdateProject(project.id);
  const test = useMutation({
    mutationFn: async () => unwrap(await api.POST("/api/notify/email/test")),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["notify-email"] }),
  });
  const configured = status.data?.configured ?? false;

  return (
    <>
      <SwitchRow
        label={SETTING_LABELS.emailNotifications}
        description="Email you when a ticket here starts to need you: items within 10 minutes share one email, at most 20 a day."
        note={
          status.data &&
          (configured ? (
            `${status.data.sentToday} of ${status.data.dailyCap} sent today.`
          ) : status.data.keyInvalid ? (
            <KeyInvalidNote />
          ) : (
            <NotConfiguredNote />
          ))
        }
        checked={configured && project.emailNotifications}
        disabled={!configured || update.isPending}
        onCheckedChange={(emailNotifications) => update.mutate({ emailNotifications })}
        state={update}
      />
      {configured && (
        <div className="flex flex-wrap items-center gap-2 py-2.5">
          <Button
            size="sm"
            variant="outline"
            className="max-sm:h-11"
            disabled={test.isPending}
            onClick={() => test.mutate()}
          >
            {test.isSuccess ? "Test sent" : "Send test email"}
          </Button>
          {test.error && <QueryError error={test.error} />}
        </div>
      )}
      {status.error && (
        <QueryError
          error={status.error}
          what="the email status"
          onRetry={() => void status.refetch()}
        />
      )}
    </>
  );
}

/** The key is set but malformed (AI-479): what's wrong and the steps to fix it. */
function KeyInvalidNote() {
  return (
    <>
      Off: the Resend API key is invalid (it must start with re_ and hold no spaces or line breaks).
      To fix: copy the key from Resend, replace the resend-api-key secret with only the key, then
      redeploy control-plane:{" "}
      <a
        href={EMAIL_RUNBOOK}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2"
      >
        email setup steps
      </a>
      .
    </>
  );
}

/** Why the switch is off and how Andy turns it on, so the row is never a dead end (AI-473). */
function NotConfiguredNote() {
  return (
    <>
      Off: email is not configured. Andy turns it on with a Resend API key and a Terraform apply:{" "}
      <a
        href={EMAIL_RUNBOOK}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2"
      >
        email setup steps
      </a>
      .
    </>
  );
}
