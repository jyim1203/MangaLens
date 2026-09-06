# Batch-quality eval (Phase 10.1)

Tools to quantify the batched-translate spatial-quality regression (`pagesPerRequest > 1`)
and decide the fix (cap batch at 2 vs. snap-gate → solo refetch). Two independent signals:

1. **Provider-box geometry** — from a captured HAR, no browser needed → `analyze-har.mjs`.
2. **Snap-accept rate** — "what the user actually sees", emitted live by the `snap` debug
   logger (`src/background/bubbleSnap.ts`, wired in Phase 10.1 Part B). Read it from the
   extension console during a live pass.

## 1. HAR geometry — `analyze-har.mjs`

```bash
node tools/batch-eval/analyze-har.mjs "<har1>" ["<har2>" ...] [--per-file] [--json]
```

Paths are read literally (no shell globbing) so the bracketed `devtools_Archive [..].har`
names work as-is. Groups every successful (`200`) vision call by its **realized
images-per-request** (1 = single, ≥2 = batch — read from the request body, so mixed-N or
uncleared captures still sort correctly) and prints per-page:

- `regions_per_page`, `mean/median_box_area_pct`
- `oversized_per_page` (box > 8% of the page)
- `overlap_pairs_per_page`, `significant_overlaps_per_page` (intersection / smaller box > 25%), `max_sibling_iou`
- `degenerate_per_page`, `oob_per_page` (malformed coords)

Non-200s (e.g. the `temperature` → 400 → downgrade wave) are excluded. `--per-file` prints a
self-contained table per HAR; the COMBINED table dedups identical calls re-exported across
overlapping captures. `--json` emits machine-readable output instead of tables.

## 2. Snap-accept rate — live console

The provider-box overlap only matters if it survives `bubbleSnap`. Each page logs:

```
[MangaLens:snap] batch:3 hash=1a2b3c4d regions=12 eligible=9 snapped=6 fallback=3
```

`fallback` = eligible bubble/thought regions that did **not** snap → they render the loose
provider box (the visible defect). Group `snapped/eligible` by the `solo` / `batch:N` tag.
This line prints **unconditionally** to the background service-worker console (behind the
`SNAP_STATS` flag in `bubbleSnap.ts`), so it shows on a normal `npm run build` `dist` — no
debug-level toggle needed. It runs in the background context, never the reader's page.

## Capture protocol (A/B by batch size)

Run the SAME fixed set of ~10–15 pages of one chapter at each N so the comparison is honest:

1. **Clear the site cache** (F15 / per-site clear). The batch and single cache keys are
   **identical by design**, so without clearing, later passes cache-hit and produce no calls.
2. Set `pagesPerRequest = N` (options page) for `N ∈ {1, 2, 3}`.
3. Open the extension's background console (to capture `[MangaLens:snap]` lines) and DevTools
   Network on the reader tab.
4. Translate-all the page set; let it finish.
5. Save the HAR and copy the `snap` console lines.
6. Repeat for each N. Feed the HARs to `analyze-har.mjs`; tabulate `snapped/eligible` by N.

Ideally repeat on both the Anthropic model (primary) and an OpenAI model to see whether the
degradation is provider-specific.

## Decision gate

- `snapped/eligible` at N=2 ≈ N=1, and geometry at N=2 ≈ N=1 → ship **cap batch at 2**.
- N=2 still degraded → build **snap-gate → auto solo-refetch** (the page path re-renders the
  same overlay candidate, so it replaces the batched result cleanly).
