import { useState } from "react";
import { Markdown } from "@/components/Markdown";
import { AutoTextarea, Textarea } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/**
 * A free-text input whose text renders as markdown elsewhere (AI-543): the textarea plus a
 * Preview toggle that shows the draft through the same `Markdown` component. Props (and the `id`,
 * `aria-*` a `Field` adds) go to the textarea, which stays mounted while previewing so its label,
 * value and focus survive. `autoGrow` uses `AutoTextarea`.
 */
export function MarkdownTextarea({
  autoGrow = false,
  className,
  onChange,
  ...props
}: React.ComponentProps<"textarea"> & { autoGrow?: boolean }) {
  const [preview, setPreview] = useState(false);
  // Uncontrolled use (defaultValue) previews what was typed, not an empty box.
  const [typed, setTyped] = useState(String(props.defaultValue ?? ""));
  const Control = autoGrow ? AutoTextarea : Textarea;
  const text = typeof props.value === "string" ? props.value : typed;
  return (
    <div className="space-y-1">
      <Control
        {...props}
        hidden={preview}
        className={className}
        onChange={(e) => {
          setTyped(e.target.value);
          onChange?.(e);
        }}
      />
      {preview && (
        <div
          aria-label="Preview"
          className={cn("min-h-20 rounded-md border border-border px-3 py-2 text-sm", className)}
        >
          {text.trim() ? (
            <Markdown>{text}</Markdown>
          ) : (
            <p className="text-muted-foreground">Nothing to preview.</p>
          )}
        </div>
      )}
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>Markdown</span>
        <button
          type="button"
          aria-pressed={preview}
          onClick={() => setPreview(!preview)}
          className="inline-flex items-center rounded px-1 underline-offset-2 max-sm:min-h-11 max-sm:px-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {preview ? "Edit markdown" : "Preview markdown"}
        </button>
      </div>
    </div>
  );
}
