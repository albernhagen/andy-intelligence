import { useState } from "react";
import { useUnsavedDraft } from "@/components/InlineEdit";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { ActionButton } from "@/components/ui/action-button";
import { useAskQuestion } from "@/lib/ticket-queries";
import { linesToList } from "@/lib/tickets";

/**
 * Asks a question on a ticket by hand (flags it Needs-you). Refine runs ask theirs (M1.7:
 * Refinement); this is for the questions Andy wants answered himself, or to test the inbox.
 */
export function AskQuestionForm(props: { projectId: string; ticketId: string }) {
  const ask = useAskQuestion(props);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [options, setOptions] = useState("");
  const [suggested, setSuggested] = useState("");
  useUnsavedDraft(open && (text.trim() !== "" || options.trim() !== ""));

  if (!open)
    return (
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        Ask a question…
      </Button>
    );

  return (
    <form
      className="space-y-2 rounded-md border border-border p-3"
      onSubmit={(e) => e.preventDefault()}
    >
      <Field label="Question">
        <Input required value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <Field label="Options (one per line)">
        <Textarea value={options} onChange={(e) => setOptions(e.target.value)} />
      </Field>
      <Field label="Suggested answer">
        <Input value={suggested} onChange={(e) => setSuggested(e.target.value)} />
      </Field>
      <div className="flex gap-2">
        <ActionButton
          type="submit"
          size="sm"
          variant="outline"
          mutation={ask}
          variables={{
            text: text.trim(),
            options: linesToList(options),
            suggestedAnswer: suggested.trim() || null,
          }}
          disabled={!text.trim()}
          pending="Asking…"
          done={false}
          onDone={() => {
            setOpen(false);
            setText("");
            setOptions("");
            setSuggested("");
          }}
        >
          Ask
        </ActionButton>
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
