import { Check, RotateCcw } from "lucide-react";
import { useJobs } from "../api/queries";

/** Circular progress for the running jobs (like the phone's battery ring). Tap: job list. */
export default function JobRing({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { data: jobs = [] } = useJobs();
  const active = jobs.filter((j) => j.status === "queued" || j.status === "running");
  const running = active.find((j) => j.status === "running") ?? active[0];
  const failed = !active.length && jobs.find((j) => j.status === "failed" && j.finished_at && Date.now() - new Date(j.finished_at).getTime() < 3_600_000);
  const frac = running && running.total > 0 ? Math.min(1, running.done / running.total) : running ? 0 : 1;
  const pct = Math.round(frac * 100);
  const r = 20;
  const c = 2 * Math.PI * r;
  const color = failed ? "var(--color-danger)" : active.length ? "var(--color-accent)" : "var(--color-ok)";
  const label = running ? `${running.title}: ${running.total > 0 ? `${running.done}/${running.total}` : "working"}${active.length > 1 ? ` (+${active.length - 1} queued)` : ""}` : failed ? `${failed.title} failed: tap to see and run again` : "No jobs running";
  return (
    <button
      className={`relative flex h-14 w-14 shrink-0 items-center justify-center rounded-full ${open ? "bg-panel-2" : ""}`}
      onClick={onToggle}
      title={label}
      aria-label={label}
      aria-expanded={open}
    >
      <svg viewBox="0 0 48 48" className="absolute inset-0 h-full w-full -rotate-90">
        <circle cx="24" cy="24" r={r} fill="none" stroke="var(--color-border)" strokeWidth="4" />
        <circle
          cx="24"
          cy="24"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - (failed ? 1 : frac))}
          className={`transition-[stroke-dashoffset] duration-500 ${running && running.total === 0 ? "animate-pulse" : ""}`}
        />
      </svg>
      <span className="relative flex flex-col items-center leading-none">
        {failed ? (
          <RotateCcw size={16} className="text-danger" />
        ) : running ? (
          <>
            <span className="text-[13px] font-semibold tabular-nums">{running.total > 0 ? pct : "…"}</span>
            {active.length > 1 && <span className="mt-0.5 text-[9px] text-muted">+{active.length - 1}</span>}
          </>
        ) : (
          <Check size={16} className="text-ok" />
        )}
      </span>
    </button>
  );
}
