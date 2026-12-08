import {
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useState,
  type ReactNode,
} from "react";
import { ProjectKeysProvider } from "@/components/TicketKey";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { Check, ChevronDown, ChevronsUpDown, Ellipsis, Layers, Plus, Settings } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PhonePauseButton } from "@/components/DispatchControls";
import { LiveUpdatesBanner } from "@/components/LiveUpdatesBanner";
import { QuotaBanner } from "@/components/QuotaBanner";
import { QuotaGauge, QuotaMeters } from "@/components/QuotaGauge";
import { Kbd } from "@/components/ui/kbd";
import { useWaitingCounts, waitingLabel } from "@/components/useWaitingCounts";
import { useBaselineConfig, useProjects } from "@/lib/queries";
import { tabTitle, waitingInScope } from "@/lib/tab-title";
import {
  ALL,
  loadScope,
  saveScope,
  scopeFromPath,
  scopeKey,
  scopePath,
  projectSettingsPath,
  sectionFromPath,
  type Scope,
  type Section,
} from "@/lib/scope";
import { destinations, settingsLinks, type NavItem } from "@/lib/shell-routes";
import {
  PROJECT_SETTINGS_SECTIONS,
  deviationLabel,
  projectSettingsSection,
} from "@/lib/project-settings-sections";
import { THEMES, useTheme, type Theme } from "@/lib/theme";
import { useIsPhone } from "@/lib/use-phone";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
import { KeyTile, ProjectMark } from "@/components/ProjectMark";
import { cn } from "@/lib/utils";
import { Brand, LogoMark } from "@/components/Logo";
import { WriteProgress } from "@/components/WriteProgress";
import { NewTicketButton, NewTicketDialog } from "@/components/NewTicketDialog";

/** Extra header controls from outside the router (the signed-in App adds Sign out). */
export const HeaderEndContext = createContext<ReactNode>(null);

/**
 * The one layout for every screen (design.md). Desktop: a left sidebar with the project picker,
 * the six destinations, the projects, the settings pages (AI-528), the quota and the command
 * palette (AI-370). Phone: a header and a bottom bar (AI-173). The scope comes from the URL; screens
 * outside a scope (settings) show the remembered one.
 */
/** The shell, with the project keys free text may link as tickets (AI-475). */
export function AppShell() {
  return (
    <ProjectKeysProvider>
      <ShellLayout />
    </ProjectKeysProvider>
  );
}

function ShellLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const urlScope = scopeFromPath(pathname);
  const scope = urlScope ?? loadScope();
  const section = sectionFromPath(pathname);

  useEffect(() => {
    const seen = scopeFromPath(pathname);
    if (seen) saveScope(seen);
  }, [pathname]);

  const phone = useIsPhone();
  const headerEnd = useContext(HeaderEndContext);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [newTicketOpen, setNewTicketOpen] = useState(false);
  const openNewTicket = () => setNewTicketOpen(true);
  const links = destinations(scope, pathname, section);
  const settings = settingsLinks(scope, pathname);
  const shortcuts = (
    <>
      <TabTitle scope={scope} pathname={pathname} />
      <KeyboardShortcuts
        scope={scope}
        section={section}
        paletteOpen={paletteOpen}
        setPaletteOpen={setPaletteOpen}
        openNewTicket={openNewTicket}
      />
      <NewTicketDialog open={newTicketOpen} onOpenChange={setNewTicketOpen} scope={scope} />
    </>
  );

  if (phone)
    return (
      <div className="min-h-screen">
        {/* Safe-area insets keep the header clear of the iPhone status bar when installed. */}
        <header className="flex h-[calc(3rem+env(safe-area-inset-top))] items-center gap-2 border-b border-border px-4 pt-[env(safe-area-inset-top)]">
          <LogoMark label="andy-intelligence" />
          <ProjectPicker scope={scope} section={section ?? "inbox"} />
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <NewTicketButton compact onClick={openNewTicket} />
            <QuotaGauge />
            <PhonePauseButton scope={scope} />
            <NeedsYouCount />
          </div>
        </header>
        <WriteProgress />
        <LiveUpdatesBanner />
        <QuotaBanner />
        <main className="px-4 py-4 pb-[calc(5rem+env(safe-area-inset-bottom))]">
          <Outlet />
        </main>
        <PhoneNav links={links} settings={settings} headerEnd={headerEnd} />
        {shortcuts}
      </div>
    );

  return (
    <div className="flex min-h-screen">
      <Sidebar
        scope={scope}
        section={section}
        pathname={pathname}
        links={links}
        settings={settings}
        headerEnd={headerEnd}
        openPalette={() => setPaletteOpen(true)}
        openNewTicket={openNewTicket}
      />
      <div className="min-w-0 flex-1">
        <WriteProgress />
        <LiveUpdatesBanner />
        <QuotaBanner />
        <main className="px-4 py-4 sm:px-6">
          <Outlet />
        </main>
      </div>
      {shortcuts}
    </div>
  );
}

/**
 * The browser tab names the page and scope, led by the Needs-you count in that scope (AI-553), so
 * open tabs tell apart and a waiting item shows without opening one. The same count as the inbox
 * badge, so it moves with live updates.
 */
function TabTitle(props: { scope: Scope; pathname: string }) {
  const waiting = waitingInScope(useWaitingCounts(), props.scope);
  const title = tabTitle(props.pathname, waiting);
  useEffect(() => {
    document.title = title;
  }, [title]);
  return null;
}

/** A settings screen: the sidebar's Settings group opens on one (AI-528). */
const isSettingsPath = (pathname: string) =>
  /^\/settings\//.test(pathname) || /^\/p\/[^/]+\/settings\/?$/.test(pathname);

/**
 * The desktop sidebar (AI-370; mockup `screen-shell.png`). Plain links and buttons in reading
 * order, so Tab walks it top to bottom and Enter opens; the current page is `aria-current`.
 */
function Sidebar(props: {
  scope: Scope;
  section: Section | null;
  pathname: string;
  links: NavItem[];
  settings: NavItem[];
  headerEnd: ReactNode;
  openPalette: () => void;
  openNewTicket: () => void;
}) {
  const { scope, section, pathname, links, settings, headerEnd, openPalette, openNewTicket } =
    props;
  const counts = useWaitingCounts();
  const inboxCount = waitingInScope(counts, scope);
  return (
    <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col overflow-y-auto border-r border-border bg-muted px-2 py-3">
      <Brand className="mb-2 h-8 px-2" />
      <NewTicketButton className="mx-2 mt-1" onClick={openNewTicket} />
      <nav aria-label="Main" aria-busy={!counts} className="mt-2 flex flex-col gap-0.5">
        {links.map((l) => (
          <SideLink key={l.label} item={l} count={l.label === "Inbox" ? inboxCount : null} />
        ))}
      </nav>
      <ProjectsGroup scope={scope} section={section} pathname={pathname} counts={counts} />
      <SettingsGroup scope={scope} pathname={pathname} settings={settings} />
      <div className="mt-auto space-y-3 px-2 pt-6">
        <QuotaMeters />
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={openPalette}
            aria-keyshortcuts="Meta+K Control+K"
            className="-ml-2 flex h-8 flex-1 items-center justify-between gap-2 rounded-md px-2 text-xs text-muted-foreground hover:bg-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className="whitespace-nowrap">Search and commands</span>
            <Kbd>⌘K</Kbd>
          </button>
          <PreferencesMenu headerEnd={headerEnd} />
        </div>
      </div>
    </aside>
  );
}

/**
 * The desktop's one project picker (AI-629): All projects, each project with its Needs-you count,
 * then Add project. Picking one keeps the current screen. The phone header keeps the dropdown.
 */
function ProjectsGroup(props: {
  scope: Scope;
  section: Section | null;
  pathname: string;
  counts: ReturnType<typeof useWaitingCounts>;
}) {
  const { scope, section, pathname, counts } = props;
  const projects = useProjects();
  // With no projects yet the list still offers Add project: it is the desktop's only entry to it.
  if (!projects.data) return null;
  return (
    <nav aria-label="Projects" className="flex flex-col gap-0.5">
      <SideGroupLabel>Projects</SideGroupLabel>
      <SideLink
        item={{
          label: "All projects",
          to: scopePath(ALL, section ?? "inbox"),
          current: scope.kind === "all",
        }}
        count={counts?.total ?? 0}
        mark={<Layers aria-hidden className="size-4" />}
      />
      {projects.data.map((p) => {
        const to: Scope = { kind: "project", projectId: p.id };
        return (
          <SideLink
            key={p.id}
            item={{
              label: p.name,
              to: scopePath(to, section ?? "inbox"),
              current: scopeKey(scope) === scopeKey(to),
            }}
            count={counts?.byProject.get(p.id) ?? 0}
            mark={<ProjectMark project={p} />}
          />
        );
      })}
      <SideLink
        item={{
          label: "Add project",
          to: "/projects/new",
          current: /^\/projects\/new\/?$/.test(pathname),
        }}
        mark={<Plus aria-hidden className="size-4" />}
      />
    </nav>
  );
}

const SETTINGS_OPEN_KEY = "andy.sidebar.settingsOpen";

/** Whether the Settings group was left open; open when nothing (or blocked storage) says. */
function loadSettingsOpen(): boolean {
  try {
    return window.localStorage.getItem(SETTINGS_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

function saveSettingsOpen(open: boolean): void {
  try {
    window.localStorage.setItem(SETTINGS_OPEN_KEY, open ? "1" : "0");
  } catch {
    // Not remembering is fine; the group just opens next time.
  }
}

/**
 * The settings pages, on every screen (AI-528): this project's settings sections, each a deep
 * link by hash, then the pages for all projects. Collapsible; it opens on a settings screen and
 * otherwise stays as Andy left it.
 */
function SettingsGroup(props: { scope: Scope; pathname: string; settings: NavItem[] }) {
  const { scope, pathname, settings } = props;
  const hash = useRouterState({ select: (s) => s.location.hash });
  const projects = useProjects();
  const onSettings = isSettingsPath(pathname);
  const [open, setOpen] = useState(loadSettingsOpen);
  const listId = useId();
  useEffect(() => {
    if (onSettings) setOpen(true);
  }, [onSettings, pathname]);
  const toggle = () => {
    setOpen(!open);
    saveSettingsOpen(!open);
  };
  const projectId = scope.kind === "project" ? scope.projectId : null;
  const project = projectId ? projects.data?.find((p) => p.id === projectId) : undefined;
  const onProjectSettings =
    projectId !== null && pathname.replace(/\/$/, "") === projectSettingsPath(projectId);
  const currentSection = onProjectSettings ? projectSettingsSection(hash) : null;
  // AI-586: Baseline shows how many items deviate from the baseline.
  const deviations = useBaselineConfig(projectId ?? "", projectId !== null && open).data
    ?.deviations;
  const global = settings.filter((l) => l.to.startsWith("/settings/"));
  return (
    <nav aria-label="Settings" className="flex flex-col gap-0.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={toggle}
        className="flex items-center justify-between rounded-md px-2 pt-4 pb-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        Settings
        <ChevronDown
          aria-hidden
          className={cn("size-3.5 transition-transform", !open && "-rotate-90")}
        />
      </button>
      {open && (
        <div id={listId} className="flex flex-col gap-0.5">
          {projectId && (
            <>
              <SubGroupLabel>{project ? `${project.name} project` : "This project"}</SubGroupLabel>
              {PROJECT_SETTINGS_SECTIONS.map((s) => (
                <SideLink
                  key={s.id}
                  item={{
                    label: s.title,
                    to: projectSettingsPath(projectId),
                    current: s.id === currentSection,
                  }}
                  hash={s.id}
                  {...(s.id === "baseline" && deviations
                    ? { count: deviations, countLabel: deviationLabel(deviations) }
                    : {})}
                />
              ))}
              <SubGroupLabel>All projects</SubGroupLabel>
            </>
          )}
          {global.map((l) => (
            <SideLink key={l.to} item={l} />
          ))}
        </div>
      )}
    </nav>
  );
}

/** A small heading inside a sidebar group: whose settings the links below are. */
function SubGroupLabel({ children }: { children: ReactNode }) {
  return (
    <p className="truncate px-2 pt-2 pb-0.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
      {children}
    </p>
  );
}

function SideGroupLabel({ children }: { children: ReactNode }) {
  return (
    <h2 aria-hidden className="px-2 pt-4 pb-1 text-xs font-medium text-muted-foreground">
      {children}
    </h2>
  );
}

/** A sidebar row: label, and a Needs-you count when there is one. */
function SideLink({
  item,
  count,
  countLabel,
  mark,
  hash,
}: {
  item: NavItem;
  /** A section on the page (AI-528: project settings), so the link opens it. */
  hash?: string;
  count?: number | null;
  /** What `count` counts, for screen readers; default: waiting. */
  countLabel?: string;
  /** A project's mark before its name (AI-393). */
  mark?: ReactNode;
}) {
  return (
    <Link
      to={item.to}
      hash={hash}
      // The router marks a link current on its path alone; a section link is current only on its
      // own hash, so every section isn't marked at once (AI-528).
      activeOptions={hash ? { includeHash: true } : undefined}
      aria-current={item.current ? "page" : undefined}
      aria-label={count ? `${item.label} ${countLabel ?? waitingLabel(count)}` : undefined}
      className={cn(
        "flex h-8 items-center justify-between gap-2 rounded-md px-2 text-sm font-medium text-muted-foreground hover:bg-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
        item.current && "bg-raised text-foreground ring-1 ring-border",
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        {mark}
        <span className="truncate">{item.label}</span>
      </span>
      {!!count && (
        <span aria-hidden className="text-xs font-medium text-attention tabular-nums">
          {count}
        </span>
      )}
    </Link>
  );
}

/**
 * Phone navigation: a bottom bar in thumb reach, 44px targets, the rest under More. Below the
 * ticket panel (z-30), so a panel opened full-screen covers it until closed.
 */
function PhoneNav(props: { links: NavItem[]; settings: NavItem[]; headerEnd: ReactNode }) {
  const { links, settings, headerEnd } = props;
  const navigate = useNavigate();
  const more = links.filter((l) => !l.icon);
  const item = (l: NavItem) => (
    <DropdownMenuItem
      key={l.label}
      className="min-h-11"
      aria-current={l.current ? "page" : undefined}
      onSelect={() => void navigate({ to: l.to })}
    >
      {l.label}
    </DropdownMenuItem>
  );
  const target = "flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 text-xs";
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-20 flex border-t border-border bg-raised px-2 pb-[env(safe-area-inset-bottom)]"
    >
      {links
        .filter((l) => l.icon)
        .map(({ label, to, current, icon: Icon }) => (
          <Link
            key={label}
            to={to}
            aria-current={current ? "page" : undefined}
            className={cn(target, current ? "text-foreground" : "text-muted-foreground")}
          >
            {Icon && <Icon aria-hidden className="size-5" />}
            {label}
          </Link>
        ))}
      <DropdownMenu>
        <DropdownMenuTrigger
          className={cn(
            target,
            [...more, ...settings].some((l) => l.current)
              ? "text-foreground"
              : "text-muted-foreground",
          )}
        >
          <Ellipsis aria-hidden className="size-5" />
          More
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top">
          {more.map(item)}
          <DropdownMenuSeparator />
          {settings.map(item)}
          <ThemeItems className="min-h-11" />
          <SignOutItem headerEnd={headerEnd} className="min-h-11" />
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  );
}

/**
 * Desktop: the theme and Sign out, at the sidebar's foot (AI-370). The settings pages are in the
 * sidebar's Settings group (AI-528), so this menu doesn't list them again.
 */
function PreferencesMenu({ headerEnd }: { headerEnd: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Theme and sign out"
          className="text-muted-foreground"
        >
          <Settings aria-hidden className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start">
        <ThemeItems first />
        <SignOutItem headerEnd={headerEnd} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The theme switch (ADR-0151): system, light or dark; applied at once and remembered here. */
function ThemeItems({ className, first }: { className?: string; first?: boolean }) {
  const [theme, setTheme] = useTheme();
  return (
    <>
      {!first && <DropdownMenuSeparator />}
      <DropdownMenuLabel>Theme</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        aria-label="Theme"
        value={theme}
        onValueChange={(v) => setTheme(v as Theme)}
      >
        {THEMES.map((t) => (
          <DropdownMenuRadioItem key={t.value} value={t.value} className={className}>
            {t.label}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );
}

/** The signed-in app's Sign out (HeaderEndContext), as the last menu item. */
function SignOutItem({ headerEnd, className }: { headerEnd: ReactNode; className?: string }) {
  if (!isValidElement(headerEnd)) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem asChild className={cn("w-full justify-start", className)}>
        {headerEnd}
      </DropdownMenuItem>
    </>
  );
}

/** The phone header's scope picker: a project, or All projects. Keeps the current screen. */
function ProjectPicker(props: { scope: Scope; section: Section }) {
  const { scope, section } = props;
  const projects = useProjects();
  const navigate = useNavigate();
  const counts = useWaitingCounts();
  const current =
    scope.kind === "project" ? projects.data?.find((p) => p.id === scope.projectId) : undefined;
  const go = (to: Scope) => void navigate({ to: scopePath(to, section) });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="-ml-2 h-11 gap-2 px-2 font-medium sm:h-8">
          {scope.kind === "all" ? (
            <>
              <Layers aria-hidden className="size-4 text-muted-foreground" />
              All projects
            </>
          ) : (
            <>
              {current ? (
                <ProjectMark project={current} />
              ) : (
                <KeyTile projectKey={scope.projectId.toUpperCase()} />
              )}{" "}
              <span className="max-w-48 truncate max-sm:sr-only">
                {current?.name ?? scope.projectId}
              </span>
            </>
          )}
          <ChevronsUpDown aria-hidden className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Projects</DropdownMenuLabel>
        {projects.data?.map((p) => {
          const to: Scope = { kind: "project", projectId: p.id };
          return (
            <PickerItem
              key={p.id}
              selected={scopeKey(scope) === scopeKey(to)}
              waiting={counts?.byProject.get(p.id) ?? 0}
              onSelect={() => go(to)}
            >
              <ProjectMark project={p} /> <span className="truncate">{p.name}</span>
            </PickerItem>
          );
        })}
        {projects.data?.length === 0 && (
          <p className="px-2 py-1 text-xs text-muted-foreground">No projects yet.</p>
        )}
        <DropdownMenuSeparator />
        <PickerItem
          selected={scope.kind === "all"}
          waiting={counts?.total ?? 0}
          onSelect={() => go(ALL)}
        >
          <Layers aria-hidden className="size-4 text-muted-foreground" />
          All projects
        </PickerItem>
        <DropdownMenuItem onSelect={() => void navigate({ to: "/projects/new" })}>
          <Plus aria-hidden className="size-4 text-muted-foreground" />
          Add project
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PickerItem(props: {
  selected: boolean;
  waiting: number;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenuItem onSelect={props.onSelect} aria-current={props.selected ? "true" : undefined}>
      {props.children}
      <span className="ml-auto flex items-center gap-2 pl-4">
        {props.waiting > 0 && (
          <Badge variant="attention" aria-label={waitingLabel(props.waiting)}>
            {props.waiting}
          </Badge>
        )}
        <Check aria-hidden className={cn("size-4", !props.selected && "invisible")} />
      </span>
    </DropdownMenuItem>
  );
}

/** A project's key, e.g. "AI": the tenant mark beside its name. */
/**
 * What waits on Andy across every project: one per inbox card (AI-347), plus waiting drafts and
 * plans (AI-478); opens that inbox.
 */
function NeedsYouCount() {
  const total = useWaitingCounts()?.total ?? null;
  return (
    <Link
      to={scopePath(ALL, "inbox")}
      title={total === null ? undefined : waitingLabel(total)}
      className={cn(
        "inline-flex h-11 items-center gap-1.5 whitespace-nowrap sm:h-7 rounded-md px-2 text-xs font-medium tabular-nums",
        total ? "bg-attention/15 text-attention" : "text-muted-foreground hover:bg-muted",
      )}
    >
      Needs you <span>{total ?? "–"}</span>
    </Link>
  );
}
