import { useId } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { EMAIL_RUNBOOK } from "@/components/EmailControls";
import { PageHeader } from "@/components/PageHeader";
import { SettingRow, SwitchRow } from "@/components/SettingRow";
import { SettingsTabs } from "@/components/SettingsTabs";
import { Loading, QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { unwrap, useApi } from "@/lib/api";
import { dateTime } from "@/lib/format";

const HOURS = Array.from({ length: 24 }, (_, h) => h);

/** 0–23 as "7 AM", "12 PM": the digest's hour in its time zone. */
export function hourLabel(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h} ${hour < 12 ? "AM" : "PM"}`;
}

/** The zone's short name for people: "America/Denver" → "Mountain time". */
const zoneLabel = (zone: string) => (zone === "America/Denver" ? "Mountain time" : zone);

const LAST_OUTCOME = {
  sent: "sent",
  nothing: "nothing was waiting, so none was sent",
  failed: "the send failed; it is retried every 15 minutes, up to 4 times today",
} as const;

/**
 * Settings → Email (AI-558): the daily Needs-you digest for every project (on by default, the
 * hour in Mountain time, Send digest now), with email's status and test send. Each project's own
 * per-item email switch stays on its settings page. MCP twins: `set_setting` `dailyDigest`,
 * `send_digest_now`, `test_email`.
 */
export function EmailSettingsPage() {
  const api = useApi();
  const queryClient = useQueryClient();
  const hourId = useId();
  const status = useQuery({
    queryKey: ["notify-email"],
    queryFn: async () => unwrap(await api.GET("/api/notify/email")),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["notify-email"] });
  const update = useMutation({
    mutationFn: async (body: { enabled?: boolean; hour?: number }) =>
      unwrap(await api.PATCH("/api/notify/email/digest", { body })),
    onSuccess: refresh,
  });
  const sendNow = useMutation({
    mutationFn: async () => unwrap(await api.POST("/api/notify/email/digest/send")),
  });
  const test = useMutation({
    mutationFn: async () => unwrap(await api.POST("/api/notify/email/test")),
    onSuccess: refresh,
  });

  const data = status.data;
  const digest = data?.digest ?? null;
  return (
    <section>
      <PageHeader title="Email">
        <SettingsTabs />
      </PageHeader>
      <div className="max-w-3xl space-y-4">
        {status.isPending && <Loading />}
        {status.error && (
          <QueryError
            error={status.error}
            what="the email settings"
            onRetry={() => void status.refetch()}
          />
        )}
        {data && !data.configured && (
          <p role="note" className="rounded-lg border border-border bg-raised p-4">
            {data.keyInvalid
              ? "Email is off: the Resend API key is invalid (it must start with re_ and hold no spaces or line breaks). Replace the resend-api-key secret with only the key, then redeploy control-plane: "
              : "Email is not configured, so no digest or Needs-you email goes out. Andy turns it on with a Resend API key and a Terraform apply: "}
            <a
              href={EMAIL_RUNBOOK}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              email setup steps
            </a>
            .
          </p>
        )}
        {data && (
          <section
            aria-label="Daily digest"
            className="rounded-lg border border-border bg-raised px-4 py-2"
          >
            <SwitchRow
              label="Daily digest"
              description="One email a day with everything waiting on you across every project: planning questions and drafts, tickets in Needs-you, milestone reviews, PRs waiting for your merge and security alerts, each linked to where you settle it. Nothing waiting: no email."
              note={digest && digestNote(digest)}
              checked={digest?.enabled ?? false}
              disabled={!digest || update.isPending}
              onCheckedChange={(enabled) => update.mutate({ enabled })}
              state={update}
            />
            <SettingRow
              label="Send at"
              htmlFor={hourId}
              description={`Hour of day, ${zoneLabel(digest?.timeZone ?? "America/Denver")}.`}
              state={update}
            >
              <Select
                id={hourId}
                className="h-9 w-32 max-sm:h-11"
                value={String(digest?.hour ?? 7)}
                disabled={!digest || !digest.enabled || update.isPending}
                onChange={(e) => update.mutate({ hour: Number(e.target.value) })}
              >
                {HOURS.map((h) => (
                  <option key={h} value={h}>
                    {hourLabel(h)}
                  </option>
                ))}
              </Select>
            </SettingRow>
            {digest && (
              <div className="flex flex-wrap items-center gap-2 py-2.5">
                <Button
                  size="sm"
                  variant="outline"
                  className="max-sm:h-11"
                  disabled={sendNow.isPending}
                  onClick={() => sendNow.mutate()}
                >
                  {sendNow.isPending ? "Sending…" : "Send digest now"}
                </Button>
                {sendNow.data && (
                  <span role="status" className="text-xs text-muted-foreground">
                    {sendNow.data.sent
                      ? `Sent: ${sendNow.data.items} item${sendNow.data.items === 1 ? "" : "s"}.`
                      : (sendNow.data.reason ?? "Not sent.")}
                  </span>
                )}
                {sendNow.error && <QueryError error={sendNow.error} />}
              </div>
            )}
          </section>
        )}
        {data?.configured && (
          <section
            aria-label="Needs-you email"
            className="space-y-2 rounded-lg border border-border bg-raised p-4"
          >
            <h3 className="font-medium">Needs-you email</h3>
            <p className="text-xs text-muted-foreground">
              Each project also emails you when a ticket starts to need you (items within{" "}
              {data.windowMinutes} minutes share one email, at most {data.dailyCap} a day); turn it
              on or off in each project&apos;s settings. {data.sentToday} of {data.dailyCap} sent
              today.
            </p>
            <div className="flex flex-wrap items-center gap-2">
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
          </section>
        )}
      </div>
    </section>
  );
}

function digestNote(d: {
  enabled: boolean;
  nextAt: string | null;
  lastDay: string | null;
  lastOutcome: "sent" | "nothing" | "failed" | null;
}): string {
  const next = d.enabled && d.nextAt ? `Next: ${dateTime(d.nextAt)}.` : "Off.";
  const day = d.lastDay ? ` (${d.lastDay})` : "";
  const last = d.lastOutcome ? ` Last${day}: ${LAST_OUTCOME[d.lastOutcome]}.` : "";
  return `${next}${last}`;
}
