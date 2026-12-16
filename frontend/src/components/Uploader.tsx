import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FolderOpen, ImagePlus, Upload } from "lucide-react";
import { filesFromDrop, filesFromInput, isImageName, isVideoName, uploadFiles, uploadPhotoArchives, type PickedFile, type UploadProgress } from "../lib/upload";
import { toast } from "../lib/toast";
import { fmtBytes } from "../lib/format";
import { IS_WEB } from "../api/client";

/** iPhone / iPad: no folder picking (webkitdirectory) in Safari. */
const IOS = typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

function mergePicked(current: PickedFile[], files: PickedFile[]): PickedFile[] {
  const seen = new Set(current.map((p) => `${p.path}:${p.file.size}:${p.file.lastModified}`));
  const merged = [...current];
  for (const file of files) {
    const key = `${file.path}:${file.file.size}:${file.file.lastModified}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(file);
    }
  }
  return merged;
}

export default function Uploader() {
  const qc = useQueryClient();
  const [drag, setDrag] = useState(false);
  const [picked, setPicked] = useState<PickedFile[]>([]);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dirInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const selectionActions = useRef<HTMLDivElement>(null);

  const images = picked.filter((p) => isImageName(p.path));
  const videos = picked.filter((p) => isVideoName(p.path)).length;
  const other = picked.length - images.length - videos;
  const bytes = images.reduce((a, p) => a + p.file.size, 0);
  const busy = progress != null && progress.phase !== "done" && progress.phase !== "error";

  const add = (files: PickedFile[]) => {
    if (files.length > 0) setPicked((prev) => mergePicked(prev, files));
  };

  const start = async (selectedImages: PickedFile[] = images) => {
    if (selectedImages.length === 0) return;
    setProgress({
      sent: 0,
      total: selectedImages.length,
      bytesSent: 0,
      bytesTotal: selectedImages.reduce((sum, image) => sum + image.file.size, 0),
      phase: "staging",
    });
    try {
      let warning: string | undefined;
      const r = await uploadFiles(selectedImages, (p) => {
        warning = p.error;
        setProgress(p);
      });
      if (warning) toast.error(warning);
      else toast.success(`${selectedImages.length} files uploaded, importing (job #${r.job.id})`);
      setPicked([]);
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["imports"] });
      setTimeout(() => setProgress(null), 1500);
    } catch (e) {
      const error = (e as Error).message;
      toast.error(error);
      setProgress((current) => current ? { ...current, phase: "error", error } : null);
    }
  };

  const startPhotoArchives = async (archives: File[]) => {
    if (!archives.length) return;
    setProgress({ sent: 0, total: archives.length, bytesSent: 0, bytesTotal: archives.reduce((sum, archive) => sum + archive.size, 0), phase: "scanning" });
    try {
      let warning: string | undefined;
      const r = await uploadPhotoArchives(archives, (p) => {
        warning = p.error;
        setProgress(p);
      });
      if (warning) toast.error(warning);
      else toast.success(`${r.photos} photos queued for import (job #${r.job.id})`);
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["imports"] });
      setTimeout(() => setProgress(null), 1500);
    } catch (e) {
      const error = (e as Error).message;
      toast.error(error);
      setProgress({ sent: 0, total: archives.length, bytesSent: 0, bytesTotal: 0, phase: "error", error });
    }
  };

  return (
    <div className="card p-4">
      <div className="mb-3 flex items-center gap-2">
        <Upload size={16} className="text-accent" />
        <h2 className="font-medium">{IS_WEB ? "Add photos" : "Upload from this browser"}</h2>
        <span className="text-xs text-muted">
          {IS_WEB ? "JPG · PNG · HEIC · WEBP · photos stay on this device" : "JPG · PNG · HEIC · WEBP · big batches resume if the connection drops"}
        </span>
      </div>
      <div
        className={`flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-4 py-8 text-center transition-colors ${
          drag ? "border-accent bg-accent/5" : "border-border"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={async (e) => {
          e.preventDefault();
          setDrag(false);
          add(await filesFromDrop(e.dataTransfer));
        }}
      >
        <ImagePlus size={28} className="text-muted" />
        <div className="text-sm">
          {IS_WEB && IOS ? "Pick photos from your library or Files" : "Drop photos or folders here, or pick from your camera roll"}
        </div>
        {IS_WEB && IOS && <div className="text-xs text-muted">Select many photos at once (tap and drag across thumbnails); confirming the selection starts importing.</div>}
        <div className="flex flex-wrap justify-center gap-2">
          <button className={`btn btn-sm min-h-11 md:min-h-0 ${IS_WEB ? "btn-primary" : ""}`} onClick={() => fileInput.current?.click()} disabled={busy}>
            {IS_WEB ? "Choose photos" : "Choose files"}
          </button>
          {!(IS_WEB && IOS) && (
            <button className="btn btn-sm min-h-11 md:min-h-0" onClick={() => dirInput.current?.click()} disabled={busy}>
              <FolderOpen size={14} /> Choose folder
            </button>
          )}
          {IS_WEB && (
            <>
              <button className="btn btn-sm min-h-11" onClick={() => zipInput.current?.click()} disabled={busy}>
                Choose photo ZIP
              </button>
              <input
                ref={zipInput}
                type="file"
                accept=".zip,application/zip,application/x-zip-compressed"
                multiple
                className="hidden"
                onChange={(e) => {
                  const archives = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  void startPhotoArchives(archives);
                }}
              />
            </>
          )}
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          accept={IS_WEB ? "image/*" : "image/*,.heic,.heif"}
          className="hidden"
          onChange={(e) => {
            const files = filesFromInput(e.target.files);
            e.target.value = "";
            if (files.length === 0) return;
            const nextPicked = mergePicked(picked, files);
            setPicked(nextPicked);
            const imageCount = files.filter((file) => isImageName(file.path)).length;
            if (imageCount > 0) {
              if (IS_WEB && IOS) {
                toast.info(`${imageCount} photo${imageCount === 1 ? "" : "s"} selected. Importing now; keep this page open.`);
                void start(nextPicked.filter((file) => isImageName(file.path)));
              } else {
                toast.info(`${imageCount} photo${imageCount === 1 ? "" : "s"} selected. Tap Import below to start.`);
              }
            } else toast.info("No supported photos found in that selection.");
            window.requestAnimationFrame(() => selectionActions.current?.scrollIntoView({ behavior: "smooth", block: "center" }));
          }}
        />
        <input
          ref={dirInput}
          type="file"
          multiple
          className="hidden"
          // @ts-expect-error non-standard attribute supported by all major browsers
          webkitdirectory=""
          onChange={(e) => {
            add(filesFromInput(e.target.files));
            e.target.value = "";
          }}
        />
      </div>
      {picked.length > 0 && (
        <div ref={selectionActions} className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <span role="status" aria-live="polite">
            <b>{images.length}</b> images selected ({fmtBytes(bytes)})
          </span>
          {videos > 0 && <span className="text-muted">{videos} videos skipped</span>}
          {other > 0 && <span className="text-muted">{other} other files skipped</span>}
          {(!(IS_WEB && IOS) || progress?.phase === "error") && (
            <button className="btn btn-primary ml-auto min-h-11 md:min-h-0" disabled={images.length === 0 || busy} onClick={() => void start()}>
              <Upload size={14} /> {IS_WEB ? (progress?.phase === "error" ? "Retry import" : "Import") : "Upload"} {images.length} images
            </button>
          )}
          {(!(IS_WEB && IOS) || progress?.phase === "error" || images.length === 0) && (
            <button className="btn btn-ghost min-h-11 md:min-h-0" disabled={busy} onClick={() => setPicked([])}>
              clear
            </button>
          )}
        </div>
      )}
      {progress && (
        <div className="mt-3">
          <div className="mb-1 flex justify-between text-xs text-muted">
            <span>
              {progress.phase === "scanning" && `Checking ${progress.total} ZIP${progress.total === 1 ? "" : "s"}…`}
              {progress.phase === "staging" && `${IS_WEB ? "Adding" : "Uploading"} ${progress.sent}/${progress.total} files`}
              {progress.phase === "committing" && "Starting import…"}
              {progress.phase === "done" && (progress.error ? <span className="text-warn">{progress.error}</span> : IS_WEB ? "Added. Import running in the background (keep this page open)." : "Uploaded. Import running in the background.")}
              {progress.phase === "error" && <span className="text-danger">{progress.error}</span>}
            </span>
            <span className="tabular-nums">{progress.bytesTotal > 0 ? `${Math.round((progress.bytesSent / progress.bytesTotal) * 100)}%` : ""}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded bg-border">
            <div
              className={`h-full ${progress.phase === "error" ? "bg-danger" : "bg-accent-2"}`}
              style={{ width: `${progress.bytesTotal > 0 ? (progress.bytesSent / progress.bytesTotal) * 100 : 0}%` }}
            />
          </div>
        </div>
      )}
      {IS_WEB && (
        <>
          <p className="mt-2 text-xs text-muted">
            iCloud Photos: {IOS ? "confirming a photo selection starts importing automatically; keep the app open. " : "choose multiple photos, then tap Import below to start. "}
            For Shared Albums, save photos to your library first; album links cannot be imported directly. Imported photos stay in this browser.
          </p>
          <details className="mt-1 text-xs text-muted">
            <summary className="flex min-h-11 cursor-pointer items-center">How to make a ZIP from an iPhone album</summary>
            <ol className="list-decimal space-y-1 pl-5">
              <li>In Photos, open the album, tap Select, then drag across thumbnails to select many photos at once.</li>
              <li>Use Share → Save to Files. In Files, select those photos, tap More → Compress.</li>
              <li>Choose the resulting ZIP with “Choose photo ZIP” above. Shared Album items must first be saved to Photos.</li>
            </ol>
          </details>
        </>
      )}

    </div>
  );
}
