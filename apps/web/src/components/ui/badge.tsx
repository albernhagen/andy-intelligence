import type * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium tabular-nums",
  {
    variants: {
      variant: {
        default: "bg-foreground/10",
        ok: "bg-primary text-primary-foreground",
        // Status markers (design.md): a 20% tint and a hairline edge in the role colour (AI-936).
        attention: "bg-attention/20 text-attention ring-1 ring-inset ring-attention/25",
        running: "bg-running/20 text-running ring-1 ring-inset ring-running/25",
        success: "bg-success/20 text-success ring-1 ring-inset ring-success/25",
        danger: "bg-destructive/20 text-destructive ring-1 ring-inset ring-destructive/25",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

export function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant, className }))} {...props} />;
}
