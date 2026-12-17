import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import {
  Activity,
  BookOpen,
  Images,
  LayoutDashboard,
  Layers,
  ListChecks,
  Menu,
  Play,
  Settings as SettingsIcon,
  Share,
  SquarePlus,
  Upload,
  UserX,
  X,
  type LucideIcon,
} from "lucide-react";
import JobDrawer from "./components/JobDrawer";
import JobRing from "./components/JobRing";
import { useSideRail } from "./lib/layout";
import Toasts from "./components/Toasts";
import { useDashboard } from "./api/queries";
import { useOnboarding } from "./api/onboarding";
import { IS_WEB } from "./api/client";
import Tutorial from "./components/onboarding/Tutorial";
import SetupBanner from "./components/onboarding/SetupBanner";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
}

const NAV: NavItem[] = [
  { to: "/guide", label: "Start here", icon: BookOpen },
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/library", label: "Library", icon: Images },
  { to: "/import", label: "Import", icon: Upload },
  { to: "/review", label: "Review queue", icon: ListChecks },
  { to: "/grouping", label: "Group photos", icon: Layers },
  { to: "/people", label: "Filter people", icon: UserX },
  { to: "/viewer", label: "Viewer", icon: Play },
  { to: "/stats", label: "Stats", icon: Activity },
  { to: "/settings", label: "Settings", icon: SettingsIcon },
];

/** Phone bottom bar: the pages used most; everything else is under "More". */
const TABS: NavItem[] = [
  { to: "/", label: "Home", icon: LayoutDashboard, end: true },
  { to: "/library", label: "Library", icon: Images },
  { to: "/import", label: "Import", icon: Upload },
  { to: "/viewer", label: "Viewer", icon: Play },
];

export default function App() {
  return <Shell />;
}

function useBadges() {
  const dash = useDashboard();
  return {
    photos: dash.data?.counts.photos,
    review: dash.data?.counts.review_queue ?? 0,
    needsReview: dash.data?.counts.needs_review ?? 0,
    notMe: dash.data?.people?.not_me ?? 0,
  };
}

function Badge({ to, b }: { to: string; b: ReturnType<typeof useBadges> }) {
  if (to === "/review" && b.review > 0) return <span className="badge bg-accent-2/20 text-accent">{b.review}</span>;
  if (to === "/people" && b.notMe > 0)
    return (
      <span className="badge bg-danger/15 text-danger" title="photos that don't look like you">
        {b.notMe}
      </span>
    );
  if (to === "/library" && b.needsReview > 0)
    return (
      <span className="badge bg-warn/15 text-warn" title="poses needing review">
        {b.needsReview}
      </span>
    );
  return null;
}

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  const b = useBadges();
  return (
    <nav className="flex flex-col gap-0.5 px-2">
      {NAV.map(({ to, label, icon: Icon, end }) => (
        <NavLink
          key={to}
          to={to}
          end={end}
          onClick={onNavigate}
          className={({ isActive }) =>
            `flex items-center gap-2.5 rounded-md px-2.5 py-3 text-base transition-colors md:py-2 md:text-sm ${
              isActive ? "bg-panel-2 text-text" : "text-muted hover:bg-panel-2/60 hover:text-text"
            }`
          }
        >
          <Icon size={16} />
          <span className="flex-1">{label}</span>
          <Badge to={to} b={b} />
        </NavLink>
      ))}
    </nav>
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2 px-4 py-4">
      <div className="h-7 w-7 rounded-md bg-gradient-to-br from-accent to-[#a78bfa]" />
      <div>
        <div className="text-sm font-semibold leading-tight">PhysiqueLapse</div>
        <div className="text-[11px] text-muted">{IS_WEB ? "on this device · private" : "local · private"}</div>
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------------- "Add to Home Screen" (web, iOS Safari)

const HINT_KEY = "pl.installHintDismissed";

function isIosBrowserTab(): boolean {
  if (typeof navigator === "undefined") return false;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true || window.matchMedia?.("(display-mode: standalone)").matches;
  return ios && !standalone;
}

/**
 * Safari deletes a website's stored data after 7 days of browsing without visiting it; an app
 * added to the Home Screen is exempt. So on iPhone/iPad Safari we suggest installing, once.
 */
function InstallHint() {
  const [show, setShow] = useState(() => {
    if (!IS_WEB || !isIosBrowserTab()) return false;
    try {
      return localStorage.getItem(HINT_KEY) !== "1";
    } catch {
      return true;
    }
  });
  if (!show) return null;
  const close = () => {
    setShow(false);
    try {
      localStorage.setItem(HINT_KEY, "1");
    } catch {
      /* private mode */
    }
  };
  return (
    <div className="mx-2 mb-2 flex items-start gap-2.5 rounded-lg border border-accent/40 bg-panel px-3 py-2 text-xs shadow-2xl md:mx-auto md:mb-3 md:max-w-md">
      <SquarePlus size={18} className="mt-0.5 shrink-0 text-accent" />
      <div className="min-w-0 flex-1 leading-relaxed text-muted">
        <span className="font-medium text-text">Install the app:</span> tap <Share size={12} className="inline align-[-2px]" /> <b className="text-text">Share</b> →{" "}
        <b className="text-text">Add to Home Screen</b>. Safari can delete a website's data after 7 days without a visit; the Home Screen app keeps your photos safe.
      </div>
      <button className="btn btn-ghost btn-sm -my-1 -mr-2 shrink-0" onClick={close} aria-label="dismiss">
        <X size={16} />
      </button>
    </div>
  );
}

// ----------------------------------------------------------------------------- shell

function Shell() {
  const b = useBadges();
  const { data: onboarding } = useOnboarding();
  const [tutorialClosed, setTutorialClosed] = useState(false);
  const [more, setMore] = useState(false);
  const rail = useSideRail();
  const [jobsOpen, setJobsOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => {
    setMore(false);
    setJobsOpen(false);
  }, [loc.pathname]);
  const count = <div className="mt-auto px-4 py-3 text-[11px] text-muted">{b.photos != null ? `${b.photos} photos` : "…"}</div>;
  const moreActive = !TABS.some((t) => (t.end ? loc.pathname === t.to : loc.pathname.startsWith(t.to)));
  return (
    <div className="flex h-full">
      {/* tablet / desktop: sidebar */}
      <aside className="hidden w-52 shrink-0 flex-col border-r border-border bg-panel md:flex">
        <Brand />
        <NavList />
        {count}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        {/* phone: keep content out from under the status bar / notch */}
        <div className="h-[env(safe-area-inset-top)] shrink-0 bg-bg md:hidden" />
        {/* a column, so full-height pages (Viewer, Editor) fit below the setup banner instead of overflowing by its height */}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
          <div className="shrink-0">
            <SetupBanner />
          </div>
          <div className="relative flex-1">
            <Outlet />
          </div>
        </main>
        <InstallHint />
        {/* phone: bottom tab bar (or the right-side rail below) */}
        <nav className={`${rail ? "hidden" : "flex"} shrink-0 border-t border-border bg-panel pb-[env(safe-area-inset-bottom)] md:hidden`}>
          {TABS.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) => `relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${isActive ? "text-accent" : "text-muted"}`}
            >
              <Icon size={22} />
              {label}
              {to === "/library" && b.needsReview > 0 && <span className="absolute right-[calc(50%-18px)] top-2 h-2 w-2 rounded-full bg-warn" />}
            </NavLink>
          ))}
          <button
            className={`relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${moreActive || more ? "text-accent" : "text-muted"}`}
            onClick={() => setMore(true)}
          >
            <Menu size={22} />
            More
            {(b.review > 0 || b.notMe > 0) && <span className="absolute right-[calc(50%-18px)] top-2 h-2 w-2 rounded-full bg-accent" />}
          </button>
        </nav>
      </div>
      {/* phone with a side strip (or chosen in Settings): job ring, then the menu, stacked on the right */}
      {rail && (
        <nav className="flex w-16 shrink-0 flex-col items-center gap-1 border-l border-border bg-panel pb-[env(safe-area-inset-bottom)] pr-[env(safe-area-inset-right)] pt-[calc(0.5rem+env(safe-area-inset-top))] md:hidden">
          <JobRing open={jobsOpen} onToggle={() => setJobsOpen((o) => !o)} />
          <div className="my-1 h-px w-10 bg-border" />
          {TABS.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) => `relative flex h-14 w-14 flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] ${isActive ? "bg-panel-2 text-accent" : "text-muted"}`}
            >
              <Icon size={22} />
              {label}
              {to === "/library" && b.needsReview > 0 && <span className="absolute right-3 top-2 h-2 w-2 rounded-full bg-warn" />}
            </NavLink>
          ))}
          <button
            className={`relative flex h-14 w-14 flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] ${moreActive || more ? "bg-panel-2 text-accent" : "text-muted"}`}
            onClick={() => setMore(true)}
          >
            <Menu size={22} />
            More
            {(b.review > 0 || b.notMe > 0) && <span className="absolute right-3 top-2 h-2 w-2 rounded-full bg-accent" />}
          </button>
        </nav>
      )}
      {/* phone: every page, as a sheet from the bottom */}
      {more && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/60 md:hidden" onClick={() => setMore(false)}>
          <div
            className="fade-in flex max-h-[85vh] flex-col overflow-y-auto overscroll-contain rounded-t-2xl border-t border-border bg-panel pb-[env(safe-area-inset-bottom)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center">
              <Brand />
              <button className="btn btn-ghost ml-auto mr-2" onClick={() => setMore(false)} aria-label="close">
                <X size={18} />
              </button>
            </div>
            <NavList onNavigate={() => setMore(false)} />
            {count}
          </div>
        </div>
      )}
      <Tutorial open={!!onboarding?.show_tutorial && !tutorialClosed} onClose={() => setTutorialClosed(true)} />
      <JobDrawer rail={rail} open={jobsOpen} onClose={() => setJobsOpen(false)} />
      <Toasts rail={rail} />
    </div>
  );
}
