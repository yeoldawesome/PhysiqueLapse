import { useSyncExternalStore } from "react";

/** Phone menu placement: "auto" uses the right-side rail when the phone keeps a strip of the
 *  screen beside the app (status column on the right), "right" always, "bottom" never. */
export type MenuSide = "auto" | "right" | "bottom";
const KEY = "pl-menu-side";
const listeners = new Set<() => void>();

export function getMenuSide(): MenuSide {
  const v = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
  return v === "right" || v === "bottom" ? v : "auto";
}

export function setMenuSide(v: MenuSide): void {
  localStorage.setItem(KEY, v);
  listeners.forEach((l) => l());
}

/** The screen is wider than the app's window by a side strip (the system shows its status there). */
function hasSideStrip(): boolean {
  if (typeof window === "undefined") return false;
  // iOS keeps screen.width at the portrait width, so a landscape window never counts
  return window.innerWidth < 768 && window.screen.width - window.innerWidth >= 40;
}

function snapshot(): boolean {
  if (typeof window === "undefined" || window.innerWidth >= 768) return false;
  const side = getMenuSide();
  return side === "right" || (side === "auto" && hasSideStrip());
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  window.addEventListener("resize", cb);
  window.addEventListener("orientationchange", cb);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("resize", cb);
    window.removeEventListener("orientationchange", cb);
  };
}

/** True when the phone menu and job progress go in a rail on the right instead of the bottom bar. */
export function useSideRail(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

export function useMenuSide(): MenuSide {
  return useSyncExternalStore(subscribe, getMenuSide, () => "auto");
}
