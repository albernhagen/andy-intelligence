import { Project, WorkTrackerError } from "@andy/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { requireCan } from "@andy/domain";
import { sendTestEmail } from "../notify";
import { sendDigestNow, updateDigest } from "../notify-digest";
import type { ToolDeps } from "./tools";

/**
 * Needs-you email over MCP (AI-77): `set_email_notifications`, same rule as PATCH
 * /api/projects/{id} (AI-40 parity); `test_email`, the same send and cap as
 * POST /api/notify/email/test (AI-289); `set_daily_digest` and `send_digest_now`, the settings
 * page's Daily digest controls (AI-558).
 */

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

const EmailInput = {
  project: z
    .string()
    .transform((k) => k.trim().toUpperCase())
    .pipe(Project.shape.key)
    .describe('Project key, e.g. "AI". Call `status` with no ticket to list projects.'),
  enabled: z.boolean().describe("true: email Andy when this project's tickets start to need him."),
};

export function registerNotifyTools(server: McpServer, deps: ToolDeps, run: Run): void {
  server.registerTool(
    "set_email_notifications",
    {
      description:
        "Turns a project's Needs-you email on or off. On: when a ticket starts to need Andy, an email names it (items within 10 minutes share one email; at most 20 a day). Nothing is sent while email is not configured (emailConfigured false: runbook email-notifications.md); emailKeyInvalid true means the Resend key is set but malformed and must be replaced.",
      inputSchema: EmailInput,
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ project, enabled }) =>
      run(async () => {
        const updated = await deps.projects.update(
          project.toLowerCase(),
          { emailNotifications: enabled },
          { actor: deps.actor, email: deps.email },
        );
        return {
          project: updated.key,
          emailNotifications: updated.emailNotifications,
          emailConfigured: Boolean(deps.notifyEmail),
          emailKeyInvalid: !deps.notifyEmail && Boolean(deps.emailKeyInvalid),
        };
      }),
  );

  server.registerTool(
    "test_email",
    {
      description:
        "Sends Andy one test email to check Needs-you email works, as the settings page's Send test does. It counts toward the daily cap (20 a day). Refused, with the reason, when email is not configured (runbook email-notifications.md), when today's emails are used, or when the email provider refuses the send (that one isn't counted).",
      inputSchema: {},
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    () =>
      run(async () => {
        const outcome = await sendTestEmail(
          deps.notifyEmail ?? null,
          deps.actor,
          deps.emailKeyInvalid,
        );
        if (!outcome.sent) throw new WorkTrackerError("conflict", outcome.error);
        return { sent: true, emailConfigured: true };
      }),
  );

  server.registerTool(
    "set_daily_digest",
    {
      description:
        "Reads or changes the daily Needs-you digest email, as Settings → Email does (AI-558). Once a day at `hour` (0–23, America/Denver; default 7) one email lists everything waiting on Andy across every project (planning questions and drafts, tickets in Needs-you, milestone reviews, PRs waiting for his merge, security alerts), each linked to where he settles it; nothing pending, no email. On by default. Give neither field to only read the settings; `nextAt` is the next send (null while off), `lastDay` and `lastOutcome` the last run. Refused while email is not configured (runbook email-notifications.md).",
      inputSchema: {
        enabled: z.boolean().optional().describe("true: send the digest each day; false: stop."),
        hour: z
          .number()
          .int()
          .min(0)
          .max(23)
          .optional()
          .describe("Hour of day to send it, 0–23, America/Denver time."),
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ enabled, hour }) =>
      run(async () => {
        if (enabled === undefined && hour === undefined) {
          requireCan(deps.actor, "change_email_settings", null);
          if (!deps.dailyDigest) {
            throw new WorkTrackerError(
              "conflict",
              "email is not configured, so there is no digest (runbook email-notifications.md)",
            );
          }
          return deps.dailyDigest.status();
        }
        return updateDigest(deps.dailyDigest ?? null, { enabled, hour }, deps.actor);
      }),
  );

  server.registerTool(
    "send_digest_now",
    {
      description:
        "Sends the daily Needs-you digest email now, as Settings → Email's Send digest now does (AI-558), whatever the hour and whether today's went out; today's scheduled one still goes. It counts toward the 20-a-day email cap. Nothing waiting: nothing is sent and `reason` says so. Refused when email is not configured or the email provider refuses the send.",
      inputSchema: {},
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    () =>
      run(async () => {
        const out = await sendDigestNow(deps.dailyDigest ?? null, deps.actor);
        if (!out.ok) throw new WorkTrackerError("conflict", out.error);
        return out.result;
      }),
  );
}
