import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { ConfirmButton } from "./ui";
import { toast } from "../lib/toast";

export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

/** Delete the browser's cached app and model files and the service worker, then reload so the
 *  newest version loads. Photos, settings and stats are untouched (they live in the database). */
export async function clearAppCache(): Promise<number> {
  let n = 0;
  if (typeof caches !== "undefined") {
    for (const k of await caches.keys()) if (await caches.delete(k)) n++;
  }
  if ("serviceWorker" in navigator) {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  }
  return n;
}

export default function AppVersion() {
  const [busy, setBusy] = useState(false);
  return (
    <footer className="flex flex-col items-center gap-2 pb-4 pt-2 text-center text-xs text-muted">
      <ConfirmButton
        className="btn btn-sm"
        confirmText="Clear cache and reload?"
        disabled={busy}
        onConfirm={() => {
          setBusy(true);
          clearAppCache()
            .then(() => {
              const u = new URL(window.location.href);
              u.searchParams.set("_r", String(Date.now()));
              window.location.replace(u.toString());
            })
            .catch((e: Error) => {
              setBusy(false);
              toast.error(`Could not clear the cache: ${e.message}`);
            });
        }}
      >
        <RefreshCw size={14} /> Clear cache
      </ConfirmButton>
      <span>Clears cached app files and models and reloads the newest version. Your photos and settings stay.</span>
      <span className="font-mono">PhysiqueLapse v{APP_VERSION}</span>
    </footer>
  );
}
