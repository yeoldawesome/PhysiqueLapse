# Browser-only web app

The `webapp` branch builds PhysiqueLapse as a static site for GitHub Pages. All library processing happens in the visitor's browser; it does not connect to a PhysiqueLapse server or upload photos to GitHub Pages. The browser downloads the app, models, and WebAssembly assets from the site. Runtime model and library data are stored on the device.

## Deploying

The `Pages` GitHub Actions workflow builds and deploys this branch after each push. To enable it in the repository:

1. In **Settings → Pages**, set the source to **GitHub Actions**.
2. In **Settings → Environments → github-pages**, allow the `webapp` branch to deploy.
3. Push to `webapp` or run the **Pages** workflow manually.

The site URL is normally `https://<owner>.github.io/PhysiqueLapse/`. To build locally, use Node.js 20.19+ or 22 LTS:

```powershell
cd frontend
npm ci
npm run build:web
```

The build output is `frontend/dist-web/`. The prebuild step copies browser runtimes and fetches missing pose/face model files. The GitHub Actions workflow also builds the CLIP model before the web build.

## Library storage and backups

- The library is stored in IndexedDB for the exact site origin and browser profile. Another browser, device, or site URL has a separate library; there is no automatic cloud sync.
- Imported photos and settings persist automatically in that browser. The app requests persistent storage on startup; **Settings → Backup & restore → Protect browser storage** retries the request if the browser did not grant it. This reduces eviction risk but does not protect data if site storage is cleared or the device/browser is changed.
- Use **Settings → Backup & restore → Make a backup** regularly, and save the generated ZIP somewhere outside the browser. **Restore from backup** replaces the current library. Desktop-app backups made with `backend/scripts/export_web_backup.py` are supported too.
- Clearing site data, using private browsing, or browser storage eviction can erase the library and cached models. A successful persistent-storage request is not a substitute for a backup.
- On iPhone and iPad, add the site to the Home Screen and open it from there. Safari may remove data for an infrequently visited site opened only in a browser tab.
- The service worker caches the app shell and models for offline reopening after they have loaded once. Keep the page open and in the foreground during large imports, analysis, and video exports; browsers can pause work when a tab is backgrounded or the device is locked.
- On iPhone, **Choose photos** accepts multiple Photos-picker selections. Confirming the selection starts importing automatically; the app shows the selected count and progress. Keep the app open during import. For a large album, select a range by dragging across thumbnails, save the selection to Files, use **More → Compress** in Files, then choose the resulting archive with **Choose photo ZIP**. Shared Album links are not direct import sources; save those items to Photos first. ZIP extraction happens locally and only supported images are imported.

## Browser support and limitations

Use a current browser with IndexedDB, WebAssembly, and service-worker support, and open the site over HTTPS. Safari is recommended for HEIC photos; other browsers may not decode HEIC, so export those photos as JPEG first. File and storage limits depend on the browser and device. Large libraries and video exports need substantial free storage and memory.

The desktop version remains a separate local app with its own data folder. Moving a library between versions requires exporting and restoring a web-compatible backup; the two versions do not share live data.

## Troubleshooting

- **The library appears empty:** confirm you are using the same browser profile and exact site URL as before, then restore a saved backup if needed.
- **Storage is full or photos fail to import:** free device storage and try a smaller batch. Keep an external backup before clearing site data.
- **Analysis is interrupted:** return to the open app and retry the failed job. Avoid backgrounding the tab or locking the device during long jobs.
- **A model fails to load offline:** reconnect to the site once so the app can download and cache its model assets.
