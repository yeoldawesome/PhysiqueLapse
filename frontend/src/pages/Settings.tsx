import { useEffect, useRef, useState } from "react";
import { Download, Plus, Trash2, Upload } from "lucide-react";
import { useCategories, useCategoryMutations, useSaveSettings, useSettings, useSystem } from "../api/queries";
import type { Category, Settings as S, SystemInfo } from "../api/types";
import { ConfirmButton, Field, PageHeader, Spinner, Toggle } from "../components/ui";
import { fmtBytes } from "../lib/format";
import { IS_WEB, api, get, post } from "../api/client";
import type { Job } from "../api/types";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "../lib/toast";
import AppVersion from "../components/AppVersion";
import { setMenuSide, useMenuSide, type MenuSide } from "../lib/layout";
import { mergeGroup } from "../api/grouping";

interface GpuTest {
  ok: boolean;
  device: string;
  on_gpu: boolean;
  wanted: "GPU" | "CPU";
  gpu_names?: string[];
  load_s?: number;
  ms_per_image?: number;
  error: string | null;
  fell_back?: boolean;
}

/** Settings → GPU: the image model is really run once on test pictures (automatically the first
 * time this page opens in a run of the app), so this says where it works, not where it might. */
function Acceleration({ video }: { video?: string }) {
  const [test, setTest] = useState<GpuTest | null>(null);
  const [running, setRunning] = useState(false);
  const run = async (force: boolean) => {
    setRunning(true);
    try {
      setTest((await post<{ image_model: GpuTest }>(`/system/gpu-test${force ? "?force=true" : ""}`)).image_model);
    } catch (e) {
      setTest({ ok: false, device: "unknown", on_gpu: false, wanted: "CPU", error: (e as Error).message });
    } finally {
      setRunning(false);
    }
  };
  useEffect(() => {
    void run(false); // returns the cached result instantly after the first test
  }, []);
  const gpuVideo = video && video !== "libx264";
  const t = test;
  return (
    <>
      <h3 className="mb-1 mt-4 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        GPU acceleration
        <button className="btn btn-ghost btn-sm normal-case tracking-normal" disabled={running} onClick={() => void run(true)}>
          {running ? <Spinner size={12} /> : null} Test again
        </button>
      </h3>
      <div className="space-y-1.5 text-sm">
        <div className="flex gap-2">
          <span className="w-28 shrink-0 text-muted">Image model</span>
          {running && !t ? (
            <span className="flex items-center gap-1.5 text-muted">
              <Spinner size={12} /> testing on test pictures…
            </span>
          ) : !t ? null : t.ok ? (
            <span>
              <span className="text-ok">✓ works</span> on {t.on_gpu ? <b>{t.device}</b> : "the CPU"}
              {t.ms_per_image != null && <span className="text-muted"> · {t.ms_per_image} ms per photo</span>}
              {t.on_gpu && t.gpu_names && t.gpu_names.length > 0 && (
                <span className="block text-xs text-muted">
                  {t.gpu_names.length > 1 ? `uses the high-performance graphics card of: ${t.gpu_names.join(", ")}` : t.gpu_names[0]}
                </span>
              )}
              {t.fell_back && <span className="block text-xs text-warn">The GPU didn't work, so it runs on the CPU (reason in the log).</span>}
            </span>
          ) : (
            <span className="text-danger">✗ {t.error}</span>
          )}
        </div>
        <div className="flex gap-2">
          <span className="w-28 shrink-0 text-muted">Video export</span>
          {video ? (
            <span>
              <span className="text-ok">✓ works</span> on {gpuVideo ? <b>the GPU ({video})</b> : "the CPU (libx264)"}
              <span className="block text-xs text-muted">tested with a short encode when the app started</span>
            </span>
          ) : (
            <span className="text-muted">not checked yet</span>
          )}
        </div>
        <div className="flex gap-2">
          <span className="w-28 shrink-0 text-muted">Pose model</span>
          <span>
            CPU <span className="text-muted">(MediaPipe has no GPU support on Windows)</span>
          </span>
        </div>
      </div>
    </>
  );
}

interface BackupInfo {
  backup: { size: number; created_at: string; url: string; filename: string } | null;
  usage: number;
  quota: number;
  persisted: boolean;
  photos: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const IOS = typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

type BrowserSystemInfo = SystemInfo & { quota_mb?: number; persisted?: boolean };

const WEB_MODEL_LABELS: Record<string, string> = {
  pose_lite: "Pose (lite)",
  pose_full: "Pose (full)",
  pose_heavy: "Pose (heavy)",
  face_detector: "Face detector",
  face_recognizer: "Face recognizer",
  clip: "Image model (CLIP)",
};

/** Poll a job until it ends; reports its progress. */
async function waitForJob(id: number, onProgress: (j: Job) => void): Promise<Job> {
  for (;;) {
    const j = await get<Job>(`/jobs/${id}`);
    onProgress(j);
    if (j.status !== "queued" && j.status !== "running") return j;
    await sleep(700);
  }
}

/** Settings → Backup & restore (web app only): the library lives in this browser, so it can be saved to a file and restored. */
function BackupRestore() {
  const [info, setInfo] = useState<BackupInfo | null>(null);
  const [busy, setBusy] = useState<null | "backup" | "restore" | "prepare" | "persist">(null);
  const [status, setStatus] = useState("");
  const [ready, setReady] = useState<{ url: string; name: string; size: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const load = () => get<BackupInfo>("/backup/info").then(setInfo).catch(() => undefined);
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => () => (ready ? URL.revokeObjectURL(ready.url) : undefined), [ready]);

  const progress = (j: Job) => setStatus(j.total ? `${j.message} (${Math.round((j.done / j.total) * 100)}%)` : j.message);

  /** Fetch the finished backup from the in-page server and offer it as a real link (iOS needs a tap on it). */
  const prepare = async () => {
    const { handle } = await import("../web/router");
    const r = await handle("GET", "/backup/download");
    if (r.status !== 200 || !(r.body instanceof Blob)) throw new Error("no backup yet");
    const name = /filename="([^"]+)"/.exec(r.headers["content-disposition"] ?? "")?.[1] ?? "physiquelapse-backup.zip";
    setReady({ url: URL.createObjectURL(r.body), name, size: r.body.size });
  };

  const backup = async () => {
    setBusy("backup");
    setReady(null);
    try {
      const job = await post<Job>("/backup/export");
      const j = await waitForJob(job.id, progress);
      if (j.status !== "done") throw new Error(j.error ?? j.message);
      setStatus(j.message);
      await prepare();
      void load();
    } catch (e) {
      toast.error((e as Error).message);
      setStatus("");
    } finally {
      setBusy(null);
    }
  };

  const protectStorage = async () => {
    setBusy("persist");
    try {
      const result = await post<{ persisted: boolean }>("/system/storage/persist");
      await load();
      setStatus(result.persisted
        ? "This browser marked the library for persistent storage. Keep a backup anyway."
        : "The browser did not grant persistent storage. Add the app to your Home Screen and keep a backup in Files.");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const prepareLast = async () => {
    setBusy("prepare");
    try {
      await prepare();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const restore = async (file: File) => {
    const ok = window.confirm(
      `Restore "${file.name}"?\n\nThis replaces everything in this browser's library (${info?.photos ?? 0} photos) with the backup. It can't be undone.`,
    );
    if (!ok) return;
    setBusy("restore");
    setReady(null);
    try {
      const job = await api<Job>("/backup/import", { method: "POST", body: file, params: { confirm: "REPLACE" } });
      const j = await waitForJob(job.id, progress);
      if (j.status !== "done") throw new Error(j.error ?? j.message);
      toast.success(j.message);
      setStatus(`${j.message}. Reloading…`);
      setTimeout(() => window.location.reload(), 1500);
    } catch (e) {
      toast.error((e as Error).message);
      setStatus("");
      setBusy(null);
    }
  };

  const used = info?.usage ?? 0;
  const quota = info?.quota ?? 0;
  return (
    <section className="card p-4">
      <h2 className="mb-1 font-medium">Backup & restore</h2>
      <p className="mb-3 text-sm text-muted">
        Imported photos and settings stay in this browser, so you should not need to reselect them after importing. They are not synced to other
        devices. Save a backup to Files or iCloud Drive to protect or move your library.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-primary min-h-11 md:min-h-0" disabled={busy !== null} onClick={() => void backup()}>
          {busy === "backup" ? <Spinner size={14} /> : <Download size={14} />} Make a backup
        </button>
        {ready ? (
          <a className="btn min-h-11 md:min-h-0" href={ready.url} download={ready.name}>
            <Download size={14} /> Save {ready.name} ({fmtBytes(ready.size)})
          </a>
        ) : (
          info?.backup && (
            <button className="btn min-h-11 md:min-h-0" disabled={busy !== null} onClick={() => void prepareLast()}>
              {busy === "prepare" ? <Spinner size={14} /> : <Download size={14} />} Last backup ({info.backup.created_at.slice(0, 10)}, {fmtBytes(info.backup.size)})
            </button>
          )
        )}
        <button className="btn min-h-11 md:min-h-0" disabled={busy !== null} onClick={() => fileRef.current?.click()}>
          {busy === "restore" ? <Spinner size={14} /> : <Upload size={14} />} Restore from backup…
        </button>
        {info && !info.persisted && (
          <button className="btn min-h-11 md:min-h-0" disabled={busy !== null} onClick={() => void protectStorage()}>
            {busy === "persist" ? <Spinner size={14} /> : null} Protect browser storage
          </button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip,application/x-zip-compressed"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void restore(f);
          }}
        />
      </div>
      {status && <div className="mt-2 text-xs text-muted">{status}</div>}
      {ready && IOS && <div className="mt-1 text-xs text-muted">Tap the Save button, then choose “Download”; the file goes to Files → Downloads.</div>}
      <div className="mt-4 text-sm">
        <span className="text-muted">Storage used:</span> {fmtBytes(used)}
        {quota > 0 && (
          <>
            {" "}
            of {fmtBytes(quota)} available to this site
            <div className="mt-1 h-1.5 max-w-md overflow-hidden rounded bg-border">
              <div className="h-full bg-accent-2" style={{ width: `${Math.min(100, (used / quota) * 100)}%` }} />
            </div>
          </>
        )}
        <div className="mt-1 text-xs text-muted">
          {info?.persisted
            ? "Persistent storage is enabled for this browser, but clearing site data can still delete your library."
            : "The browser may clear this data when space runs low; request protection and keep a backup."}
        </div>
      </div>
      <p className="mt-3 rounded-md border border-warn/40 bg-warn/5 p-2 text-xs">
        On iPhone and iPad, Safari can delete the data of websites you haven't opened for a while unless the app is added to the Home Screen
        (Share → Add to Home Screen). Add it there, open it from the icon, and keep a recent backup.
      </p>
    </section>
  );
}

/** Settings → Danger zone: delete every photo, after typing DELETE to confirm. */
function DeleteAllPhotos({ count }: { count: number }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await post<Job>("/photos/delete-all", { confirm: "DELETE" });
      toast.info(`Deleting ${count} photos. Progress is in the job panel.`);
      qc.invalidateQueries({ queryKey: ["jobs"] });
      setOpen(false);
      setTyped("");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card border-danger/40 p-4">
      <h2 className="font-medium text-danger">Danger zone</h2>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 text-sm">
          <div className="font-medium">Delete all photos</div>
          <div className="text-muted">
            {IS_WEB
              ? `Removes all ${count} photos from this browser, with their alignments, landmarks and close-ups. The photos on your phone or computer are never touched. Group names, measurements and settings are kept.`
              : `Removes all ${count} photos from the library, with their alignments, landmarks and close-ups. Your original files elsewhere are never touched; the library's copies go to the trash folder. Group names, measurements and settings are kept.`}
          </div>
        </div>
        {!open && (
          <button className="btn btn-danger" disabled={count === 0} onClick={() => setOpen(true)}>
            <Trash2 size={14} /> Delete all photos
          </button>
        )}
      </div>
      {open && (
        <div className="mt-3 space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm">
          <p>
            This deletes <b>all {count} photos</b> from PhysiqueLapse. It can't be undone in the app. Type <b>DELETE</b> to confirm.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input className="input w-40" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="DELETE" autoFocus />
            <button className="btn btn-danger" disabled={typed !== "DELETE" || busy} onClick={run}>
              {busy ? <Spinner size={14} /> : <Trash2 size={14} />} Delete {count} photos
            </button>
            <button
              className="btn btn-ghost"
              onClick={() => {
                setOpen(false);
                setTyped("");
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function useCategoryEditor(c: Category, categories: Category[]) {
  const { update, remove } = useCategoryMutations();
  const qc = useQueryClient();
  const [name, setName] = useState(c.name);
  const mergeTargets = categories.filter((category) => category.id !== c.id && category.rule_key !== "other");
  const [mergeInto, setMergeInto] = useState<number | "">(mergeTargets[0]?.id ?? "");
  const [merging, setMerging] = useState(false);
  useEffect(() => setName(c.name), [c.name]);
  useEffect(() => {
    const hasTarget = categories.some((category) => category.id === mergeInto && category.id !== c.id && category.rule_key !== "other");
    if (!hasTarget) setMergeInto(categories.find((category) => category.id !== c.id && category.rule_key !== "other")?.id ?? "");
  }, [c.id, categories, mergeInto]);
  const u = (body: Partial<Category>) => update.mutate({ id: c.id, body });
  const merge = async () => {
    if (mergeInto === "") return;
    setMerging(true);
    try {
      const result = await mergeGroup(c.id, mergeInto);
      toast.info(`Merged ${result.moved} photos. Alignment is queued.`);
      qc.invalidateQueries({ queryKey: ["categories"] });
      qc.invalidateQueries({ queryKey: ["photos"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      qc.invalidateQueries({ queryKey: ["jobs"] });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setMerging(false);
    }
  };
  return { remove, name, setName, mergeTargets, mergeInto, setMergeInto, merging, u, merge };
}

function CategoryRow({ c, categories }: { c: Category; categories: Category[] }) {
  const { remove, name, setName, mergeTargets, mergeInto, setMergeInto, merging, u, merge } = useCategoryEditor(c, categories);
  return (
    <tr className="border-t border-border/60">
      <td className="px-3 py-2">
        <input className="input w-full" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name !== c.name && u({ name })} />
        <div className="mt-0.5 text-[11px] text-muted">
          {c.photo_count} photos
        </div>
      </td>
      <td className="px-3 py-2">
        <select className="select" value={c.align_method} onChange={(e) => u({ align_method: e.target.value as Category["align_method"] })}>
          <option value="joints">joints (arms too)</option>
          <option value="body">body (torso + head)</option>
          <option value="head">pin head</option>
        </select>
      </td>
      <td className="px-3 py-2">
        <select className="select" value={c.anchor_mode} onChange={(e) => u({ anchor_mode: e.target.value as Category["anchor_mode"] })}>
          <option value="auto">auto</option>
          <option value="face">face</option>
          <option value="ears">ears</option>
        </select>
      </td>
      <td className="px-3 py-2">
        <select className="select" value={c.scale_basis} onChange={(e) => u({ scale_basis: e.target.value as Category["scale_basis"] })}>
          <option value="torso">torso</option>
          <option value="nose_hip">nose–hip</option>
          <option value="head">head</option>
        </select>
      </td>
      <td className="px-3 py-2">
        <select className="select" value={c.rotation_basis} onChange={(e) => u({ rotation_basis: e.target.value as Category["rotation_basis"] })}>
          <option value="torso">torso</option>
          <option value="shoulders">shoulders</option>
          <option value="eyes">eyes</option>
          <option value="none">none</option>
        </select>
      </td>
      <td className="px-3 py-2">
        <input
          type="number"
          step="0.05"
          min="0.25"
          max="4"
          className="input w-20"
          defaultValue={c.framing_zoom}
          onBlur={(e) => Number(e.target.value) !== c.framing_zoom && u({ framing_zoom: Number(e.target.value) })}
        />
      </td>
      <td className="px-3 py-2">
        <Toggle checked={c.normalize_facing} onChange={(v) => u({ normalize_facing: v })} />
      </td>
      <td className="px-3 py-2 text-right">
        {c.rule_key !== "other" && (
          <ConfirmButton className="btn btn-sm btn-danger" confirmText="Delete?" onConfirm={() => remove.mutate(c.id)} title="photos move to Other">
            <Trash2 size={13} />
          </ConfirmButton>
        )}
      </td>
      <td className="px-3 py-2">
        <div className="flex items-center gap-1">
          <select
            className="select min-w-0"
            aria-label={`Merge ${c.name} into`}
            value={mergeInto}
            onChange={(e) => setMergeInto(e.target.value ? Number(e.target.value) : "")}
            disabled={mergeTargets.length === 0 || c.rule_key === "other"}
          >
            {mergeTargets.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
          <ConfirmButton
            className="btn btn-sm"
            confirmText="Merge?"
            disabled={merging || mergeTargets.length === 0 || c.rule_key === "other"}
            onConfirm={() => void merge()}
          >
            Merge
          </ConfirmButton>
        </div>
      </td>
    </tr>
  );
}

function CategoryMobileCard({ c, categories }: { c: Category; categories: Category[] }) {
  const { remove, name, setName, mergeTargets, mergeInto, setMergeInto, merging, u, merge } = useCategoryEditor(c, categories);
  return (
    <div className="rounded-md border border-border/70 p-3">
      <div className="flex items-start gap-2">
        <Field label="Name" className="min-w-0 flex-1">
          <input className="input min-h-11 w-full" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name !== c.name && u({ name })} />
        </Field>
        {c.rule_key !== "other" && (
          <ConfirmButton className="btn btn-sm btn-danger mt-6 min-h-11 min-w-11 justify-center" confirmText="Delete?" onConfirm={() => remove.mutate(c.id)} title="photos move to Other">
            <Trash2 size={13} />
          </ConfirmButton>
        )}
      </div>
      <div className="mt-1 text-[11px] text-muted">{c.photo_count} photos</div>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <Field label="Align by">
          <select className="select min-h-11 w-full" value={c.align_method} onChange={(e) => u({ align_method: e.target.value as Category["align_method"] })}>
            <option value="joints">joints (arms too)</option>
            <option value="body">body (torso + head)</option>
            <option value="head">pin head</option>
          </select>
        </Field>
        <Field label="Anchor">
          <select className="select min-h-11 w-full" value={c.anchor_mode} onChange={(e) => u({ anchor_mode: e.target.value as Category["anchor_mode"] })}>
            <option value="auto">auto</option>
            <option value="face">face</option>
            <option value="ears">ears</option>
          </select>
        </Field>
        <Field label="Scale by">
          <select className="select min-h-11 w-full" value={c.scale_basis} onChange={(e) => u({ scale_basis: e.target.value as Category["scale_basis"] })}>
            <option value="torso">torso</option>
            <option value="nose_hip">nose–hip</option>
            <option value="head">head</option>
          </select>
        </Field>
        <Field label="Level by">
          <select className="select min-h-11 w-full" value={c.rotation_basis} onChange={(e) => u({ rotation_basis: e.target.value as Category["rotation_basis"] })}>
            <option value="torso">torso</option>
            <option value="shoulders">shoulders</option>
            <option value="eyes">eyes</option>
            <option value="none">none</option>
          </select>
        </Field>
        <Field label="Zoom">
          <input
            type="number"
            step="0.05"
            min="0.25"
            max="4"
            className="input min-h-11 w-full"
            defaultValue={c.framing_zoom}
            onBlur={(e) => Number(e.target.value) !== c.framing_zoom && u({ framing_zoom: Number(e.target.value) })}
          />
        </Field>
        <Field label="Normalize facing">
          <Toggle className="min-h-11 min-w-11" checked={c.normalize_facing} onChange={(v) => u({ normalize_facing: v })} />
        </Field>
      </div>
      <div className="mt-3 flex gap-2 border-t border-border/60 pt-3">
        <select
          className="select min-h-11 min-w-0 flex-1"
          aria-label={`Merge ${c.name} into`}
          value={mergeInto}
          onChange={(e) => setMergeInto(e.target.value ? Number(e.target.value) : "")}
          disabled={mergeTargets.length === 0 || c.rule_key === "other"}
        >
          {mergeTargets.map((category) => (
            <option key={category.id} value={category.id}>
              {category.name}
            </option>
          ))}
        </select>
        <ConfirmButton
          className="btn btn-sm min-h-11"
          confirmText="Merge?"
          disabled={merging || mergeTargets.length === 0 || c.rule_key === "other"}
          onConfirm={() => void merge()}
        >
          Merge
        </ConfirmButton>
      </div>
    </div>
  );
}

function NumberField({ label, hint, value, onChange, step = 1, min, max }: { label: string; hint?: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number }) {
  return (
    <Field label={label} hint={hint}>
      <input type="number" className="input" step={step} min={min} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </Field>
  );
}

export default function Settings() {
  const { data: settings } = useSettings();
  const { data: system } = useSystem();
  const browserSystem = system as BrowserSystemInfo | undefined;
  const { data: cats = [] } = useCategories();
  const save = useSaveSettings();
  const { create } = useCategoryMutations();
  const [draft, setDraft] = useState<S | null>(null);
  const [newCat, setNewCat] = useState("");
  useEffect(() => {
    if (settings) setDraft(settings);
  }, [settings]);

  if (!draft || !settings) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted">
        <Spinner /> loading…
      </div>
    );
  }
  const set = <K extends keyof S>(k: K, v: S[K]) => setDraft({ ...draft, [k]: v });
  const changed = (Object.keys(draft) as (keyof S)[]).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(settings[k]));
  const patch = Object.fromEntries(changed.map((k) => [k, draft[k]])) as Partial<S>;

  return (
    <div>
      <PageHeader title="Settings">
        {changed.length > 0 && <span className="text-xs text-warn">{changed.length} unsaved</span>}
        <button className="btn min-h-11 md:min-h-0" disabled={changed.length === 0} onClick={() => setDraft(settings)}>
          Revert
        </button>
        <button className="btn btn-primary min-h-11 md:min-h-0" disabled={changed.length === 0 || save.isPending} onClick={() => save.mutate(patch)}>
          Save
        </button>
      </PageHeader>
      <div className="flex max-w-6xl flex-col gap-6 p-3 md:p-6">
        <section className="card p-4">
          <h2 className="mb-3 font-medium">Groups and alignment</h2>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  <th className="px-3 py-1 font-medium">Name</th>
                  <th className="px-3 py-1 font-medium" title="body fit: best overall match of head, shoulders and hips. pin head: the head lands exactly, the torso may drift">Align by</th>
                  <th className="px-3 py-1 font-medium" title="which head points anchor the alignment (pin head mode)">Anchor</th>
                  <th className="px-3 py-1 font-medium">Scale by</th>
                  <th className="px-3 py-1 font-medium">Level by</th>
                  <th className="px-3 py-1 font-medium">Zoom</th>
                  <th className="px-3 py-1 font-medium" title="auto-flip photos that face the other way than the reference">Normalize facing</th>
                  <th />
                  <th className="px-3 py-1 font-medium">Merge into</th>
                </tr>
              </thead>
              <tbody>
                {cats.map((c) => (
                  <CategoryRow key={c.id} c={c} categories={cats} />
                ))}
              </tbody>
            </table>
          </div>
          <div className="space-y-3 md:hidden">
            {cats.map((c) => (
              <CategoryMobileCard key={c.id} c={c} categories={cats} />
            ))}
          </div>
          <div className="mt-3 flex gap-2">
            <input
              className="input w-full md:w-64"
              placeholder="new group name"
              value={newCat}
              onChange={(e) => setNewCat(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newCat.trim()) create.mutate({ name: newCat.trim() }, { onSuccess: () => setNewCat("") });
              }}
            />
            <button className="btn" disabled={!newCat.trim()} onClick={() => create.mutate({ name: newCat.trim() }, { onSuccess: () => setNewCat("") })}>
              <Plus size={14} /> Add
            </button>
          </div>
        </section>

        <section className="card grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
          <h2 className="col-span-full font-medium">Alignment</h2>
          <NumberField label="Canvas width" value={draft.canvas_w} onChange={(v) => set("canvas_w", v)} min={256} max={4096} />
          <NumberField label="Canvas height" value={draft.canvas_h} onChange={(v) => set("canvas_h", v)} min={256} max={4096} />
          <NumberField
            label="Rotation clamp (°)"
            hint="Maximum rotation for both group matching and alignment."
            value={draft.rotation_clamp_deg}
            step={0.5}
            min={0}
            max={90}
            onChange={(v) => set("rotation_clamp_deg", v)}
          />
          {!IS_WEB && (
            <Field label="Background removal" hint="needs the optional rembg extra">
              <Toggle checked={draft.bg_removal} onChange={(v) => set("bg_removal", v)} />
            </Field>
          )}
        </section>

        <section className="card grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
          <h2 className="col-span-full font-medium">Pose detection and classification</h2>
          <Field label="Pose model">
            <select className="select" value={draft.pose_model} onChange={(e) => set("pose_model", e.target.value as S["pose_model"])}>
              <option value="heavy">heavy (best)</option>
              <option value="full">full</option>
              <option value="lite">lite (fast)</option>
            </select>
          </Field>
          <NumberField label="Detection input size (px)" value={draft.landmark_input_long_side} step={64} onChange={(v) => set("landmark_input_long_side", v)} />
          <Field label="Flip test-time augmentation" hint="about 2× slower, less jitter">
            <Toggle checked={draft.flip_tta} onChange={(v) => set("flip_tta", v)} />
          </Field>
          <NumberField label="Review below confidence" value={draft.review_confidence} step={0.05} onChange={(v) => set("review_confidence", v)} />
          <NumberField label="Examples averaged per pose" hint="how many of a pose's closest examples count when matching" value={draft.knn_k} onChange={(v) => set("knn_k", v)} min={1} />
          <NumberField label="Examples before matching" hint="with fewer, built-in rules are used" value={draft.knn_min_labels} onChange={(v) => set("knn_min_labels", v)} min={1} />
          <NumberField label="Poses with examples before matching" value={draft.knn_min_categories} onChange={(v) => set("knn_min_categories", v)} min={1} />
        </section>

        <section className="card grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
          <h2 className="col-span-full font-medium">Import and stats</h2>
          <Field label="Process uploads automatically" hint="landmarks, pose and alignment for newly uploaded photos">
            <Toggle checked={draft.auto_process_uploads ?? false} onChange={(v) => set("auto_process_uploads", v)} />
          </Field>
          {IS_WEB && (
            <Field label="Filter uploads for physique photos" hint="photos that don't look like physique shots go to the review queue instead of the library">
              <Toggle checked={draft.filter_uploads ?? true} onChange={(v) => set("filter_uploads", v)} />
            </Field>
          )}
          <Field label="Skip near-duplicates" hint="off: similar-looking shots are all kept; exact copies are always skipped">
            <Toggle checked={draft.skip_near_duplicates} onChange={(v) => set("skip_near_duplicates", v)} />
          </Field>
          <NumberField label="Near-duplicate distance" hint="perceptual-hash bits (0–64)" value={draft.phash_threshold} onChange={(v) => set("phash_threshold", v)} min={0} max={32} />
          <Field label="Weight units">
            <select className="select" value={draft.units} onChange={(e) => set("units", e.target.value as S["units"])}>
              <option value="lb">lb</option>
              <option value="kg">kg</option>
            </select>
          </Field>
          <NumberField label="Stats window (days)" value={draft.stats_window_days} onChange={(v) => set("stats_window_days", v)} />
          <Field label="Timezone" hint={`for Snapchat dates (stored in UTC); 'local' = this ${IS_WEB ? "device" : "computer"}`}>
            <input className="input" value={draft.timezone} onChange={(e) => set("timezone", e.target.value)} />
          </Field>
        </section>

        <section className="card grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
          <h2 className="col-span-full font-medium">Physique filter (Snapchat{IS_WEB ? " and uploads" : ""})</h2>
          <NumberField label="Auto-accept ≥" value={draft.filter_accept} step={0.05} onChange={(v) => set("filter_accept", v)} />
          <NumberField label="Auto-reject <" value={draft.filter_reject} step={0.05} onChange={(v) => set("filter_reject", v)} />
          <NumberField label="CLIP weight" value={draft.filter_clip_weight} step={0.05} onChange={(v) => set("filter_clip_weight", v)} />
          <NumberField label="Pose weight" value={draft.filter_pose_weight} step={0.05} onChange={(v) => set("filter_pose_weight", v)} />
          <Field label="Positive prompts (one per line)" className="col-span-2">
            <textarea className="input min-h-[120px] font-mono text-xs" value={draft.clip_positive_prompts.join("\n")} onChange={(e) => set("clip_positive_prompts", e.target.value.split("\n"))} />
          </Field>
          <Field label="Negative prompts (one per line)" className="col-span-2">
            <textarea className="input min-h-[120px] font-mono text-xs" value={draft.clip_negative_prompts.join("\n")} onChange={(e) => set("clip_negative_prompts", e.target.value.split("\n"))} />
          </Field>
        </section>

        {IS_WEB && <BackupRestore />}

        {system && IS_WEB && (
          <section className="card p-4 text-sm">
            <h2 className="mb-3 font-medium">System</h2>
            <div className="grid grid-cols-1 gap-x-8 gap-y-1 md:grid-cols-2">
              <div>
                <span className="text-muted">Library:</span> {system.data_dir}
              </div>
              <div>
                <span className="text-muted">Photos:</span> {system.photos}
              </div>
              <div>
                <span className="text-muted">Site storage estimate:</span> {fmtBytes(Math.round(system.data_size_mb * 1_000_000))} used
                {browserSystem?.quota_mb != null && browserSystem.quota_mb > 0 && (
                  <> · {fmtBytes(Math.round(browserSystem.quota_mb * 1_000_000))} quota</>
                )}
              </div>
              {system.acceleration &&
                Object.entries(system.acceleration).map(([k, v]) => (
                  <div key={k}>
                    <span className="text-muted">{k === "clip" ? "Image model" : k === "video" ? "Video export" : "Pose model"}:</span> {v}
                  </div>
                ))}
            </div>
            <h3 className="mb-1 mt-4 text-xs font-medium uppercase tracking-wide text-muted">Models</h3>
            <p className="text-xs text-muted">Assets ship with the web app and load when needed. Status checks whether each asset is available; no separate download action is needed.</p>
            <ul className="mt-2 space-y-0.5">
              {Object.entries(system.models).map(([k, m]) => (
                <li key={k} className="flex flex-wrap gap-x-2 text-xs">
                  <span className={m.present ? "text-ok" : "text-warn"}>{m.present ? "●" : "○"}</span>
                  <span className="w-32">{WEB_MODEL_LABELS[k] ?? m.name ?? k}</span>
                  <span className="text-muted">
                    {m.present ? "available" : "not detected"}
                    {m.bytes > 0 ? ` · ${fmtBytes(m.bytes)}` : m.name ? ` · ${m.name}` : ""}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-muted">
              Storage figures are browser estimates for this site and may include cached app/model files.{" "}
              {browserSystem?.persisted ? "The browser has granted persistent storage." : "The browser may clear this data when space runs low; keep a backup in Settings."}
            </p>
            <h3 className="mb-1 mt-4 text-xs font-medium uppercase tracking-wide text-muted">Versions</h3>
            <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted">
              {Object.entries(system.versions).map(([k, v]) => (
                <span key={k} className="break-all">
                  {k} {v ?? "–"}
                </span>
              ))}
            </div>
          </section>
        )}

        {system && !IS_WEB && (
          <section className="card p-4 text-sm">
            <h2 className="mb-3 font-medium">System</h2>
            <div className="grid grid-cols-1 gap-x-8 gap-y-1 md:grid-cols-2">
              <div>
                <span className="text-muted">Data folder:</span> <span className="font-mono text-xs">{system.data_dir}</span>
              </div>
              <div>
                <span className="text-muted">Data size:</span> {system.data_size_mb} MB · {system.disk_free_gb} GB free
              </div>
              <div>
                <span className="text-muted">Address:</span> {system.bind}
              </div>
              <div>
                <span className="text-muted">ffmpeg:</span> <span className="font-mono text-xs">{system.ffmpeg ?? "not found"}</span>
              </div>
            </div>
            <Acceleration video={system.acceleration?.video} />
            <h3 className="mb-1 mt-4 text-xs font-medium uppercase tracking-wide text-muted">Models</h3>
            <ul className="space-y-0.5">
              {Object.entries(system.models).map(([k, m]) => (
                <li key={k} className="flex gap-2 text-xs">
                  <span className={m.present ? "text-ok" : "text-warn"}>{m.present ? "●" : "○"}</span>
                  <span className="w-24">{k}</span>
                  <span className="text-muted">{m.present ? fmtBytes(m.bytes) : "not downloaded (run backend/scripts/download_models.py)"}</span>
                </li>
              ))}
            </ul>
            <h3 className="mb-1 mt-4 text-xs font-medium uppercase tracking-wide text-muted">Versions</h3>
            <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted">
              {Object.entries(system.versions).map(([k, v]) => (
                <span key={k}>
                  {k} {v ?? "–"}
                </span>
              ))}
            </div>
          </section>
        )}

        <MenuSideSetting />
        <DeleteAllPhotos count={system?.photos ?? 0} />
        <AppVersion />
      </div>
    </div>
  );
}

function MenuSideSetting() {
  const side = useMenuSide();
  const opts: [MenuSide, string][] = [
    ["auto", "Automatic"],
    ["right", "Right side"],
    ["bottom", "Bottom"],
  ];
  return (
    <section className="card p-4 md:hidden">
      <h2 className="mb-1 font-medium">Phone menu</h2>
      <p className="mb-2 text-xs text-muted">
        Right side: job progress as a ring (tap it for the job list) with the menu stacked below it. Automatic picks it on phones that show their status in a strip beside the app.
      </p>
      <div className="flex gap-1.5">
        {opts.map(([v, label]) => (
          <button key={v} className={`btn btn-sm flex-1 justify-center ${side === v ? "btn-primary" : ""}`} onClick={() => setMenuSide(v)}>
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}
