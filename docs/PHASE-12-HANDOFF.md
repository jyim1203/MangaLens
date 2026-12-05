# Phase 12 — Hybrid Local Detection + VLM Crop Translation (Phase A) & In-Browser ONNX Roadmap (Phase B)

**Goal:** Decouple *where text is* from *what it says*. A local vision detector finds exact speech bubbles / text blocks for free, and the existing BYOK VLM only transcribes and translates crisp, numbered crops — while preserving the existing single-shot VLM mode as a first-class toggle and fallback.

This doc covers **Phase A** (shared hybrid core + toggles + local Python/ONNX server) in implementation detail, followed by the **Phase B** roadmap (`onnxruntime-web` in-browser backend) at the end so Phase A's interfaces stay directly compatible with Phase B.

---

## §0. Pre-Phase Repo Audit & Cleanup Checklist

Verified on `master` at commit `5474d1b` (`phase 11: improving translation failure recovery`):

- **Working & passing:**
  - `npm run check` (`tsc --noEmit`, `eslint .`, `vitest run`) — **59 test files, 932 tests green**.
  - `npm run build` + `npm run lint:ext` — clean (`0` errors, `0` warnings, `0` notices).
- **Pre-existing quirks / cleanup items to handle before or alongside Phase A:**
  1. **Diagnostic flag left on:** `SNAP_STATS = true` in `src/background/bubbleSnap.ts:39` logs `[MangaLens:snap]` unconditionally to the background console on production builds. Flip to `false` (or gate on `log.debug`) unless actively collecting `tools/batch-eval` numbers.
  2. **Prettier on Windows:** `npx prettier --check src tests tools` warns across 103 files due to CRLF vs. LF line endings (`.prettierrc.json` has no `endOfLine` rule). Add `"endOfLine": "auto"` to `.prettierrc.json` (or normalize line endings) so formatting checks stay usable.
  3. **E2E note:** `PROGRESS.md` (Phase 11) says `npm run test:e2e` is blocked by `--remote-allow-system-access`, but commit `5474d1b` already applied the `ServiceBuilder().addArguments("--allow-system-access")` fix in `tests/e2e/smoke.spec.mjs:239`. Re-verify `npm run test:e2e` on a host session with Firefox installed (it requires network/browser access outside a sandbox).
  4. **Stale defaults & follow-ups from Phase 11 (optional, independent):**
     - `DEFAULT_MODELS` in `src/shared/constants.ts` (`gemini-2.0-flash`, `claude-haiku-4-5`, `gpt-4o-mini`) and flat per-provider `PRICING` in `src/background/costTracker.ts`.
     - Model-aware "Test" button in `src/background/providers/keyTest.ts`.
     - Rate-limit wait toast (`rateGate.ts` → `toast.ts`) so 429 cooldowns aren't silent.

---

## Phase A — Hybrid Core + Toggles + Local Companion Server

### Design Overview

Keep **two orthogonal toggles** in Settings rather than branching the whole extension:

1. **Detection Mode (`detectionMode`):**
   - `"vlm"` *(default in Phase A)* — Existing single-shot full-page VLM path. Zero setup; keeps all current behavior and e2e scenarios unchanged.
   - `"local-server"` — Calls a lightweight local HTTP/ONNX server (`http://127.0.0.1:8765`) for detection, then sends numbered bubble crops to the configured VLM.
   - `"browser-onnx"` *(reserved for Phase B)* — Runs `onnxruntime-web` inside the extension. Can be omitted from the UI `<select>` until Phase B lands, or shown disabled with a "Coming in Phase B" label.

2. **Local Detector Model (`detectorModel` — used when `detectionMode !== "vlm"`):**
   - `"yolo-bubble"` *(default)* — YOLO segmentation/detection model trained on manga bubbles (e.g. `YOLO11n-seg` / `YOLO26n`). Fast, compact, returns tight bubble polygons (`shape`), **skips** non-bubble floating text/SFX.
   - `"comic-text-detector"` — DBNet + YOLO + UNet text/bubble detector. Heavier, catches bubbles *plus* captions, signs, and on-art SFX.

3. **Unreachable-Server Policy (`detectorFallbackToVlm`):**
   - `true` *(default)*: If `local-server` fails to connect (network/connection refused), fall back to `"vlm"` for that request and show a one-time warning toast, rather than error-badging every page.
   - `false`: Surface a clear error badge/message (`"Local detector server not reachable at …"`).

---

### Architecture: One Unified Pipeline

```
Image Blob
  │
  ├─ detectionMode === "vlm" ──────────────────────────────────► existing path (unchanged)
  │
  └─ detectionMode === "local-server" (or Phase B "browser-onnx")
        │
        ▼
     [1. Detector]  ──► DetectedRegion[] (normalized bbox, optional polygon shape, kind)
        │                  └─ 0 regions? Return empty PageTranslation immediately ($0!)
        ▼
     [2. Crop Packer] ──► Numbered crop sheet(s) + optional context thumbnail
        │
        ▼
     [3. VLM Crop Call] ──► { source_lang, items: [{ index, original, translated, is_sfx, kind }] }
        │                    (NO bbox coordinate prediction needed!)
        ▼
     [4. Merge & Fill] ──► Map translated text back onto DetectedRegion bbox/shape
        │                    • If shape already exists (YOLO seg): sample fillColor only, skip flood-fill
        │                    • If bbox only (comic-text-detector): optionally run bubbleSnap on bubble kinds
        ▼
     [5. Cache & Overlay] ──► Existing PageTranslation → cache.ts → OverlayManager / BubbleBox
```

---

### Planned Surface & Modules (Phase A)

#### 1. Shared Contracts & Settings
- `src/shared/types.ts`:
  - Add `DetectionMode = "vlm" | "local-server" | "browser-onnx"` and `DetectorModelId = "yolo-bubble" | "comic-text-detector"`.
  - Add `DetectedRegion`:
    ```ts
    export interface DetectedRegion {
      bbox: BBox;
      shape?: Array<[number, number]>;
      kind?: RegionKind;
      confidence?: number;
    }
    ```
  - Keep `PageTranslation` and `TranslatedRegion` **unchanged** (`CACHE_VERSION` stays `2`).
- `src/shared/settings.ts`:
  - Add `detectionMode` (default `"vlm"`), `detectorModel` (default `"yolo-bubble"`), `detectorEndpoint` (default `"http://127.0.0.1:8765"`), `detectorFallbackToVlm` (default `true`).
  - Existing `mergeSettings` automatically heals old stored settings blobs with these defaults (`SETTINGS_SCHEMA_VERSION` stays `1`).
- `src/shared/constants.ts`:
  - Add `CROP_PROMPT_VERSION = 1` (separate from `PROMPT_VERSION = 3` so single-shot `"vlm"` caches are never invalidated).
  - Add `DEFAULT_DETECTOR_ENDPOINT = "http://127.0.0.1:8765"`.

#### 2. Cache Key Isolation (`src/background/cache.ts`)
- Extend `CacheKeyParts` with optional `detectionMode?: DetectionMode`, `detectorModel?: DetectorModelId`, `cropPromptVersion?: number`.
- **Zero-churn rule:** When `detectionMode === "vlm"` (or omitted), `buildCacheKey` emits the **exact** pre-Phase-12 key format (`{provider}|{imageHash}|...`). When `detectionMode !== "vlm"`, append `|det:${detectionMode}:${detectorModel}:cp${cropPromptVersion}`.
  - Result: Existing `"vlm"` cache stays 100% warm, and switching between `vlm`, `yolo-bubble`, and `comic-text-detector` caches separately so you can A/B compare them on the same chapter.

#### 3. Detector Abstraction & Local Server Adapter (`src/background/detector.ts`)
- Pure helpers (unit-tested, browser-free):
  - `sanitizeDetections(raw, readingDirection)`: clamp `bbox` and `shape` coordinates to `[0, 1]`, drop degenerate boxes (`w * h < 0.0001` or `> 0.9`), dedupe overlapping detections (`IoU > 0.7`), and sort in reading order (`rtl` vs `ltr`).
  - `remapDetectionFromTile(det, tileOffset)`: lift tile-space `bbox` and `shape` points back to full-image normalized space for webtoon long strips.
- `Detector` interface:
  ```ts
  export interface Detector {
    detect(
      blob: Blob,
      model: DetectorModelId,
      signal: AbortSignal,
    ): Promise<DetectedRegion[]>;
  }
  ```
- `LocalServerDetector`:
  - Sends `POST ${endpoint}/detect` (`multipart/form-data` with `image` blob + `model` field) with a reasonable timeout (e.g. `15_000 ms`) and `signal`.
  - Distinguishes unreachable server (`TypeError` / connection refused → `DetectorUnavailableError`, triggers fallback if enabled) from bad payloads.
- Also add `testDetectorEndpoint(endpoint)` for the Options UI "Test detector" button (`GET ${endpoint}/health` returning `{ ok: true, models: [...] }`).

#### 4. Crop Packer (`src/background/cropPacker.ts`)
- **Pure layout planner (`planCropSheet`, unit-tested):**
  - Takes `imageW`, `imageH`, `DetectedRegion[]`, plus options (`paddingRatio = 0.08`, `maxSheetWidth = 1400`, `maxCropsPerSheet = 16`, `cellMaxEdge = 512`, `gap = 16`, `labelBandPx = 24`).
  - Computes padded source rects in original image pixels (clamped to bounds), scales oversized crops down only if exceeding `cellMaxEdge`, and packs them into rows (shelf-packing) across 1 or more sheets.
  - Emits exact cell placements + 1-based crop indices (`1..N`) so the VLM output maps deterministically back to `DetectedRegion[i]`.
- **Thin `OffscreenCanvas` shell (`renderCropSheets`):**
  - Decodes `blob` once via `createImageBitmap`, renders white background + padded crops + crisp `[1]`, `[2]`, ... header badges above each cell, encodes JPEG (`jpegQuality`).
  - Optional context strip/thumbnail: if helpful for speaker/tone context, optionally include a small downscaled full-page thumbnail labeled `[PAGE]` (toggleable or always-on at ~384 px long edge).

#### 5. Crop-Translation Prompt & Provider Path (`src/background/providers/prompt.ts`, `ProviderBase.ts`)
- New `CROP_TRANSLATION_SCHEMA`:
  - `source_lang`: string
  - `items`: array of `{ index: integer, original: string, translated: string, is_sfx: boolean, kind?: RegionKind }`
  - Derived dialect converters for Gemini, OpenAI strict (`kind` + `"none"`), and Anthropic (`emit_crop_translations` tool).
- New `CROP_SYSTEM_PROMPT`:
  - Explains that the image is a numbered grid of cropped manga text regions `[1]..[N]` in reading order (plus optional `[PAGE]` context thumbnail if attached).
  - Asks for exact transcription + natural translation for every numbered cell; **zero coordinate/bbox instructions**.
- `ProviderBase.translateCrops(job, settings, signal)`:
  - Reuses the exact existing HTTP, `callWithRetry`, rate-limit, 400-downgrade, repair-retry, and token-usage extraction machinery.
  - Validates and maps `items` by `index` back onto the input `DetectedRegion[]`. (Missing indices can be ignored or retried; duplicate indices take first/last cleanly.)

#### 6. Orchestration Wiring (`src/background/translateHandlers.ts`)
- Update `translateImage` / `runTranslateMiss` to branch on `settings.detectionMode`:
  - `"vlm"` → existing `translatePrepared` flow untouched.
  - `"local-server"` →
    1. Run `prepareImage` / tile check for webtoon strips (for normal pages, send original `blob` to detector so detection sees full crisp lines; for strips, run detector per tile and `dedupeRegions`-equivalent across tile overlaps).
    2. Call `detector.detect(...)`. On `DetectorUnavailableError` + `detectorFallbackToVlm`: log warning and delegate to `"vlm"` path.
    3. If `detections.length === 0`: return empty `{ regions: [], sourceLang: "und", ... }` immediately (0 VLM cost!).
    4. Pack crop sheets → call `provider.translateCrops(...)` → reassemble `PageTranslation`.
    5. Geometry/fill polish:
       - Regions that already carry `shape` (e.g., `yolo-bubble` segmentation): skip `snapPageRegions` flood-fill! Optionally run a tiny `sampleShapeFillColor(blob, region)` helper so `fillColor` (white/dark polarity) still works without altering `shape`.
       - Regions without `shape` (e.g., `comic-text-detector` boxes): run `snapPageRegions` on `"bubble"` / `"thought"` kinds as today.
- Note on **drag-select (`regionHandlers.ts`)**: keep drag-select on the direct `"vlm"` region prompt (`isRegion: true`), since the user already drew the exact box manually!

#### 7. Local Companion Server (`tools/detector-server/`)
- New self-contained folder (ignored by extension Vite build):
  - `tools/detector-server/server.py` (FastAPI + Uvicorn + `onnxruntime` + `Pillow` + `numpy`).
  - `tools/detector-server/requirements.txt`.
  - `tools/detector-server/README.md` with setup steps, model download/placement instructions, and curl test command.
- Endpoints:
  - `GET /health` → `{ "ok": true, "providers": ["CUDAExecutionProvider" | "CPUExecutionProvider"], "models": { "yolo-bubble": true, "comic-text-detector": false } }`
  - `POST /detect` (multipart `image`, `model` = `"yolo-bubble" | "comic-text-detector"`) → `{ "regions": [{ "bbox": [x, y, w, h], "shape": [[x, y], ...], "kind": "bubble", "confidence": 0.92 }] }`
- **Model implementations inside `server.py`:**
  - `yolo-bubble`: standard YOLO detect/seg ONNX pre/post-processing (letterbox resize, NMS, optional mask contour → Douglas-Peucker simplified polygon in `[0, 1]` coords).
  - `comic-text-detector`: standard CTD ONNX inference returning block bounding boxes + text/bubble class labels.

#### 8. Options UI (`src/options/index.html`, `src/options/main.ts`, `src/options/optionsLogic.ts`)
- New **"Detection"** section (or top of Translation section):
  - `Detection mode` `<select>`: `VLM single-shot (built-in)` | `Local detector + VLM crops`
  - `Local model` `<select>` (shown when local mode active): `YOLO Bubble (fast, bubbles only)` | `Comic Text Detector (bubbles + captions/SFX)`
  - `Detector server URL` input (`http://127.0.0.1:8765`) + **Test** button (hits `/health`, shows which models are loaded + CPU/GPU provider).
  - `Fall back to VLM if local server is offline` checkbox.
- Ensure `src/manifest.ts` `optional_host_permissions: ["<all_urls>"]` covers `http://127.0.0.1/*` (or add explicit permission if desired; test via `web-ext lint`).

#### 9. Testing Plan (Phase A)
- **Unit (`vitest`, no network / no Python needed):**
  - `detector.test.ts`: `sanitizeDetections`, `remapDetectionFromTile`, `LocalServerDetector` (mocked fetch: happy path, timeout, connection error → `DetectorUnavailableError`).
  - `cropPacker.test.ts`: `planCropSheet` shelf-packing, padding clamps, oversized crop scaling, multi-sheet split, empty input.
  - `prompt.test.ts` & `providerBase.test.ts`: crop schema dialects, `CROP_SYSTEM_PROMPT`, `translateCrops` index mapping, missing/extra indices, repair retry.
  - `cache.test.ts`: `"vlm"` key byte-identity vs. hybrid detector-scoped keys.
  - `optionsLogic.test.ts` & `settings.test.ts`: new settings merge/defaults/validation.
- **E2E (`tests/e2e/smoke.spec.mjs`):**
  - Scenarios A–E stay green untouched (`detectionMode` defaults to `"vlm"`).
  - Optional Scenario F: seed `detectionMode: "local-server"` pointing at a mock `/detect` route on `mockProvider.mjs` and verify crops hit `/chat` and render overlays.

---

## Phase B (Phase 13 Roadmap) — In-Browser ONNX (`onnxruntime-web`)

Once Phase A proves the hybrid crop pipeline on live manga, Phase B adds a pure in-browser backend behind the **exact same `Detector` interface**—no changes to `cropPacker.ts`, crop prompts, cache keys, or `OverlayManager`.

### What Phase B Adds

1. **Manifest CSP (`src/manifest.ts`):**
   - Add `content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" }` so `onnxruntime-web` WASM compiles in Firefox MV3 (verify `web-ext lint` stays 0/0/0).
   - Keep `onnxruntime-web` WASM binaries lean or chunked so no single JS/asset file triggers AMO's ~4–5 MB per-file linter limit.

2. **Weight Management (Never Bundle Models in `.xpi`):**
   - Store `.onnx` model blobs in a dedicated IndexedDB store (`mangalens-models-v1`) or OPFS (never inside `mangalens-cache-v2` so clearing translation cache doesn't wipe downloaded models!).
   - Options UI controls for each model (`yolo-bubble`, `comic-text-detector`):
     - **Download & Cache** button (with progress bar + SHA-256 verification from pinned model URLs), **Load local `.onnx` file** (`<input type="file">`) fallback, and **Delete** button + disk usage display.

3. **In-Browser Inference Driver (`src/background/browserDetector.ts`):**
   - Implements `Detector` (`detect(blob, model, signal)`).
   - Lazy-initializes `ort.InferenceSession` (prefer `webgpu` execution provider where supported, falling back to single-threaded `wasm` since extension pages aren't cross-origin isolated for `SharedArrayBuffer`).
   - Ports the exact pre/post-processing validated in `tools/detector-server/server.py` (image decode/letterbox on `OffscreenCanvas`, tensor layout, NMS + mask polygon extraction) into pure TypeScript helpers with unit tests on synthetic tensors!
   - Handles Firefox MV3 event-page lifecycle: lazy session cache in module scope + graceful warmup on wakeup.

4. **Settings & UI Activation:**
   - Enable `"browser-onnx"` in the `Detection mode` dropdown in `src/options/`.
   - Fallback chain option: `local-server` → `browser-onnx` (if model cached) → `vlm`.
