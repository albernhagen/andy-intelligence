import { Link } from "@tanstack/react-router";

/**
 * Why a step's chat with Claude is off, with a link to where Andy changes it (project settings →
 * Models), when chat can't run (the Claude API is off, or no key). `gain` ends the sentence: what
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
  return (
    <p className={className} role="status">
      Chat with Claude is off: {reason}. Turn it on in {settings("this project's model settings")}{" "}
      {gain}.
    </p>
  );
}
