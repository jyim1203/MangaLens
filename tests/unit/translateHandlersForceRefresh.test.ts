/**
 * Phase 11 §3 — `forceRefresh`, the ⚠ retry's negative-cache bypass.
 *
 * The whole point of the flag is asymmetry, so that is what these pin:
 *  - a live NEGATIVE entry is stepped over (the user asked for this page again,
 *    and otherwise a malformed/refusal verdict replays for its full 10-minute TTL
 *    even across a page reload);
 *  - a POSITIVE hit is still served from cache (re-running a success would
 *    re-spend the user's money for a byte-identical result);
 *  - a `cacheOnly` probe ignores the flag entirely (a probe must never reach the
 *    provider, and one that merely skipped its negative would report `not-cached`
 *    — a lie about a page we do hold a result for).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "@webext-core/fake-browser";

vi.mock("webextension-polyfill", () => ({ default: fakeBrowser }));

vi.mock("../../src/background/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/background/cache")>();
  return { ...actual, cacheLookup: vi.fn(), cacheStorePage: vi.fn(), cacheStoreNegative: vi.fn() };
});

// Keep the provider out of it: we only care which side of the cache branch we
// land on. A miss that reaches the provider resolves to this sentinel page.
// Only `createProvider` is stubbed — `resolveEffectiveModel` stays real because
// buildCacheKey calls it before the lookup we are testing.
vi.mock("../../src/background/providers/factory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/background/providers/factory")>();
  return {
    ...actual,
    createProvider: () => ({
      translatePage: vi.fn().mockResolvedValue({
        imageHash: "abc",
        sourceLang: "ja",
        targetLang: "en",
        regions: [],
        model: "m",
        provider: "anthropic",
        createdAt: 2,
        fromProvider: true,
      }),
    }),
  };
});

// `prepareImage` is the FIRST thing past the cache branch, so "was it called?" is
// the precise, environment-independent way to ask which side of the branch we
// landed on. It rejects here: the miss path beyond this point (canvas decode,
// tile hashing, snap) needs browser APIs node lacks, and none of it is under test
// — the assertions below read the spy, not the result.
vi.mock("../../src/background/imagePrep", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/background/imagePrep")>();
  return {
    ...actual,
    prepareImage: vi.fn().mockRejectedValue(new Error("prep stub: miss path reached")),
  };
});

import {
  createTranslateHandlers,
  resetInflightForTest,
  resetRequestControllersForTest,
  resetSharedAbortsForTest,
  resetTranslationQueueForTest,
} from "../../src/background/translateHandlers";
import { cacheLookup } from "../../src/background/cache";
import { prepareImage } from "../../src/background/imagePrep";
import type { PageTranslation } from "../../src/shared/types";
import type browser from "webextension-polyfill";

const mockLookup = vi.mocked(cacheLookup);
const mockPrep = vi.mocked(prepareImage);
const SENDER = { url: "https://reader.example.com/ch/1" } as browser.Runtime.MessageSender;

const CACHED_PAGE: PageTranslation = {
  imageHash: "abc",
  sourceLang: "ja",
  targetLang: "en",
  regions: [],
  model: "m",
  provider: "anthropic",
  createdAt: 1,
};

function stubImageFetch(): void {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
    ),
  );
}

const negative = () =>
  ({ status: "negative", errorKind: "malformed", message: "bad json" }) as const;

const hit = () =>
  ({
    status: "hit",
    page: CACHED_PAGE,
    record: {
      key: "k",
      imageHash: CACHED_PAGE.imageHash,
      page: CACHED_PAGE,
      bytes: 1,
      createdAt: 0,
      lastAccess: 0,
    },
  }) as const;

describe("translateHandlers — forceRefresh (Phase 11 §3)", () => {
  beforeEach(() => {
    fakeBrowser.reset();
    resetRequestControllersForTest();
    resetSharedAbortsForTest();
    resetInflightForTest();
    resetTranslationQueueForTest();
    mockLookup.mockReset();
    mockPrep.mockClear();
    stubImageFetch();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("WITHOUT forceRefresh a live negative replays the cached failure", async () => {
    mockLookup.mockResolvedValue(negative());
    const handlers = createTranslateHandlers();

    const result = await handlers.translatePage!(
      { imageUrl: "https://x/y.jpg", priority: 0, requestId: "n1" },
      SENDER,
    );

    expect(result).toMatchObject({ ok: false, errorKind: "malformed" });
    expect(mockPrep).not.toHaveBeenCalled(); // never left the cache branch
  });

  it("WITH forceRefresh a live negative falls through to the miss path", async () => {
    mockLookup.mockResolvedValue(negative());
    const handlers = createTranslateHandlers();

    const result = await handlers.translatePage!(
      {
        imageUrl: "https://x/y.jpg",
        priority: 0,
        requestId: "n2",
        forceRefresh: true,
      },
      SENDER,
    );

    // THE assertion: it went past the cached verdict into the real work.
    expect(mockPrep).toHaveBeenCalledTimes(1);
    // And the cached `malformed` is emphatically not what came back.
    expect(result).not.toMatchObject({ errorKind: "malformed", message: "bad json" });
  });

  it("forceRefresh NEVER bypasses a positive hit (no re-spend on a success)", async () => {
    mockLookup.mockResolvedValue(hit());
    const handlers = createTranslateHandlers();

    const result = await handlers.translatePage!(
      {
        imageUrl: "https://x/y.jpg",
        priority: 0,
        requestId: "p1",
        forceRefresh: true,
      },
      SENDER,
    );

    expect(result.ok).toBe(true);
    // The CACHED page (createdAt 1), not the provider's sentinel (createdAt 2).
    const page = (result as { page: PageTranslation & { fromProvider?: boolean } }).page;
    expect(page.createdAt).toBe(1);
    expect(page.fromProvider).toBeUndefined();
    // The decisive one: a hit must never re-enter the (billable) miss path.
    expect(mockPrep).not.toHaveBeenCalled();
  });

  it("a cacheOnly probe ignores forceRefresh and still reports the cached failure", async () => {
    // Both flags together: the probe contract (never call the provider) wins, and
    // the honest answer stays the cached verdict rather than `not-cached`.
    mockLookup.mockResolvedValue(negative());
    const handlers = createTranslateHandlers();

    const result = await handlers.translatePage!(
      {
        imageUrl: "https://x/y.jpg",
        priority: 0,
        requestId: "c1",
        cacheOnly: true,
        forceRefresh: true,
      },
      SENDER,
    );

    expect(result).toMatchObject({ ok: false, errorKind: "malformed" });
    expect(mockPrep).not.toHaveBeenCalled(); // the probe contract held
  });

  it("forceRefresh on a plain miss behaves exactly like a normal miss", async () => {
    mockLookup.mockResolvedValue({ status: "miss" });
    const handlers = createTranslateHandlers();

    await handlers.translatePage!(
      {
        imageUrl: "https://x/y.jpg",
        priority: 0,
        requestId: "m1",
        forceRefresh: true,
      },
      SENDER,
    );

    expect(mockPrep).toHaveBeenCalledTimes(1); // same path a normal miss takes
  });
});
