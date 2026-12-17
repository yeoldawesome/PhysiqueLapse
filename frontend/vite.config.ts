import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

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

// Dev: Vite on 5173 proxies /api to the FastAPI server on 8000.
// Prod: `vite build` writes frontend/dist, which FastAPI serves itself.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8000", changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
