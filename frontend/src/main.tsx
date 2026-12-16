import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createBrowserRouter, RouterProvider } from "react-router";
import "./index.css";
import App from "./App";

const Dashboard = lazy(() => import("./pages/Dashboard"));
const Library = lazy(() => import("./pages/Library"));
const Import = lazy(() => import("./pages/Import"));
const ReviewQueue = lazy(() => import("./pages/ReviewQueue"));
const Viewer = lazy(() => import("./pages/Viewer"));
const Stats = lazy(() => import("./pages/Stats"));
const Settings = lazy(() => import("./pages/Settings"));
const Editor = lazy(() => import("./pages/Editor"));
const People = lazy(() => import("./pages/People"));
const Guide = lazy(() => import("./pages/Guide"));
const PoseSetup = lazy(() => import("./pages/PoseSetup"));
const Grouping = lazy(() => import("./pages/Grouping"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 5_000 },
  },
});

const router = createBrowserRouter(
  [
  {
    path: "/",
    element: <App />,
    children: [
      { index: true, element: <Dashboard /> },
      { path: "library", element: <Library /> },
      { path: "import", element: <Import /> },
      { path: "review", element: <ReviewQueue /> },
      { path: "people", element: <People /> },
      { path: "guide", element: <Guide /> },
      { path: "setup", element: <PoseSetup /> },
      { path: "grouping", element: <Grouping /> },
      { path: "viewer", element: <Viewer /> },
      { path: "editor/:photoId", element: <Editor /> },
      { path: "stats", element: <Stats /> },
      { path: "settings", element: <Settings /> },
    ],
  },
  ],
  { basename: import.meta.env.BASE_URL.replace(/\/$/, "") || "/" },
);

function render() {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div className="grid h-full place-items-center text-sm text-muted" role="status">Loading page...</div>}>
          <RouterProvider router={router} />
        </Suspense>
      </QueryClientProvider>
    </React.StrictMode>,
  );
}

if (import.meta.env.VITE_TARGET === "web") {
  // GitHub Pages build: start the in-browser backend first (database, routes, jobs, service worker)
  const root = document.getElementById("root")!;
  root.innerHTML = '<div style="display:grid;place-items:center;height:100%;color:#a1a1aa;font:14px system-ui">Opening your library…</div>';
  import("./web")
    .then((m) => m.boot())
    .then(render)
    .catch((e) => {
      console.error(e);
      root.innerHTML = `<div style="padding:24px;color:#f87171;font:14px system-ui">PhysiqueLapse could not start: ${String(e?.message ?? e)}</div>`;
    });
} else {
  render();
}
