import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "@webext-core/fake-browser";

// translateHandlers.ts transitively imports settings.ts → webextension-polyfill,
// which throws outside a browser; swap it for the fake even though mergeTilePages
// itself is pure.
vi.mock("webextension-polyfill", () => ({ default: fakeBrowser }));

import {
  assembleHybridBatchPages,
  assembleHybridPage,
  callWithRateGate,
  classifyCancel,
  createTranslateHandlers,
  errorToTranslateResult,
  getTranslationQueue,
  mergeTilePages,
  resetInflightForTest,
  resetRequestControllersForTest,
  resetSharedAbortsForTest,
  resetTranslationQueueForTest,
  sharedAbortsSizeForTest,
} from "../../src/background/translateHandlers";
import { ImageFetchError } from "../../src/background/imageFetcher";
import { ProviderError } from "../../src/background/providers/ProviderBase";
import type { RateGate } from "../../src/background/rateGate";
import type { PageTranslation, TranslatedRegion } from "../../src/shared/types";
import type browser from "webextension-polyfill";

/** A minimal message sender stub for handler calls. */
const SENDER = { url: "https://reader.example.com/ch/1" } as browser.Runtime.MessageSender;

function region(
  bbox: TranslatedRegion["bbox"],
  original: string,
  confidence?: number,
): TranslatedRegion {
  return { bbox, original, translated: original.toUpperCase(), isSfx: false, confidence };
}

function page(overrides: Partial<PageTranslation>): PageTranslation {
  return {
    imageHash: "tile",
    sourceLang: "ja",
    targetLang: "en",
    regions: [],
    model: "m",
    provider: "gemini",
    createdAt: 1,
    ...overrides,
  };
}

describe("translateHandlers — classifyCancel (Phase 9.6 §1 decision table)", () => {
  it("unknown id → unknown-noop regardless of mode/started", () => {
    expect(classifyCancel("hard", false, false)).toBe("unknown-noop");
    expect(classifyCancel("queued-only", false, true)).toBe("unknown-noop");
  });

  it("hard mode always aborts a registered id (started or queued)", () => {
    expect(classifyCancel("hard", true, false)).toBe("hard-aborted");
    expect(classifyCancel("hard", true, true)).toBe("hard-aborted");
  });

  it("queued-only spares a STARTED id but aborts a QUEUED one", () => {
    expect(classifyCancel("queued-only", true, true)).toBe("started-spared");
    expect(classifyCancel("queued-only", true, false)).toBe("queued-aborted");
  });
});

describe("translateHandlers — mergeTilePages", () => {
  it("returns a single tile as-is but stamps the page-level hash", () => {
    const only = page({ regions: [region({ x: 0, y: 0, w: 0.2, h: 0.1 }, "a")] });
    const merged = mergeTilePages([only], "page-hash");
    expect(merged.imageHash).toBe("page-hash");
    expect(merged.regions).toHaveLength(1);
  });

  it("concatenates tiles and dedupes overlap-zone duplicates (§7.4)", () => {
    const t1 = page({
      regions: [
        region({ x: 0, y: 0.1, w: 0.3, h: 0.2 }, "top"),
        region({ x: 0.5, y: 0.8, w: 0.3, h: 0.15 }, "seam", 0.6), // in overlap zone
      ],
    });
    const t2 = page({
      regions: [
        region({ x: 0.5, y: 0.8, w: 0.3, h: 0.15 }, "seam", 0.9), // same bubble, higher conf
        region({ x: 0.1, y: 0.9, w: 0.3, h: 0.08 }, "bottom"),
      ],
    });
    const merged = mergeTilePages([t1, t2], "page-hash");

    // top + bottom + one deduped seam = 3
    expect(merged.regions).toHaveLength(3);
    const seam = merged.regions.find((r) => r.original === "seam");
    expect(seam?.confidence).toBe(0.9); // higher-confidence copy survives
  });

  it("picks the first non-und source language and sums token counts", () => {
    const merged = mergeTilePages(
      [
        page({ sourceLang: "und", tokensIn: 10, tokensOut: 5 }),
        page({ sourceLang: "ja", tokensIn: 20, tokensOut: 8 }),
      ],
      "h",
    );
    expect(merged.sourceLang).toBe("ja");
    expect(merged.tokensIn).toBe(30);
    expect(merged.tokensOut).toBe(13);
  });

  it("throws on an empty tile list", () => {
    expect(() => mergeTilePages([], "h")).toThrow();
  });
});

describe("translateHandlers — errorToTranslateResult", () => {
  it("carries a ProviderError's kind across as data (survives sendMessage)", () => {
    const result = errorToTranslateResult(
      new ProviderError("auth", "HTTP 401: authentication failed"),
    );
    expect(result).toEqual({
      ok: false,
      errorKind: "auth",
      message: "HTTP 401: authentication failed",
    });
  });

  it("maps ImageFetchError reasons: aborted stays aborted, the rest become network", () => {
    const aborted = errorToTranslateResult(
      new ImageFetchError("aborted", "Image fetch aborted"),
    );
    expect(aborted).toMatchObject({ ok: false, errorKind: "aborted" });

    const notImage = errorToTranslateResult(
      new ImageFetchError("not-image", "got text/html"),
    );
    expect(notImage).toMatchObject({ ok: false, errorKind: "network" });
    if (!notImage.ok && notImage.errorKind !== "not-cached") {
      expect(notImage.message).toContain("not-image");
    }
  });

  it("maps anything unrecognized to unknown (edge: non-Error throw)", () => {
    expect(errorToTranslateResult(new Error("boom"))).toMatchObject({
      ok: false,
      errorKind: "unknown",
      message: "boom",
    });
    expect(errorToTranslateResult("string throw")).toMatchObject({
      ok: false,
      errorKind: "unknown",
      message: "string throw",
    });
  });

  it("maps a raw AbortError to aborted (queue-level pre-run cancel path)", () => {
    expect(
      errorToTranslateResult(new DOMException("Aborted", "AbortError")),
    ).toMatchObject({ ok: false, errorKind: "aborted" });
  });
});

describe("translateHandlers — cancellation wiring (item 4)", () => {
  beforeEach(() => {
    fakeBrowser.reset();
    resetRequestControllersForTest();
    resetSharedAbortsForTest();
    resetInflightForTest();
    resetTranslationQueueForTest();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Stub global fetch to hang until its signal aborts, resolving `onReached`. */
  function hangingFetch(onReached: () => void): void {
    vi.stubGlobal("fetch", (_url: string, init?: { signal?: AbortSignal }) => {
      onReached();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    });
  }

  it("cancelTranslation aborts the in-flight request → an aborted result", async () => {
    const handlers = createTranslateHandlers();
    let reached!: () => void;
    const atFetch = new Promise<void>((r) => (reached = r));
    hangingFetch(reached);

    const pending = handlers.translatePage!(
      { imageUrl: "https://x/y.jpg", priority: 0, requestId: "req-1" },
      SENDER,
    );
    await atFetch; // now blocked inside the image fetch, controller registered

    void handlers.cancelTranslation!({ requestId: "req-1" }, SENDER);

    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorKind: "aborted" });
  });

  it("cancelTranslation for an unknown id is a silent no-op", () => {
    const handlers = createTranslateHandlers();
    expect(() =>
      handlers.cancelTranslation!({ requestId: "does-not-exist" }, SENDER),
    ).not.toThrow();
  });

  it("removes the request from the registry once it settles (later cancel no-ops)", async () => {
    const handlers = createTranslateHandlers();
    // Fetch rejects immediately → the request settles fast (as a network fail).
    vi.stubGlobal("fetch", () =>
      Promise.reject(new TypeError("NetworkError when attempting to fetch")),
    );

    const result = await handlers.translatePage!(
      { imageUrl: "https://x/y.jpg", priority: 0, requestId: "req-2" },
      SENDER,
    );
    expect(result.ok).toBe(false);

    // Entry was removed in the handler's finally; cancelling now is a no-op.
    expect(() =>
      handlers.cancelTranslation!({ requestId: "req-2" }, SENDER),
    ).not.toThrow();
  });
});

describe("translateHandlers — callWithRateGate (global cooldown wiring, Phase 7.2 item 3)", () => {
  /** A gate that records the order of wait/report/clear calls. */
  function recordingGate() {
    const events: string[] = [];
    const gate: RateGate = {
      waitUntilClear: vi.fn(async () => {
        events.push("wait");
      }),
      report: vi.fn((ms?: number) => {
        events.push(`report:${ms}`);
      }),
      clear: vi.fn(() => {
        events.push("clear");
      }),
    };
    return { gate, events };
  }

  it("waits out the cooldown before the call, then clears on success", async () => {
    const { gate, events } = recordingGate();
    const signal = new AbortController().signal;
    const result = await callWithRateGate(gate, signal, async () => {
      events.push("call");
      return 42;
    });
    expect(result).toBe(42);
    // The wait MUST precede the call, and success clears the cooldown.
    expect(events).toEqual(["wait", "call", "clear"]);
    expect(gate.report).not.toHaveBeenCalled();
  });

  it("reports a rate-limit error's retry-after to the gate and re-throws (no clear)", async () => {
    const { gate, events } = recordingGate();
    const err = new ProviderError("rate-limit", "429", { retryAfterMs: 5000 });
    await expect(
      callWithRateGate(gate, new AbortController().signal, async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(events).toEqual(["wait", "report:5000"]);
    expect(gate.clear).not.toHaveBeenCalled();
  });

  it("does not report or clear for a non-rate-limit failure", async () => {
    const { gate } = recordingGate();
    const err = new ProviderError("auth", "401");
    await expect(
      callWithRateGate(gate, new AbortController().signal, async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(gate.report).not.toHaveBeenCalled();
    expect(gate.clear).not.toHaveBeenCalled();
  });
});

describe("translateHandlers — coalesce leader cleanup on a failed run (item 3)", () => {
  beforeEach(() => {
    fakeBrowser.reset();
    resetRequestControllersForTest();
    resetSharedAbortsForTest();
    resetInflightForTest();
    resetTranslationQueueForTest();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("swallows the finally-derived rejection (no unhandledrejection) and still cleans up", async () => {
    const handlers = createTranslateHandlers();
    // Fetch returns a valid image so we reach the COALESCED run; prepareImage then
    // throws (no OffscreenCanvas/createImageBitmap in node), so the run rejects —
    // exercising the leader's `run.finally(cleanup).catch(...)` chain (item 3).
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      ),
    );

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      const result = await handlers.translatePage!(
        { imageUrl: "https://x/y.jpg", priority: 0, requestId: "req-3" },
        SENDER,
      );
      expect(result.ok).toBe(false); // the failed run surfaces as a failure result

      // Let any un-handled microtask rejection from the finally chain surface.
      await new Promise((r) => setTimeout(r, 0));
      expect(rejections).toEqual([]); // the derived rejection was swallowed

      // Cleanup still ran on the reject path: the shared-abort entry is gone.
      expect(sharedAbortsSizeForTest()).toBe(0);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});

describe("translateHandlers — getTranslationQueue (§3 live concurrency)", () => {
  beforeEach(() => resetTranslationQueueForTest());

  it("returns the SAME queue instance and re-tunes its concurrency each call", () => {
    const q1 = getTranslationQueue(6);
    const q2 = getTranslationQueue(2);
    expect(q2).toBe(q1); // one process-wide queue, not rebuilt
    // The cap is now 2: 3 hanging jobs → 2 running, 1 queued.
    q2.add(() => new Promise<void>(() => {}));
    q2.add(() => new Promise<void>(() => {}));
    q2.add(() => new Promise<void>(() => {}));
    expect(q2.running).toBe(2);
    expect(q2.size).toBe(1);
    // Raising it back to 6 starts the queued job immediately (live).
    getTranslationQueue(6);
    expect(q2.running).toBe(3);
  });
});

describe("translateHandlers — assembleHybridPage (Phase 12A)", () => {
  it("maps numbered crop translations back onto detected bboxes/shapes and drops empty cells", () => {
    const detections = [
      {
        bbox: { x: 0.6, y: 0.1, w: 0.2, h: 0.2 },
        shape: [
          [0.6, 0.1],
          [0.8, 0.1],
          [0.7, 0.3],
        ] as Array<[number, number]>,
        kind: "bubble" as const,
        confidence: 0.9,
      },
      {
        bbox: { x: 0.1, y: 0.2, w: 0.15, h: 0.1 },
        kind: "bubble" as const,
      },
      {
        bbox: { x: 0.3, y: 0.5, w: 0.2, h: 0.1 },
        kind: "caption" as const,
      },
    ];

    const pageOut = assembleHybridPage(
      detections,
      [
        {
          sourceLang: "ja",
          tokensIn: 100,
          tokensOut: 30,
          items: new Map([
            [
              1,
              {
                index: 1,
                original: "おはよう",
                translated: "Morning",
                isSfx: false,
                kind: "bubble",
              },
            ],
            // Index 2 omitted (no legible text in cell 2)
            [
              3,
              {
                index: 3,
                original: "その頃",
                translated: "Meanwhile",
                isSfx: false,
              },
            ],
          ]),
        },
      ],
      {
        imageHash: "hash-1",
        targetLang: "en",
        model: "gemini-2.0-flash",
        provider: "gemini",
      },
    );

    expect(pageOut.sourceLang).toBe("ja");
    expect(pageOut.tokensIn).toBe(100);
    expect(pageOut.tokensOut).toBe(30);
    expect(pageOut.regions).toHaveLength(2);
    expect(pageOut.regions[0]!.shape).toHaveLength(3);
    expect(pageOut.regions[0]!.translated).toBe("Morning");
    expect(pageOut.regions[1]!.kind).toBe("caption"); // preserves detector kind
    expect(pageOut.regions[1]!.translated).toBe("Meanwhile");
  });

  it("assembleHybridBatchPages demuxes multi-page crop results back onto each originating page", () => {
    const pagesInput = [
      {
        imageHash: "page-1",
        detections: [
          { bbox: { x: 0.6, y: 0.1, w: 0.2, h: 0.2 }, kind: "bubble" as const },
          { bbox: { x: 0.1, y: 0.4, w: 0.2, h: 0.2 }, kind: "bubble" as const },
        ],
      },
      {
        imageHash: "page-2",
        detections: [
          { bbox: { x: 0.3, y: 0.2, w: 0.25, h: 0.2 }, kind: "thought" as const },
        ],
      },
    ];
    const plans = [
      {
        width: 500,
        height: 400,
        cells: [
          {
            index: 1,
            pageIndex: 0,
            regionIndex: 0,
            srcX: 0,
            srcY: 0,
            srcW: 100,
            srcH: 100,
            cellX: 0,
            cellY: 0,
            cellW: 100,
            cellH: 124,
            dstX: 0,
            dstY: 24,
            dstW: 100,
            dstH: 100,
          },
          {
            index: 2,
            pageIndex: 0,
            regionIndex: 1,
            srcX: 0,
            srcY: 0,
            srcW: 100,
            srcH: 100,
            cellX: 116,
            cellY: 0,
            cellW: 100,
            cellH: 124,
            dstX: 116,
            dstY: 24,
            dstW: 100,
            dstH: 100,
          },
          {
            index: 3,
            pageIndex: 1,
            regionIndex: 0,
            srcX: 0,
            srcY: 0,
            srcW: 100,
            srcH: 100,
            cellX: 232,
            cellY: 0,
            cellW: 100,
            cellH: 124,
            dstX: 232,
            dstY: 24,
            dstW: 100,
            dstH: 100,
          },
        ],
      },
    ];
    const cropResults = [
      {
        sourceLang: "ja",
        tokensIn: 120,
        tokensOut: 40,
        items: new Map([
          [
            1,
            {
              index: 1,
              original: "いくぞ",
              translated: "Let's go",
              isSfx: false,
            },
          ],
          // index 2 omitted -> empty cell skipped on page 1
          [
            3,
            {
              index: 3,
              original: "まさか…",
              translated: "No way...",
              isSfx: false,
            },
          ],
        ]),
      },
    ];

    const out = assembleHybridBatchPages(pagesInput, plans, cropResults, {
      targetLang: "en",
      model: "deepseek-chat",
      provider: "custom",
    });

    expect(out).toHaveLength(2);
    expect(out[0]!.imageHash).toBe("page-1");
    expect(out[0]!.regions).toHaveLength(1);
    expect(out[0]!.regions[0]!.translated).toBe("Let's go");
    expect(out[1]!.imageHash).toBe("page-2");
    expect(out[1]!.regions).toHaveLength(1);
    expect(out[1]!.regions[0]!.kind).toBe("thought");
    expect(out[1]!.regions[0]!.translated).toBe("No way...");
  });
});
