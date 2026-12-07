import * as React from "react";
import { cn } from "@/lib/utils";

const field =
  "w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50";

/** Phones get a 44 px minimum height and 16 px text, so iOS doesn't zoom (design.md, AI-379). */
export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return (
    <input className={cn(field, "h-9 max-sm:min-h-11 max-sm:text-base", className)} {...props} />
  );
}

export function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return <textarea className={cn(field, "min-h-20", className)} {...props} />;
}

/**
 * A textarea that grows with its text up to 60% of the viewport, then scrolls (AI-419): long
 * answers stay readable when Andy reviews a draft. `rows` sets its smallest height.
 */
export function AutoTextarea({ className, value, ...props }: React.ComponentProps<"textarea">) {
  const ref = React.useRef<HTMLTextAreaElement>(null);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      value={value}
      className={cn(field, "max-h-[60vh] resize-y overflow-y-auto", className)}
      {...props}
    />
  );
}

export function Select({ className, ...props }: React.ComponentProps<"select">) {
  return <select className={cn(field, "h-9", className)} {...props} />;
}

/** A labelled form control; the label wraps the control so it is its accessible name. */
export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  const fallbackId = React.useId();
  // One control element: label it by id, so a control with its own buttons (MarkdownTextarea's
  // Preview, AI-543) keeps the label as its whole name. Anything else stays wrapped.
  if (React.isValidElement<{ id?: string }>(children) && children.type !== React.Fragment) {
    const id = children.props.id ?? fallbackId;
    return (
      <div className="block space-y-1 text-sm">
        <label htmlFor={id} className="block font-medium">
          {label}
        </label>
        {React.cloneElement(children, { id })}
      </div>
    );
  }
  return (
    <label className="block space-y-1 text-sm">
      <span className="font-medium">{label}</span>
      {children}
    </label>
  );
}
