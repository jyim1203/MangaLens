/**
 * Crop packing for hybrid detection + VLM translation (Phase 12A).
 *
 * Takes the normalized regions produced by a local {@link Detector}, pads each
 * slightly for glyph-edge context, and packs them into one or more numbered
 * collage sheets (`[1]`, `[2]`, ...) so the VLM only reads and translates
 * sharp crops instead of guessing coordinates on a downscaled full page.
 *
 * Split per repo rules:
 *  - PURE, unit-tested: {@link planCropSheets} — computes exact pixel crops and
 *    shelf-packed collage layouts with zero DOM/canvas dependencies.
 *  - THIN canvas shell: {@link renderCropSheets} and {@link renderContextThumbnail}
 *    using `createImageBitmap` + `OffscreenCanvas`.
 */
import type { DetectedRegion } from "../shared/types";

export const DEFAULT_CROP_PADDING_RATIO = 0.08;
export const DEFAULT_CELL_MAX_EDGE = 512;
export const DEFAULT_MAX_SHEET_WIDTH = 1400;
export const DEFAULT_MAX_CROPS_PER_SHEET = 16;
export const DEFAULT_CROP_GAP = 16;
export const DEFAULT_LABEL_BAND_PX = 24;
export const DEFAULT_MIN_CELL_WIDTH = 76;
export const DEFAULT_CONTEXT_MAX_EDGE = 448;

export interface CropPackOptions {
  /** Extra padding around each bbox (fraction of bbox width/height). */
  paddingRatio?: number;
  /** Maximum long edge (px) of a single crop inside the packed sheet. */
  cellMaxEdge?: number;
  /** Maximum width (px) of one packed sheet. */
  maxSheetWidth?: number;
  /** Maximum number of crops placed on one sheet before splitting. */
  maxCropsPerSheet?: number;
  /** Margin / gutter between cells (px). */
  gap?: number;
  /** Height of the `[N]` header bar above each crop (px). */
  labelBandPx?: number;
  /** Minimum cell width (px) so narrow vertical bubbles still fit `[12]`. */
  minCellWidth?: number;
}

/** One planned crop cell inside a {@link CropSheetPlan}. */
export interface PlannedCropCell {
  /** 1-based index printed on the sheet (`[1]`, `[2]`, ...) and echoed by the VLM. */
  index: number;
  /** 0-based page index when packed across multiple pages (undefined in single-page plans). */
  pageIndex?: number;
  /** 0-based index into the caller's `regions` array (for that page). */
  regionIndex: number;
  /** Source pixel rect in the original decoded image. */
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  /** Outer cell box (includes header label band + crop image) on the sheet. */
  cellX: number;
  cellY: number;
  cellW: number;
  cellH: number;
  /** Destination rect of the cropped image inside the cell. */
  dstX: number;
  dstY: number;
  dstW: number;
  dstH: number;
}

/** Layout for one packed collage sheet. */
export interface CropSheetPlan {
  width: number;
  height: number;
  cells: PlannedCropCell[];
}

/** Rendered JPEG collage sheet + its layout metadata. */
export interface RenderedCropSheet {
  blob: Blob;
  plan: CropSheetPlan;
}

interface RawCrop {
  index: number;
  pageIndex?: number;
  regionIndex: number;
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  dstW: number;
  dstH: number;
  cellW: number;
  cellH: number;
}

/** Input descriptor for {@link planMultiPageCropSheets}. */
export interface PageCropsInput {
  imageW: number;
  imageH: number;
  regions: readonly DetectedRegion[];
}

/** Input descriptor for {@link renderMultiPageCropSheets}. */
export interface PageCropsBlobInput {
  blob: Blob;
  regions: readonly DetectedRegion[];
}

interface ResolvedPackOptions {
  paddingRatio: number;
  cellMaxEdge: number;
  maxSheetWidth: number;
  maxCropsPerSheet: number;
  gap: number;
  labelBandPx: number;
  minCellWidth: number;
}

function resolvePackOptions(options: CropPackOptions): ResolvedPackOptions {
  return {
    paddingRatio: Math.max(
      0,
      options.paddingRatio ?? DEFAULT_CROP_PADDING_RATIO,
    ),
    cellMaxEdge: Math.max(64, options.cellMaxEdge ?? DEFAULT_CELL_MAX_EDGE),
    maxSheetWidth: Math.max(
      256,
      options.maxSheetWidth ?? DEFAULT_MAX_SHEET_WIDTH,
    ),
    maxCropsPerSheet: Math.max(
      1,
      Math.floor(options.maxCropsPerSheet ?? DEFAULT_MAX_CROPS_PER_SHEET),
    ),
    gap: Math.max(4, options.gap ?? DEFAULT_CROP_GAP),
    labelBandPx: Math.max(16, options.labelBandPx ?? DEFAULT_LABEL_BAND_PX),
    minCellWidth: Math.max(
      40,
      options.minCellWidth ?? DEFAULT_MIN_CELL_WIDTH,
    ),
  };
}

function collectRawCrops(
  imageW: number,
  imageH: number,
  regions: readonly DetectedRegion[],
  startIndex: number,
  pageIndex: number | undefined,
  opts: ResolvedPackOptions,
  out: RawCrop[],
): void {
  if (imageW <= 0 || imageH <= 0 || regions.length === 0) return;
  const maxAllowedW = opts.maxSheetWidth - opts.gap * 2;
  for (let i = 0; i < regions.length; i++) {
    const bbox = regions[i]!.bbox;
    const padX = bbox.w * opts.paddingRatio;
    const padY = bbox.h * opts.paddingRatio;
    const x0 = Math.max(0, Math.floor((bbox.x - padX) * imageW + 1e-9));
    const y0 = Math.max(0, Math.floor((bbox.y - padY) * imageH + 1e-9));
    const x1 = Math.min(imageW, Math.ceil((bbox.x + bbox.w + padX) * imageW - 1e-9));
    const y1 = Math.min(imageH, Math.ceil((bbox.y + bbox.h + padY) * imageH - 1e-9));
    const srcW = Math.max(1, x1 - x0);
    const srcH = Math.max(1, y1 - y0);

    const longSide = Math.max(srcW, srcH);
    const scale = Math.min(
      1,
      opts.cellMaxEdge / longSide,
      maxAllowedW / srcW,
    );
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));
    const cellW = Math.max(opts.minCellWidth, dstW);
    const cellH = opts.labelBandPx + dstH;

    out.push({
      index: startIndex + out.length,
      ...(pageIndex !== undefined ? { pageIndex } : {}),
      regionIndex: i,
      srcX: x0,
      srcY: y0,
      srcW,
      srcH,
      dstW,
      dstH,
      cellW,
      cellH,
    });
  }
}

function packCropStream(
  crops: readonly RawCrop[],
  opts: ResolvedPackOptions,
): CropSheetPlan[] {
  const sheets: CropSheetPlan[] = [];
  for (let offset = 0; offset < crops.length; offset += opts.maxCropsPerSheet) {
    const chunk = crops.slice(offset, offset + opts.maxCropsPerSheet);
    sheets.push(
      packSingleSheet(chunk, opts.maxSheetWidth, opts.gap, opts.labelBandPx),
    );
  }
  return sheets;
}

/**
 * Plan one or more shelf-packed collage sheets for `regions` on an image of
 * `imageW × imageH` pixels. Pure and deterministic.
 *
 * Returns `[]` when `regions` is empty or image dimensions are non-positive.
 */
export function planCropSheets(
  imageW: number,
  imageH: number,
  regions: readonly DetectedRegion[],
  options: CropPackOptions = {},
): CropSheetPlan[] {
  if (imageW <= 0 || imageH <= 0 || regions.length === 0) return [];
  const opts = resolvePackOptions(options);
  const crops: RawCrop[] = [];
  collectRawCrops(imageW, imageH, regions, 1, undefined, opts, crops);
  return packCropStream(crops, opts);
}

/**
 * Plan one or more shelf-packed collage sheets across MULTIPLE pages (`[1]..[N]`
 * globally across the batch). Each cell records its originating `pageIndex` and
 * per-page `regionIndex` so a single VLM response demuxes back to every page.
 * Pure and deterministic.
 */
export function planMultiPageCropSheets(
  pages: readonly PageCropsInput[],
  options: CropPackOptions = {},
): CropSheetPlan[] {
  if (pages.length === 0) return [];
  const opts = resolvePackOptions(options);
  const crops: RawCrop[] = [];
  for (let p = 0; p < pages.length; p++) {
    const page = pages[p]!;
    collectRawCrops(page.imageW, page.imageH, page.regions, 1, p, opts, crops);
  }
  return packCropStream(crops, opts);
}

function packSingleSheet(
  crops: readonly RawCrop[],
  maxSheetWidth: number,
  gap: number,
  labelBandPx: number,
): CropSheetPlan {
  const cells: PlannedCropCell[] = [];
  let cursorX = gap;
  let cursorY = gap;
  let rowHeight = 0;
  let maxUsedRight = gap;

  for (const c of crops) {
    if (cursorX > gap && cursorX + c.cellW + gap > maxSheetWidth) {
      cursorX = gap;
      cursorY += rowHeight + gap;
      rowHeight = 0;
    }

    const cellX = cursorX;
    const cellY = cursorY;
    // Center crop horizontally inside cell if minCellWidth widened it.
    const dstX = cellX + Math.floor((c.cellW - c.dstW) / 2);
    const dstY = cellY + labelBandPx;

    cells.push({
      index: c.index,
      ...(c.pageIndex !== undefined ? { pageIndex: c.pageIndex } : {}),
      regionIndex: c.regionIndex,
      srcX: c.srcX,
      srcY: c.srcY,
      srcW: c.srcW,
      srcH: c.srcH,
      cellX,
      cellY,
      cellW: c.cellW,
      cellH: c.cellH,
      dstX,
      dstY,
      dstW: c.dstW,
      dstH: c.dstH,
    });

    cursorX += c.cellW + gap;
    maxUsedRight = Math.max(maxUsedRight, cellX + c.cellW + gap);
    rowHeight = Math.max(rowHeight, c.cellH);
  }

  return {
    width: maxUsedRight,
    height: cursorY + rowHeight + gap,
    cells,
  };
}

// --- Thin OffscreenCanvas shell ---------------------------------------------

function drawCropCell(
  ctx: OffscreenCanvasRenderingContext2D,
  bitmap: ImageBitmap,
  cell: PlannedCropCell,
  labelBandPx: number,
): void {
  // White backing for transparent PNG crops.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(cell.cellX, cell.cellY, cell.cellW, cell.cellH);

  // Label header band with clear `[N]` marker.
  ctx.fillStyle = "#18181b";
  ctx.fillRect(cell.cellX, cell.cellY, cell.cellW, labelBandPx);
  ctx.fillStyle = "#ffffff";
  ctx.fillText(
    `[${cell.index}]`,
    cell.cellX + 6,
    cell.cellY + Math.floor(labelBandPx / 2),
  );

  // Crop image.
  ctx.drawImage(
    bitmap,
    cell.srcX,
    cell.srcY,
    cell.srcW,
    cell.srcH,
    cell.dstX,
    cell.dstY,
    cell.dstW,
    cell.dstH,
  );

  // Crisp 1px frame around cell.
  ctx.strokeStyle = "#3f3f46";
  ctx.lineWidth = 1;
  ctx.strokeRect(
    cell.cellX + 0.5,
    cell.cellY + 0.5,
    cell.cellW - 1,
    cell.cellH - 1,
  );
}

async function renderSheetPlan(
  plan: CropSheetPlan,
  resolveBitmap: (cell: PlannedCropCell) => ImageBitmap,
  labelBandPx: number,
  quality: number,
): Promise<RenderedCropSheet> {
  const canvas = new OffscreenCanvas(plan.width, plan.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not acquire 2D canvas context for crop sheet");
  }

  // Clean neutral light background so borders and dark labels stay crisp.
  ctx.fillStyle = "#f4f4f6";
  ctx.fillRect(0, 0, plan.width, plan.height);

  ctx.font = "bold 14px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";

  for (const cell of plan.cells) {
    drawCropCell(ctx, resolveBitmap(cell), cell, labelBandPx);
  }

  const sheetBlob = await canvas.convertToBlob({
    type: "image/jpeg",
    quality,
  });
  return { blob: sheetBlob, plan };
}

/**
 * Decode `blob` once and render numbered JPEG collage sheet(s) for `regions`.
 */
export async function renderCropSheets(
  blob: Blob,
  regions: readonly DetectedRegion[],
  options: CropPackOptions & { jpegQuality?: number } = {},
): Promise<RenderedCropSheet[]> {
  if (regions.length === 0) return [];
  const quality = Math.min(1, Math.max(0, options.jpegQuality ?? 0.85));
  const labelBandPx = Math.max(16, options.labelBandPx ?? DEFAULT_LABEL_BAND_PX);

  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(blob);
    const plans = planCropSheets(bitmap.width, bitmap.height, regions, options);
    const out: RenderedCropSheet[] = [];
    for (const plan of plans) {
      out.push(await renderSheetPlan(plan, () => bitmap!, labelBandPx, quality));
    }
    return out;
  } finally {
    bitmap?.close();
  }
}

/**
 * Decode multiple pages and render shared numbered JPEG collage sheet(s) across
 * all pages (`[1]..[N]`). Always closes every decoded bitmap.
 */
export async function renderMultiPageCropSheets(
  pages: readonly PageCropsBlobInput[],
  options: CropPackOptions & { jpegQuality?: number } = {},
): Promise<RenderedCropSheet[]> {
  if (pages.length === 0 || pages.every((p) => p.regions.length === 0)) {
    return [];
  }
  const quality = Math.min(1, Math.max(0, options.jpegQuality ?? 0.85));
  const labelBandPx = Math.max(16, options.labelBandPx ?? DEFAULT_LABEL_BAND_PX);

  const bitmaps: Array<ImageBitmap | undefined> = new Array(pages.length);
  try {
    const inputs: PageCropsInput[] = await Promise.all(
      pages.map(async (p, idx) => {
        if (p.regions.length === 0) {
          return { imageW: 0, imageH: 0, regions: [] };
        }
        const bmp = await createImageBitmap(p.blob);
        bitmaps[idx] = bmp;
        return { imageW: bmp.width, imageH: bmp.height, regions: p.regions };
      }),
    );

    const plans = planMultiPageCropSheets(inputs, options);
    const out: RenderedCropSheet[] = [];
    for (const plan of plans) {
      out.push(
        await renderSheetPlan(
          plan,
          (cell) => bitmaps[cell.pageIndex ?? 0]!,
          labelBandPx,
          quality,
        ),
      );
    }
    return out;
  } finally {
    for (const bmp of bitmaps) bmp?.close();
  }
}

/**
 * Render a small downscaled full-page thumbnail JPEG for speaker/scene context
 * alongside a crop sheet.
 */
export async function renderContextThumbnail(
  blob: Blob,
  maxEdgePx = DEFAULT_CONTEXT_MAX_EDGE,
  jpegQuality = 0.65,
): Promise<Blob> {
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxEdgePx / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not acquire 2D canvas context for thumbnail");
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    return await canvas.convertToBlob({
      type: "image/jpeg",
      quality: Math.min(1, Math.max(0, jpegQuality)),
    });
  } finally {
    bitmap?.close();
  }
}
