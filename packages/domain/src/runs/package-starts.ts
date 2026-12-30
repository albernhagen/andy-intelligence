// Part of the run service (AI-1437, ADR-0707): starting a stopped build again with its packages.
import type { Run } from "@andy/contracts";
import { GitHubLimited, SlotFull } from "../errors";
import { packagesToAdd } from "./build-packages";
import { limitQueuedText } from "./queued";
import { log } from "./shared";
import { RunWatchdog } from "./watchdog";

/** The next build after one that stopped for npm packages the repo lacks. */
export abstract class RunPackageStarts extends RunWatchdog {
  /**
   * AI-1437 (ADR-0707): what happens after a build stopped for npm packages. The platform's
   * package job adds them to the next build, which starts by itself once per ticket's chain: a
   * build that already had packages waits for Andy, whose start adds the new ones too. `note`: the
   * words for the ticket. Never throws: a start that fails is why the ticket is flagged.
   */
  protected async startWithPackages(run: Run): Promise<{ again: boolean; note: string }> {
    const names = run.neededPackages.join(", ");
    const flagged = (why: string) => ({
      again: false,
      note: `The build needs npm packages the repo doesn't have (${names}): ${why}.`,
    });
    const next = packagesToAdd(run);
    if ("refused" in next) return flagged(next.refused);
    if (run.packages.length > 0) {
      return flagged(
        "the platform adds packages by itself once per build, and it did. Start the build again to add these too",
      );
    }
    const { projectId, ticketId } = run;
    if (!ticketId) return flagged("it has no ticket to start again on");
    const waits = async (message?: string) => {
      await this.queueStart(projectId, ticketId, "build", "system", message);
      return { again: true, note: `The platform adds ${names} when the build starts again.` };
    };
    try {
      const again = await this.start(projectId, ticketId, "build");
      return {
        again: true,
        note: `The platform adds ${names} and starts the build again (${again.id}); Andy merges its PR.`,
      };
    } catch (err) {
      try {
        if (err instanceof GitHubLimited) {
          await this.retryAfterLimit(err.until);
          return await waits(limitQueuedText("build", err.until));
        }
        if (err instanceof SlotFull) return await waits();
      } catch (queueErr) {
        log("ERROR", "start with packages not queued", { runId: run.id, error: String(queueErr) });
      }
      const message = err instanceof Error ? err.message : String(err);
      log("ERROR", "start with packages failed", { runId: run.id, error: message });
      return flagged(`the build couldn't start again to add them (${message})`);
    }
  }
}
