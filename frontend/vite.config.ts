import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Desktop (default): Vite on 5173 proxies /api to the FastAPI server on 8000; `vite build`
// writes frontend/dist, which FastAPI serves itself.
//
// Web (`vite build --mode web`, GitHub Pages): no server at all. Everything runs in the browser
// (src/web/), the app lives under /PhysiqueLapse/ (override with PL_BASE), output in dist-web/.
export default defineConfig(({ mode }) => {
  const web = mode === "web";
  return {
    base: web ? process.env.PL_BASE || "/PhysiqueLapse/" : "/",
    plugins: [react(), tailwindcss()],
    define: web ? { "import.meta.env.VITE_TARGET": JSON.stringify("web") } : {},
    optimizeDeps: { exclude: ["onnxruntime-web"] },
    server: {
      host: "127.0.0.1",
      port: web ? 5174 : 5173,
      strictPort: true,
      proxy: web ? undefined : { "/api": { target: "http://127.0.0.1:8000", changeOrigin: false } },
    },
    preview: { host: "127.0.0.1", port: 4174, strictPort: true },
    build: {
      outDir: web ? "dist-web" : "dist",
      emptyOutDir: true,
      sourcemap: false,
      chunkSizeWarningLimit: 4000,
    },
  };
});
