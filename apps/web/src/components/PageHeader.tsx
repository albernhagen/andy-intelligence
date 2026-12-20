import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The bar atop a page (AI-378, direction A): an optional breadcrumb, the title, the page's view tabs
 * straight after it, other controls, then its actions at the end. A page with views (Board,
 * Insights) puts its per-view filters in `toolbar`, a row below, so the tabs sit in the same place
 * beside the title on every view (AI-975). Full width with a border below; it cancels the shell's
 * `main` padding so the border meets both edges.
 */
export function PageHeader({
  breadcrumb,
  title,
  hideTitleOnPhone = false,
  tabs,
  children,
  toolbar,
  actions,
  className,
}: {
  /** Where the page sits, before the title on the same line: "Board › AI-3: Story side panel ›". */
  breadcrumb?: ReactNode;
  title: ReactNode;
  /** On a phone, keep the title for screen readers only: the bottom bar already names the page. */
  hideTitleOnPhone?: boolean;
  /** The page's view tabs, always first after the title (AI-975). */
  tabs?: ReactNode;
  /** Controls beside the title, on a page without views. */
  children?: ReactNode;
  /** The view's filters and controls, on their own row below the title and tabs (AI-975). */
  toolbar?: ReactNode;
  /** Actions or a summary at the end of the bar. */
  actions?: ReactNode;
  className?: string;
}) {
  const bar = (
    <>
      {breadcrumb && (
        <nav
          aria-label="Breadcrumb"
          className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground"
        >
          {breadcrumb}
        </nav>
      )}
      <h2 className={cn("text-md font-semibold", hideTitleOnPhone && "max-sm:sr-only")}>{title}</h2>
      {tabs}
      {children}
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
    </>
  );
  return (
    <header
      className={cn(
        "-mx-4 -mt-4 mb-4 flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2 sm:-mx-6 sm:px-6",
        className,
      )}
    >
      {tabs || toolbar ? (
        <>
          {/* Title and tabs keep one row of their own, whether or not a toolbar follows; on a
              phone it never wraps and the tabs scroll inside it (AI-902, AI-975). */}
          <div className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-2 max-sm:flex-nowrap">
            {bar}
          </div>
          {toolbar && (
            <div
              data-slot="page-toolbar"
              className="flex w-full flex-wrap items-center gap-x-4 gap-y-2"
            >
              {toolbar}
            </div>
          )}
        </>
      ) : (
        bar
      )}
    </header>
  );
}
