# Web Performance and iCloud Import Report

Updated: 2026-12-16

## Summary

The browser app has measurable improvements in startup, IndexedDB operations, duplicate lookup, and Snapchat staging. These are isolated, workload-specific results; they do not prove a universal speedup or that the app is already optimally fast. There is no end-to-end benchmark using a real iPhone or a personal photo library.

The most important remaining performance work is to profile real devices by pipeline phase. The likely high-cost areas are first-time model downloads, pose/CLIP inference, image decoding, and large archive extraction. They need measurements before changing model quality or mobile concurrency.

For iCloud, the app already supports selecting multiple images through the browser's file picker. A direct Shared Album link is not currently an import source. Apple's documented user flow lets people view shared albums and save shared items to Photos, but the documentation reviewed does not describe a third-party bulk-import API. A reliable first implementation should guide users through Photos/Files selection and support generic photo archives, rather than ask for Apple credentials or scrape undocumented iCloud pages.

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

- `npm run test:web`: 102 passed, 11 skipped.
- `npm run build:web`, `npm run build`, and `npm run typecheck`: passed.
- Browser layout checks at 360, 390, and 430 CSS pixels found no horizontal overflow on Settings or Import.
- At 390 px, all controls inside the mobile group cards measured at least 44 px high; desktop retained its table layout.
- Import actions and tutorial actions measured at least 44 px high in the same browser check.
- A live `HEAD` request to the deployed face-detector model returned HTTP 200. Earlier aborted requests occurred while navigating between pages; the missing model was not reproduced.
- No physical iPhone test or real-photo benchmark was performed. No personal photo data was used in testing.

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

The browser app is a static, local-first GitHub Pages application. Its regular photo importer uses a multi-file browser picker and stores/processes files in the browser; it does not have a PhysiqueLapse server that can fetch an iCloud URL on the user's behalf. Snapchat has a ZIP-specific path, but the regular **Add photos** picker is for image files, not arbitrary ZIP archives.

Apple distinguishes iCloud Photos from Shared Albums:

- **iCloud Photos** stores original formats at full resolution and syncs them among a user's signed-in devices. The app's existing multi-photo picker is the safest direct path when the Photos picker can provide the selected iCloud-backed images. This path still needs testing on a physical iPhone.
- **Shared Albums** can be shared by link or made viewable as a public website in supported versions. Apple's documented flow for saving a shared item is to save the image/video into the user's Photos library. Apple also notes that, on older OS versions, Shared Album downloads may not contain the same information as the original. That can affect original quality or metadata such as EXIF dates, which are important to a progress timeline.
- **A pasted album URL is not a photo file or archive.** Apple's support documentation describes user-facing sharing and saving flows, not a supported third-party bulk-download API. Automatically reading an iCloud page would depend on undocumented behavior and browser cross-origin access; it is not a reliable or privacy-safe importer to promise.

### Recommended implementation order

1. **Short term:** add clear iCloud instructions beside the existing picker:
   - For iCloud Photos, use **Choose photos** and select the album items from the device Photos picker where available.
   - For a Shared Album, save the desired items to Photos first, then select them in PhysiqueLapse.
   - Prefer original iCloud Photos files over Shared Album copies when preserving EXIF dates and quality matters.
2. **Next:** add generic, memory-bounded ZIP import for image archives. This is useful if users export/download an album into an archive; it must validate paths, cap entry count and expanded size, skip unsupported files, preserve date metadata, and report errors without clearing existing library data.
3. **Only after a supported route exists:** consider direct Shared Album link importing. Do not collect Apple ID passwords, reuse private cookies, or scrape undocumented iCloud endpoints. If Apple publishes a supported API, evaluate its authentication, privacy, CORS, and hosting requirements first.

### Sources

- [Apple: How to use Shared Albums in Photos](https://support.apple.com/en-us/108314)
- [Apple: Set up and use iCloud Photos](https://support.apple.com/en-us/108782)
- [PhysiqueLapse web import implementation](../frontend/src/pages/Import.tsx)
- [PhysiqueLapse file picker and upload flow](../frontend/src/components/Uploader.tsx)
- [Web app behavior and storage limitations](./web.md)
