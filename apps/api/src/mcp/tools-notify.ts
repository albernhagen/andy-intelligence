import { WorkTrackerError } from "@andy/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { sendTestEmail } from "../notify";
import { sendDigestNow } from "../notify-digest";
import type { ToolDeps } from "./tool-deps";

/**
 * Needs-you email over MCP: `test_email`, the same send and cap as POST /api/notify/email/test
 * (AI-289); `send_digest_now`, the settings page's Send digest now (AI-558). The switches are
 * `set_setting` `emailNotifications` and `dailyDigest` (AI-780).
 */

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

export function registerNotifyTools(server: McpServer, deps: ToolDeps, run: Run): void {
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
    "send_digest_now",
    {
      description:
        "Sends the daily Needs-you digest email now, as Settings → Phone and email's Send digest now does (AI-558), whatever the hour and whether today's went out; today's scheduled one still goes. It counts toward the 20-a-day email cap. Nothing waiting: nothing is sent and `reason` says so. Refused when email is not configured or the email provider refuses the send.",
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
