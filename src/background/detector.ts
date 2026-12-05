/**
 * Local region detector abstraction + HTTP local-server client (Phase 12A).
 *
 * Separates *where text is* (geometry) from *what it says* (OCR + translation).
 * Both the Phase 12A {@link LocalServerDetector} and the planned Phase 12B/13
 * in-browser ONNX backend implement {@link Detector}, returning normalized
 * {@link DetectedRegion}s in full-image 0–1 space.
 *
 * Split per the repo's pure-core / thin-shell rule:
 *  - PURE, unit-tested: {@link sanitizeDetections}, {@link sortDetections},
 *    {@link dedupeDetections}, {@link remapDetectionFromTile},
 *    {@link normalizeDetectorEndpoint}.
 *  - THIN HTTP shell: {@link LocalServerDetector} and {@link testDetectorHealth}
 *    (constructor-injected `fetchFn` so tests never touch the network).
 */
import { isAbortError, isPlainObject } from "../shared/guards";
import { normalizeKind } from "./providers/ProviderBase";
import { iou, remapBboxFromTile } from "./imagePrep";
import type { BBox, DetectedRegion, DetectorModelId } from "../shared/types";

/** Drop regions smaller than 0.01% of the page (noise) or > 90% (whole-page error). */
const MIN_REGION_AREA = 0.0001;
const MAX_REGION_AREA = 0.9;
/** Overlap threshold for collapsing duplicate detector boxes. */
const DETECTOR_DEDUPE_IOU = 0.7;
/** Vertical band tolerance (fraction of image height) for reading-order sorting. */
const READING_BAND_EPS = 0.05;

/** Default request timeout when talking to the local detector server (ms). */
export const DETECTOR_TIMEOUT_MS = 15_000;
/** Timeout for the Options UI health-check ping (ms). */
export const DETECTOR_HEALTH_TIMEOUT_MS = 4_000;

/**
 * Thrown when the local detector server is unreachable (connection refused,
 * DNS/network fault, or timeout). Signals the orchestration layer to fall back
 * to `"vlm"` when `detectorFallbackToVlm` is enabled.
 */
export class DetectorUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DetectorUnavailableError";
  }
}

/**
 * Thrown when the detector server responded, but returned an HTTP error or
 * malformed payload.
 */
export class DetectorError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DetectorError";
  }
}

/**
 * Pluggable local region detector (Phase 12A local server, Phase 12B/13
 * in-browser ONNX).
 */
export interface Detector {
  /**
   * Detect text/bubble regions in `blob` using `model`.
   * Rejects with `AbortError` if `signal` aborts, {@link DetectorUnavailableError}
   * if the backend is offline, or {@link DetectorError} on bad responses.
   */
  detect(
    blob: Blob,
    model: DetectorModelId,
    signal: AbortSignal,
  ): Promise<DetectedRegion[]>;
}

/** Result of pinging the local detector server's `/health` endpoint. */
export interface DetectorHealthResult {
  ok: boolean;
  message: string;
  models?: Record<string, boolean>;
  providers?: string[];
}

// --- Pure helpers (unit-tested, browser-free) -------------------------------

/**
 * Validate and normalize a user-entered detector server base URL.
 * Strips trailing slashes and requires `http:` or `https:`.
 * Returns `null` for invalid or empty URLs.
 */
export function normalizeDetectorEndpoint(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/** Parse either `{ x, y, w, h }` or `[x, y, w, h]` into a clamped BBox, or null. */
function parseDetectorBbox(raw: unknown): BBox | null {
  let x: number;
  let y: number;
  let w: number;
  let h: number;

  if (Array.isArray(raw) && raw.length === 4) {
    const nums = raw.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) return null;
    [x, y, w, h] = nums as [number, number, number, number];
  } else if (isPlainObject(raw)) {
    x = Number(raw.x);
    y = Number(raw.y);
    w = Number(raw.w);
    h = Number(raw.h);
    if (![x, y, w, h].every(Number.isFinite)) return null;
  } else {
    return null;
  }

  if (w <= 0 || h <= 0) return null;
  const cx = clamp01(x);
  const cy = clamp01(y);
  const cw = Math.min(w, 1 - cx);
  const ch = Math.min(h, 1 - cy);
  const area = cw * ch;
  if (area < MIN_REGION_AREA || area > MAX_REGION_AREA) return null;
  return { x: cx, y: cy, w: cw, h: ch };
}

/** Parse and clamp an optional polygon contour `[[x, y], ...]`. */
function parseShape(raw: unknown): Array<[number, number]> | undefined {
  if (!Array.isArray(raw) || raw.length < 3) return undefined;
  const out: Array<[number, number]> = [];
  for (const pt of raw) {
    if (!Array.isArray(pt) || pt.length < 2) return undefined;
    const x = Number(pt[0]);
    const y = Number(pt[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    out.push([clamp01(x), clamp01(y)]);
  }
  return out;
}

/**
 * Sort detections into natural comic/manga reading order so numbered crop sheets
 * (`[1]`, `[2]`, ...) match dialogue sequence.
 *
 * Group regions whose vertical midpoints sit within {@link READING_BAND_EPS} (or
 * that share substantial vertical overlap) into rows, then sort rows top-to-bottom
 * and within each row right-to-left (`rtl`/`auto`) or left-to-right (`ltr`).
 */
export function sortDetections(
  regions: readonly DetectedRegion[],
  readingDirection: "rtl" | "ltr" | "auto" = "rtl",
): DetectedRegion[] {
  const rtl = readingDirection !== "ltr";
  return [...regions].sort((a, b) => {
    const aMidY = a.bbox.y + a.bbox.h / 2;
    const bMidY = b.bbox.y + b.bbox.h / 2;
    const overlapY =
      Math.min(a.bbox.y + a.bbox.h, b.bbox.y + b.bbox.h) -
      Math.max(a.bbox.y, b.bbox.y);
    const minH = Math.min(a.bbox.h, b.bbox.h);
    const sameRow =
      Math.abs(aMidY - bMidY) <= READING_BAND_EPS ||
      (minH > 0 && overlapY / minH >= 0.45);
    if (!sameRow) return a.bbox.y - b.bbox.y;
    const aMidX = a.bbox.x + a.bbox.w / 2;
    const bMidX = b.bbox.x + b.bbox.w / 2;
    return rtl ? bMidX - aMidX : aMidX - bMidX;
  });
}

/** Intersection area of two normalized boxes (0 when disjoint). */
function intersectionArea(a: BBox, b: BBox): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ix * iy;
}

/**
 * Containment ratio: fraction of the SMALLER box covered by the intersection.
 * Catches a smaller lobe nested inside a merged double-bubble box even when
 * IoU is below 0.5.
 */
function containmentRatio(a: BBox, b: BBox): number {
  const minArea = Math.min(a.w * a.h, b.w * b.h);
  if (minArea <= 0) return 0;
  return intersectionArea(a, b) / minArea;
}

/**
 * Collapse duplicate & merged-double-bubble detections (Phase 12.2):
 *  1. If an outer box contains >= 2 mutually non-overlapping inner lobes
 *     (containment >= 0.70, pairwise lobe IoU < 0.3), drop the outer merged box
 *     so the separate lobes survive cleanly.
 *  2. Collapse pairs with IoU > `threshold` OR single containment >= 0.75:
 *     for single containment (where one box covers the full text and the inner
 *     only caught half), keep the larger box; for peer IoU overlap, keep the
 *     higher-confidence (or larger) region.
 */
export function dedupeDetections(
  regions: readonly DetectedRegion[],
  threshold = DETECTOR_DEDUPE_IOU,
): DetectedRegion[] {
  // Pass 1: drop giant outer boxes that wrap 2+ distinct inner lobes.
  const dropOuter = new Set<number>();
  for (let i = 0; i < regions.length; i++) {
    const outer = regions[i]!;
    const outerArea = outer.bbox.w * outer.bbox.h;
    const children: number[] = [];
    for (let j = 0; j < regions.length; j++) {
      if (i === j) continue;
      const inner = regions[j]!;
      const innerArea = inner.bbox.w * inner.bbox.h;
      if (innerArea >= outerArea * 0.85) continue;
      if (containmentRatio(outer.bbox, inner.bbox) >= 0.7) {
        children.push(j);
      }
    }
    if (children.length >= 2) {
      // Check that at least two children are genuinely distinct lobes.
      let distinctPair = false;
      for (let a = 0; a < children.length && !distinctPair; a++) {
        for (let b = a + 1; b < children.length; b++) {
          if (iou(regions[children[a]!]!.bbox, regions[children[b]!]!.bbox) < 0.3) {
            distinctPair = true;
            break;
          }
        }
      }
      if (distinctPair) dropOuter.add(i);
    }
  }

  // Pass 2: collapse high-IoU or single-containment duplicates.
  const kept: DetectedRegion[] = [];
  for (let i = 0; i < regions.length; i++) {
    if (dropOuter.has(i)) continue;
    const candidate = regions[i]!;
    const cArea = candidate.bbox.w * candidate.bbox.h;
    const cScore = candidate.confidence ?? 0;

    const dupIdx = kept.findIndex(
      (k) =>
        iou(k.bbox, candidate.bbox) > threshold ||
        containmentRatio(k.bbox, candidate.bbox) >= 0.75,
    );
    if (dupIdx === -1) {
      kept.push(candidate);
      continue;
    }
    const prev = kept[dupIdx]!;
    const pScore = prev.confidence ?? 0;
    const pArea = prev.bbox.w * prev.bbox.h;
    const pairIou = iou(prev.bbox, candidate.bbox);
    const isContainment =
      pairIou <= threshold &&
      containmentRatio(prev.bbox, candidate.bbox) >= 0.75 &&
      Math.max(cArea, pArea) > Math.min(cArea, pArea) * 1.15;
    if (isContainment) {
      // Keep the larger box when one contains the other (captures all text).
      if (cArea > pArea) kept[dupIdx] = candidate;
    } else if (cScore > pScore || (cScore === pScore && cArea > pArea)) {
      kept[dupIdx] = candidate;
    }
  }
  return kept;
}

/**
 * Neighbor-clamped outward padding for tight text-block detectors
 * (`comic-text-detector`), which bound only the glyph strokes rather than the
 * enclosing speech balloon. Expands each `bubble`/`thought` box by `padRatio`
 * per side, clamped to `[0, 1]` and stopping short of adjacent regions so
 * connected lobes don't collide. Pure.
 */
export function padTightDetections(
  regions: readonly DetectedRegion[],
  padRatio = 0.16,
): DetectedRegion[] {
  if (padRatio <= 0 || regions.length <= 0) return [...regions];
  return regions.map((r, idx) => {
    if (r.kind !== "bubble" && r.kind !== "thought") return r;
    const b = r.bbox;
    const dx = b.w * padRatio;
    const dy = b.h * padRatio;

    let left = Math.max(0, b.x - dx);
    let right = Math.min(1, b.x + b.w + dx);
    let top = Math.max(0, b.y - dy);
    let bottom = Math.min(1, b.y + b.h + dy);

    for (let j = 0; j < regions.length; j++) {
      if (j === idx) continue;
      const o = regions[j]!.bbox;
      const shareY = Math.min(b.y + b.h, o.y + o.h) > Math.max(b.y, o.y);
      if (shareY) {
        const oRight = o.x + o.w;
        if (oRight <= b.x) {
          left = Math.max(left, (oRight + b.x) / 2);
        } else if (o.x >= b.x + b.w) {
          right = Math.min(right, (b.x + b.w + o.x) / 2);
        }
      }
      const shareX = Math.min(b.x + b.w, o.x + o.w) > Math.max(b.x, o.x);
      if (shareX) {
        const oBottom = o.y + o.h;
        if (oBottom <= b.y) {
          top = Math.max(top, (oBottom + b.y) / 2);
        } else if (o.y >= b.y + b.h) {
          bottom = Math.min(bottom, (b.y + b.h + o.y) / 2);
        }
      }
    }

    return {
      ...r,
      bbox: {
        x: left,
        y: top,
        w: Math.max(b.w, right - left),
        h: Math.max(b.h, bottom - top),
      },
    };
  });
}

/**
 * Lift one tile-local {@link DetectedRegion} back into full-image normalized
 * coordinates (for webtoon long-strip tiling, §7.4).
 */
export function remapDetectionFromTile(
  det: DetectedRegion,
  tileOffset: BBox,
): DetectedRegion {
  return {
    ...det,
    bbox: remapBboxFromTile(det.bbox, tileOffset),
    ...(det.shape
      ? {
          shape: det.shape.map(([x, y]): [number, number] => [
            clamp01(tileOffset.x + x * tileOffset.w),
            clamp01(tileOffset.y + y * tileOffset.h),
          ]),
        }
      : {}),
  };
}

/**
 * Validate, clamp, dedupe, and reading-order-sort a raw array of detector
 * regions from a backend response. Throws {@link DetectorError} if the outer
 * payload is not `{ regions: [...] }`.
 */
export function sanitizeDetections(
  payload: unknown,
  readingDirection: "rtl" | "ltr" | "auto" = "rtl",
): DetectedRegion[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.regions)) {
    throw new DetectorError("Detector response must contain a regions array");
  }

  const parsed: DetectedRegion[] = [];
  for (const item of payload.regions) {
    if (!isPlainObject(item)) continue;
    const bbox = parseDetectorBbox(item.bbox);
    if (!bbox) continue;
    const shape = parseShape(item.shape);
    const kind = normalizeKind(item.kind);
    const confRaw = Number(item.confidence);
    const confidence =
      Number.isFinite(confRaw) && confRaw >= 0 && confRaw <= 1
        ? confRaw
        : undefined;
    parsed.push({
      bbox,
      ...(shape ? { shape } : {}),
      ...(kind ? { kind } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
    });
  }

  return sortDetections(dedupeDetections(parsed), readingDirection);
}

// --- Thin HTTP client -------------------------------------------------------

export interface LocalServerDetectorOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  readingDirection?: "rtl" | "ltr" | "auto";
}

/**
 * HTTP client for `tools/detector-server/server.py` (`POST /detect`).
 */
export class LocalServerDetector implements Detector {
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly readingDirection: "rtl" | "ltr" | "auto";

  constructor(endpoint: string, options: LocalServerDetectorOptions = {}) {
    const normalized = normalizeDetectorEndpoint(endpoint);
    if (!normalized) {
      throw new DetectorError(`Invalid detector server URL: "${endpoint}"`);
    }
    this.endpoint = normalized;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DETECTOR_TIMEOUT_MS;
    this.readingDirection = options.readingDirection ?? "rtl";
  }

  async detect(
    blob: Blob,
    model: DetectorModelId,
    signal: AbortSignal,
  ): Promise<DetectedRegion[]> {
    if (signal.aborted) {
      throw new DOMException("Detector request aborted", "AbortError");
    }

    const form = new FormData();
    form.append("image", blob, "page.jpg");
    form.append("model", model);

    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, this.timeoutMs);

    const onCallerAbort = () => timeoutController.abort();
    signal.addEventListener("abort", onCallerAbort, { once: true });

    let response: Response;
    try {
      response = await this.fetchFn(`${this.endpoint}/detect`, {
        method: "POST",
        body: form,
        signal: timeoutController.signal,
      });
    } catch (err) {
      if (signal.aborted && !timedOut) {
        throw err;
      }
      if (timedOut) {
        throw new DetectorUnavailableError(
          `Local detector timed out after ${this.timeoutMs} ms`,
          { cause: err },
        );
      }
      if (isAbortError(err)) {
        throw err;
      }
      throw new DetectorUnavailableError(
        `Local detector server unreachable at ${this.endpoint}`,
        { cause: err },
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onCallerAbort);
    }

    if (!response.ok) {
      const detail = await safeReadBody(response);
      throw new DetectorError(
        `Detector server HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch (err) {
      throw new DetectorError("Detector server returned invalid JSON", {
        cause: err,
      });
    }

    return sanitizeDetections(json, this.readingDirection);
  }
}

/**
 * Ping `GET ${endpoint}/health` for the Options UI "Test" button.
 * Never throws; returns a diagnostic summary.
 */
export async function testDetectorHealth(
  endpoint: string,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<DetectorHealthResult> {
  const normalized = normalizeDetectorEndpoint(endpoint);
  if (!normalized) {
    return { ok: false, message: "Enter a valid http:// or https:// URL" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DETECTOR_HEALTH_TIMEOUT_MS);
  try {
    const res = await fetchFn(`${normalized}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, message: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      ok?: unknown;
      models?: Record<string, boolean>;
      providers?: string[];
    };
    if (!isPlainObject(body) || body.ok !== true) {
      return { ok: false, message: "Unexpected /health payload" };
    }
    const loaded = Object.entries(body.models ?? {})
      .filter(([, ready]) => Boolean(ready))
      .map(([name]) => name);
    const providerTag = body.providers?.[0] ? ` (${body.providers[0]})` : "";
    const modelTag = loaded.length
      ? `models: ${loaded.join(", ")}`
      : "no models loaded yet";
    return {
      ok: true,
      message: `Connected${providerTag} — ${modelTag}`,
      models: body.models,
      providers: body.providers,
    };
  } catch (err) {
    const reason = isAbortError(err) ? "timed out" : "unreachable";
    return { ok: false, message: `Server ${reason} at ${normalized}` };
  } finally {
    clearTimeout(timer);
  }
}

async function safeReadBody(res: Response): Promise<string> {
  try {
    return (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
  } catch {
    return "";
  }
}
