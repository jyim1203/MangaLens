import { describe, expect, it, vi } from "vitest";
import {
  DetectorError,
  DetectorUnavailableError,
  LocalServerDetector,
  dedupeDetections,
  normalizeDetectorEndpoint,
  padTightDetections,
  remapDetectionFromTile,
  sanitizeDetections,
  sortDetections,
  testDetectorHealth,
} from "../../src/background/detector";
import type { DetectedRegion } from "../../src/shared/types";

describe("detector — normalizeDetectorEndpoint", () => {
  it("accepts http/https and trims trailing slashes", () => {
    expect(normalizeDetectorEndpoint("http://127.0.0.1:8765///")).toBe(
      "http://127.0.0.1:8765",
    );
    expect(normalizeDetectorEndpoint(" https://localhost:9000/v1/ ")).toBe(
      "https://localhost:9000/v1",
    );
  });

  it("rejects empty, malformed, and non-http(s) URLs", () => {
    expect(normalizeDetectorEndpoint("")).toBeNull();
    expect(normalizeDetectorEndpoint("not a url")).toBeNull();
    expect(normalizeDetectorEndpoint("file:///tmp/sock")).toBeNull();
  });
});

describe("detector — sanitizeDetections & sortDetections", () => {
  it("clamps bboxes/shapes, drops degenerate/whole-page boxes, and sorts RTL", () => {
    const raw = {
      regions: [
        // Top-left (comes second in RTL top row)
        {
          bbox: [-0.05, 0.1, 0.2, 0.15],
          shape: [
            [-0.1, 0.1],
            [0.2, 0.1],
            [0.2, 1.2],
          ],
          kind: "bubble",
          confidence: 0.9,
        },
        // Top-right (comes first in RTL top row)
        { bbox: [0.7, 0.11, 0.2, 0.15], kind: "bubble", confidence: 0.8 },
        // Bottom row
        { bbox: [0.4, 0.7, 0.2, 0.15], kind: "caption" },
        // Degenerate (too small) -> dropped
        { bbox: [0.1, 0.1, 0.001, 0.001] },
        // Whole page -> dropped
        { bbox: [0, 0, 0.96, 0.96] },
      ],
    };

    const rtl = sanitizeDetections(raw, "rtl");
    expect(rtl).toHaveLength(3);
    // Top-right is first in RTL
    expect(rtl[0]!.bbox.x).toBeCloseTo(0.7);
    // Clamped top-left is second
    expect(rtl[1]!.bbox).toEqual({ x: 0, y: 0.1, w: 0.2, h: 0.15 });
    expect(rtl[1]!.shape).toEqual([
      [0, 0.1],
      [0.2, 0.1],
      [0.2, 1],
    ]);
    // Bottom row last
    expect(rtl[2]!.bbox.y).toBeCloseTo(0.7);

    // LTR flips the top row order
    const ltr = sortDetections(rtl, "ltr");
    expect(ltr[0]!.bbox.x).toBe(0);
    expect(ltr[1]!.bbox.x).toBeCloseTo(0.7);
  });

  it("dedupes overlapping detections keeping higher confidence", () => {
    const a: DetectedRegion = {
      bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      confidence: 0.5,
    };
    const b: DetectedRegion = {
      bbox: { x: 0.11, y: 0.11, w: 0.2, h: 0.2 },
      confidence: 0.92,
    };
    const deduped = dedupeDetections([a, b], 0.7);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.confidence).toBe(0.92);
  });

  it("drops an outer double-bubble box when >= 2 distinct non-overlapping lobes sit inside it", () => {
    const leftLobe: DetectedRegion = {
      bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      confidence: 0.7,
    };
    const rightLobe: DetectedRegion = {
      bbox: { x: 0.35, y: 0.1, w: 0.2, h: 0.2 },
      confidence: 0.72,
    };
    const mergedOuter: DetectedRegion = {
      bbox: { x: 0.08, y: 0.08, w: 0.5, h: 0.25 },
      confidence: 0.95,
    };
    const deduped = dedupeDetections([mergedOuter, leftLobe, rightLobe]);
    expect(deduped).toHaveLength(2);
    expect(deduped.some((d) => d.bbox.w > 0.4)).toBe(false);
  });

  it("collapses single containment (>= 0.75) in favor of the larger complete box", () => {
    const innerPartial: DetectedRegion = {
      bbox: { x: 0.15, y: 0.15, w: 0.12, h: 0.15 },
      confidence: 0.95,
    };
    const outerBubble: DetectedRegion = {
      bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
      confidence: 0.65,
    };
    const deduped = dedupeDetections([innerPartial, outerBubble]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.bbox.w).toBeCloseTo(0.3, 5);
  });

  it("padTightDetections expands bubble boxes while clamping to [0, 1] and neighbor midpoints, leaving captions untouched", () => {
    const b1: DetectedRegion = {
      bbox: { x: 0.1, y: 0.1, w: 0.1, h: 0.2 },
      kind: "bubble",
    };
    const b2: DetectedRegion = {
      bbox: { x: 0.22, y: 0.1, w: 0.1, h: 0.2 },
      kind: "thought",
    };
    const cap: DetectedRegion = {
      bbox: { x: 0.6, y: 0.6, w: 0.2, h: 0.1 },
      kind: "caption",
    };
    const padded = padTightDetections([b1, b2, cap], 0.2);
    // b1 right edge (0.20) vs b2 left edge (0.22): midpoint is 0.21, so neither crosses 0.21.
    expect(padded[0]!.bbox.x + padded[0]!.bbox.w).toBeLessThanOrEqual(0.21 + 1e-6);
    expect(padded[1]!.bbox.x).toBeGreaterThanOrEqual(0.21 - 1e-6);
    // b1 left edge expands outward toward 0.1 - 0.02 = 0.08
    expect(padded[0]!.bbox.x).toBeCloseTo(0.08, 5);
    // caption stays exact
    expect(padded[2]!.bbox).toEqual(cap.bbox);
  });

  it("throws DetectorError when outer payload lacks regions array", () => {
    expect(() => sanitizeDetections({})).toThrow(DetectorError);
    expect(() => sanitizeDetections(null)).toThrow(DetectorError);
  });
});

describe("detector — remapDetectionFromTile", () => {
  it("lifts both bbox and shape coordinates into full-image space", () => {
    const remapped = remapDetectionFromTile(
      {
        bbox: { x: 0.2, y: 0.5, w: 0.4, h: 0.2 },
        shape: [
          [0.2, 0.5],
          [0.6, 0.5],
          [0.6, 0.7],
        ],
        kind: "bubble",
      },
      { x: 0, y: 0.5, w: 1, h: 0.25 },
    );
    expect(remapped.bbox).toEqual({ x: 0.2, y: 0.625, w: 0.4, h: 0.05 });
    expect(remapped.shape).toEqual([
      [0.2, 0.625],
      [0.6, 0.625],
      [0.6, 0.675],
    ]);
  });
});

describe("detector — LocalServerDetector & testDetectorHealth", () => {
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });

  it("posts multipart form to /detect and returns sanitized regions", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          regions: [{ bbox: [0.1, 0.2, 0.3, 0.2], kind: "bubble", confidence: 0.9 }],
        }),
        { status: 200 },
      ),
    );
    const detector = new LocalServerDetector("http://127.0.0.1:8765/", {
      fetchFn: fetchMock,
    });
    const out = await detector.detect(
      blob,
      "yolo-bubble",
      new AbortController().signal,
    );
    expect(out).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8765/detect");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("model")).toBe("yolo-bubble");
  });

  it("maps network throws to DetectorUnavailableError (triggers fallback)", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const detector = new LocalServerDetector("http://127.0.0.1:8765", {
      fetchFn: fetchMock,
    });
    await expect(
      detector.detect(blob, "comic-text-detector", new AbortController().signal),
    ).rejects.toBeInstanceOf(DetectorUnavailableError);
  });

  it("maps HTTP 503/bad JSON to DetectorError and respects caller abort", async () => {
    const badRes = new LocalServerDetector("http://127.0.0.1:8765", {
      fetchFn: vi.fn().mockResolvedValue(new Response("no weights", { status: 503 })),
    });
    await expect(
      badRes.detect(blob, "yolo-bubble", new AbortController().signal),
    ).rejects.toBeInstanceOf(DetectorError);

    const ac = new AbortController();
    ac.abort();
    await expect(badRes.detect(blob, "yolo-bubble", ac.signal)).rejects.toThrow();
  });

  it("testDetectorHealth summarizes loaded models and failures cleanly", async () => {
    const ok = await testDetectorHealth(
      "http://127.0.0.1:8765",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            providers: ["CUDAExecutionProvider"],
            models: { "yolo-bubble": true, "comic-text-detector": false },
          }),
          { status: 200 },
        ),
      ),
    );
    expect(ok.ok).toBe(true);
    expect(ok.message).toContain("CUDAExecutionProvider");
    expect(ok.message).toContain("yolo-bubble");

    const down = await testDetectorHealth(
      "http://127.0.0.1:8765",
      vi.fn().mockRejectedValue(new TypeError("ECONNREFUSED")),
    );
    expect(down.ok).toBe(false);
    expect(down.message).toContain("unreachable");
  });
});
