import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Desktop (default): Vite on 5173 proxies /api to the FastAPI server on 8000; `vite build`
// writes frontend/dist, which FastAPI serves itself.
//
// Web (`vite build --mode web`, GitHub Pages): no server at all. Everything runs in the browser
// (src/web/), the app lives under /PhysiqueLapse/ (override with PL_BASE), output in dist-web/.
/**
 * Web build, after writing dist-web/: stamp the service worker with a hash of this build (so
 * each deploy installs a new worker and cache) and of the model files (their cache only changes
 * when they do), and add what GitHub Pages needs: 404.html (= index.html, so deep links like
 * /PhysiqueLapse/library load the app) and .nojekyll.
 */
function webFinish(outDir: string): Plugin {
  const walk = (dir: string, out: string[] = []): string[] => {
    if (!existsSync(dir)) return out;
    for (const f of readdirSync(dir).sort()) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p, out);
      else out.push(p);
    }
    return out;
  };
  return {
    name: "pl-web-finish",
    apply: "build",
    closeBundle() {
      const index = join(outDir, "index.html");
      const sw = join(outDir, "sw.js");
      if (!existsSync(index) || !existsSync(sw)) return;
      const build = createHash("sha256");
      for (const f of [index, ...walk(join(outDir, "assets"))]) build.update(f.slice(outDir.length)).update(readFileSync(f));
      const assets = createHash("sha256");
      for (const d of ["models", "mediapipe", "ort"]) for (const f of walk(join(outDir, d))) assets.update(f.slice(outDir.length)).update(readFileSync(f));
      const text = readFileSync(sw, "utf8")
        .replace(/__PL_BUILD__/g, build.digest("hex").slice(0, 12))
        .replace(/__PL_ASSETS__/g, assets.digest("hex").slice(0, 12));
      writeFileSync(sw, text);
      copyFileSync(index, join(outDir, "404.html"));
      writeFileSync(join(outDir, ".nojekyll"), "");
    },
  };
}

/** "0.1.1 · a1b2c3d · 2026-12-17": package version, commit, build date (shown at the bottom of Settings). */
function appVersion(): string {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8")) as { version?: string };
  let sha = (process.env.GITHUB_SHA ?? "").slice(0, 7);
  if (!sha) {
    try {
      sha = execSync("git rev-parse --short=7 HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
      sha = "dev";
    }
  }
  return `${pkg.version ?? "0.0.0"} · ${sha} · ${new Date().toISOString().slice(0, 10)}`;
}

export default defineConfig(({ mode }) => {
  const web = mode === "web";
  const version = { __APP_VERSION__: JSON.stringify(appVersion()) };
  // PL_OUT_DIR / PL_PORT: build and preview a second copy side by side (benchmarks); default dist-web
  const webOut = process.env.PL_OUT_DIR || "dist-web";
  return {
    base: web ? process.env.PL_BASE || "/PhysiqueLapse/" : "/",
    plugins: [react(), tailwindcss(), ...(web ? [webFinish(fileURLToPath(new URL(`./${webOut}`, import.meta.url)))] : [])],
    define: web ? { "import.meta.env.VITE_TARGET": JSON.stringify("web"), ...version } : version,
    optimizeDeps: { exclude: ["onnxruntime-web"] },
    server: {
      host: "127.0.0.1",
      port: web ? 5174 : 5173,
      strictPort: true,
      proxy: web ? undefined : { "/api": { target: "http://127.0.0.1:8000", changeOrigin: false } },
    },
    preview: { host: "127.0.0.1", port: Number(process.env.PL_PORT) || 4174, strictPort: true },
    build: {
      outDir: web ? webOut : "dist",
      emptyOutDir: true,
      sourcemap: false,
      chunkSizeWarningLimit: 4000,
    },
  };
});
