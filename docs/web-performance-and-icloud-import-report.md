# Web Performance and iCloud Import Report

Updated: 2026-12-16

## Summary

The browser app has measurable improvements in startup, IndexedDB operations, duplicate lookup, and Snapchat staging. These are isolated, workload-specific results; they do not prove a universal speedup or that the app is already optimally fast. There is no end-to-end benchmark using a real iPhone or a personal photo library.

The most important remaining performance work is to profile real devices by pipeline phase. The likely high-cost areas are first-time model downloads, pose/CLIP inference, image decoding, and large archive extraction. They need measurements before changing model quality or mobile concurrency.

For iCloud, the app supports selecting multiple images and importing generic photo ZIPs from Files. A direct Shared Album link is not an import source. Apple's documented user flow lets people view shared albums and save shared items to Photos, but the documentation reviewed does not describe a third-party bulk-import API. The supported path guides users through Photos/Files selection without collecting Apple credentials or scraping undocumented iCloud pages.

## Measured performance

| Area | Workload and result | Interpretation |
| --- | --- | --- |
| Initial JavaScript | Fresh-context load changed from 906 KB raw / 290 KB transferred to 709 KB raw / 238 KB transferred. | About 22% less raw JavaScript and 18% less transferred after lazy-loading routes. Not a total app-load or import-time comparison. |
| IndexedDB batch writes | 300 synthetic 64 KiB blobs: 59.1 ms sequential vs 26.4 ms batched. | About 2.2x faster for this synthetic staging workload. |
| IndexedDB size reads | Same 300-blob case: 40.7 ms serial vs 19.3 ms bulk. | About 2.1x faster for this case. |
| Snapchat SHA-256 | 100 synthetic 1 MiB blobs: 533 ms sequential vs 412 ms with two concurrent hashes. | About 1.29x; bounded concurrency avoids an unbounded memory spike. |
| Perceptual-hash lookup | 50,000 synthetic hashes / 500 queries: 196.8 ms linear vs 18.8 ms warm indexed search, plus 56.4 ms to build the index. | About 10.5x for the measured warm-query workload; benefit depends on library size and hash distribution. |
| Frame collection | 300 synthetic frames: 117 ms before prefix-key batching vs 2.2 ms after. | About 53x for this one function and workload only; not an end-to-end speedup. |
| Backup / restore / GIF | Isolated Chromium run: 300 photos / 46.8 MiB backup 1.30 s, restore 1.28 s; 100-frame GIF 597 ms. | Measurements without a before/after baseline; not iPhone guarantees. |

These figures come from synthetic data or isolated Chromium runs. Device CPU, Safari version, archive shape, image formats, library size, storage pressure, and network quality can change results substantially.

## Current validation

- `npm run test:web`: 107 passed, 11 skipped.
- `npm run build:web`, `npm run build`, and `npm run typecheck`: passed.
- Browser layout checks at 360, 390, and 430 CSS pixels previously found no horizontal overflow on Settings or Import; the current local 390 px check also found no overflow.
- At 390 px, all controls inside the mobile group cards measured at least 44 px high; desktop retained its table layout.
- Import actions and tutorial actions measured at least 44 px high in the same browser check. The new ZIP action and iPhone help disclosure also measured 44 px at 390 px.
- Synthetic ZIP tests cover lazy image listing, unsafe paths, invalid/no-photo archives, entry-count limits, size limits, and extraction.
- A 390 × 844 Playwright check with an iPhone user-agent emulation confirmed that selecting a synthetic photo starts upload automatically and shows selection/progress feedback. The synthetic file was intentionally invalid; this does not test the native iOS Photos picker or real-photo import.
- The browser's persistent-storage request was exercised locally; Chromium denied it and the app displayed the fallback guidance. A denial is an expected browser decision, not a feature failure.
- A live `HEAD` request to the deployed face-detector model returned HTTP 200. Earlier aborted requests occurred while navigating between pages; the missing model was not reproduced.
- No physical iPhone test or real-photo benchmark was performed. ZIP tests used synthetic data only; no personal photo data was used.

## Where more speed is likely

Prioritize measurement before changing behavior:

1. **Profile one representative iPhone run by phase.** Record ZIP listing, decompression, file hashing, image decode/resize, CLIP scoring, pose/landmark inference, IndexedDB writes, and final grouping/alignment separately. Use synthetic photos with varied sizes and formats; do not use the personal library as a benchmark fixture.
2. **Measure first-use versus repeat-use.** Separate model download/cache time from inference time. The web build includes large model/WASM assets; a repeat run with cached assets is a different workload from a first visit.
3. **Tune concurrency from memory and timing data.** Current mobile scoring uses smaller batches (8 photos versus 32 on desktop) and hashing is limited to two concurrent files. Increase these only if an actual phone shows headroom without memory pressure, throttling, or poorer responsiveness.
4. **Investigate worker-based decode/inference.** Moving CPU-heavy work off the UI thread may improve responsiveness, but Safari worker support, transfer/copy cost, model initialization, and memory use need device tests.
5. **Reduce unnecessary archive work.** Measure whether listing and filtering ZIP entries before extraction, avoiding duplicate Blob copies, and yielding between batches improve large Snapchat imports. Preserve resumability and bounded memory.
6. **Keep model changes evidence-based.** Smaller or quantized models could reduce download and inference time, but may change classification and landmark accuracy. Require a labeled synthetic/consented validation set and compare accuracy as well as time.

The app already lazy-loads routes, batches several IndexedDB operations, caches per-run photo/hash lookups, bounds mobile work, and skips unnecessary Snapchat post-processing for existing groupings. Further speedups should avoid undoing those correctness and memory protections.

## iCloud import: what is supported and what is not

The browser app is a static, local-first GitHub Pages application. Its photo importer uses a multi-file browser picker or a generic image ZIP, and stores/processes files in the browser; it does not have a PhysiqueLapse server that can fetch an iCloud URL on the user's behalf. Generic ZIP imports list entries first and inflate one image at a time on mobile. Limits are 50,000 entries, a 16 MiB central directory, 64 MiB per photo, and 5 GiB expanded photos per selection.

Apple distinguishes iCloud Photos from Shared Albums:

- **iCloud Photos** stores original formats at full resolution and syncs them among a user's signed-in devices. The app's existing multi-photo picker is the safest direct path when the Photos picker can provide the selected iCloud-backed images. This path still needs testing on a physical iPhone.
- **Shared Albums** can be shared by link or made viewable as a public website in supported versions. Apple's documented flow for saving a shared item is to save the image/video into the user's Photos library. Apple also notes that, on older OS versions, Shared Album downloads may not contain the same information as the original. That can affect original quality or metadata such as EXIF dates, which are important to a progress timeline.
- **A pasted album URL is not a photo file or archive.** Apple's support documentation describes user-facing sharing and saving flows, not a supported third-party bulk-download API. Automatically reading an iCloud page would depend on undocumented behavior and browser cross-origin access; it is not a reliable or privacy-safe importer to promise.

### Current workflow and next steps

1. **On iPhone:** use **Choose photos** for a multi-selection; confirming the selection starts importing automatically, and the app shows the selected count and progress. Keep the app open. Or use Photos → Files → Compress and choose the resulting archive with **Choose photo ZIP**. For Shared Albums, save selected items to Photos first. Prefer original iCloud Photos files when preserving EXIF dates and quality matters.
2. **Verify on a physical iPhone:** confirm iCloud-backed items are available in the Photos picker, the Files ZIP workflow is usable, and Safari handles representative archive sizes without memory pressure. No physical-device test has been done yet.
3. **Do not promise direct Shared Album link importing** unless Apple publishes a supported route. Do not collect Apple ID passwords, reuse private cookies, or scrape undocumented iCloud endpoints; evaluate authentication, privacy, CORS, and hosting requirements before any future API-based approach.

## Browser library persistence

Imported images and settings are stored in IndexedDB for the same site origin and browser profile, so users should not need to reselect them after a refresh. The app already requests persistent browser storage at startup; Settings now offers **Protect browser storage** to retry that request and reports whether it was granted. Browser permission is not guaranteed and only reduces automatic eviction risk; it is not sync or backup. Clearing site data, private browsing, or moving to another browser/device still requires restoring a backup.

### Sources

- [Apple: How to use Shared Albums in Photos](https://support.apple.com/en-us/108314)
- [Apple: Set up and use iCloud Photos](https://support.apple.com/en-us/108782)
- [PhysiqueLapse web import implementation](../frontend/src/pages/Import.tsx)
- [PhysiqueLapse file picker and upload flow](../frontend/src/components/Uploader.tsx)
- [Web app behavior and storage limitations](./web.md)
