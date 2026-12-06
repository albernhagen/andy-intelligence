import { Link } from "@tanstack/react-router";
import { AGENT_MODE_REASON } from "@andy/domain";

/**
 * Why a step's chat with Claude is off, with a link to where Andy changes it (project settings →
 * Models). Two cases (AI-531): the project runs the step as an agent task by choice (Inline or
 * agent), or chat can't run (the Claude API is off, or no key). `gain` ends the sentence: what
 * turning it on buys, e.g. "to draft in seconds; the agent below takes 5 to 30 minutes".
 */
export function ChatOffNote({
  projectId,
  reason,
  gain,
  className = "text-sm text-muted-foreground",
}: {
  projectId: string;
  reason: string;
  gain: string;
  className?: string;
}) {
  const settings = (text: string) => (
    <Link to="/p/$projectId/settings" params={{ projectId }} hash="models" className="underline">
      {text}
    </Link>
  );
  if (reason === AGENT_MODE_REASON)
    return (
      <p className={className} role="status">
        This project runs this step as an agent task. Switch it to Inline in{" "}
        {settings("Models → Inline or agent")} {gain}.
      </p>
    );
  return (
    <p className={className} role="status">
      Chat with Claude is off: {reason}. Turn it on in {settings("this project's model settings")}{" "}
      {gain}.
    </p>
  );
}
