import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  BatchLengthError,
  ProviderBase,
  ProviderError,
  type BatchBuildContext,
  type BuildContext,
  type ProviderBaseOptions,
  type ProviderOutput,
  type ProviderRequest,
} from "../../src/background/providers/ProviderBase";
import { REGION_SUFFIX } from "../../src/background/providers/prompt";
import type { ProviderSettings, TranslateJob } from "../../src/shared/types";

/** Load a golden JSON fixture. */
function goldenJson(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/golden/${name}`, import.meta.url), "utf8"),
  );
}

/**
 * A concrete provider for testing the shared engine. Its `extractOutput` simply
 * returns whatever ProviderOutput the (mocked) response body carries, so a test
 * controls the pipeline input directly. It records the userText of every built
 * request so the repair retry can be asserted.
 */
class TestProvider extends ProviderBase {
  protected readonly defaultModel = "test-model";
  readonly userTexts: string[] = [];
  readonly modes: string[] = [];
  readonly temperatures: (number | undefined)[] = [];

  /** Batch requests built, recorded for the batch tests (image count + user text). */
  readonly batchImageCounts: number[] = [];

  protected buildRequest(ctx: BuildContext): ProviderRequest {
    this.userTexts.push(ctx.userText);
    this.modes.push(ctx.mode);
    this.temperatures.push(ctx.temperature);
    return {
      url: "https://test.example/api",
      headers: { Authorization: `Bearer ${ctx.settings.apiKey}` },
      body: { model: ctx.model },
    };
  }

  protected buildBatchRequest(ctx: BatchBuildContext): ProviderRequest {
    this.userTexts.push(ctx.userText);
    this.modes.push(ctx.mode);
    this.temperatures.push(ctx.temperature);
    this.batchImageCounts.push(ctx.images.length);
    return {
      url: "https://test.example/api",
      headers: { Authorization: `Bearer ${ctx.settings.apiKey}` },
      body: { model: ctx.model, images: ctx.images.length },
    };
  }

  protected extractOutput(responseJson: unknown): ProviderOutput {
    return responseJson as ProviderOutput;
  }
}

function makeSettings(overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    provider: "openai",
    apiKey: "sk-test",
    model: "test-model",
    targetLang: "en",
    readingDirection: "auto",
    preserveHonorifics: true,
    translateSfx: false,
    temperature: 0.25,
    ...overrides,
  };
}

function makeJob(overrides: Partial<TranslateJob> = {}): TranslateJob {
  return {
    imageHash: "hash123",
    imageBlob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" }),
    targetLang: "en",
    priority: 0,
    ...overrides,
  };
}

/** A JSON Response as global fetch would resolve. */
function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: init.headers,
  });
}

/** A ProviderOutput carrying a valid single-region page. */
const VALID_OUTPUT: ProviderOutput = {
  kind: "json",
  value: {
    source_lang: "ja",
    regions: [
      { bbox: [0.1, 0.1, 0.2, 0.15], original: "やあ", translated: "Hey", is_sfx: false },
    ],
  },
};

/** Build a provider with an injected fetch (and instant sleep). */
function makeProvider(
  fetchFn: typeof fetch,
  extra: ProviderBaseOptions = {},
): { provider: TestProvider; sleeps: number[] } {
  const sleeps: number[] = [];
  const provider = new TestProvider("openai", {
    fetchFn,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return { provider, sleeps };
}

describe("ProviderBase — translatePage happy path", () => {
  it("returns a PageTranslation from a valid response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(VALID_OUTPUT));
    const { provider } = makeProvider(fetchMock);

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.regions).toHaveLength(1);
    expect(page.regions[0]?.translated).toBe("Hey");
    expect(page.sourceLang).toBe("ja");
    expect(page.provider).toBe("openai");
    expect(page.model).toBe("test-model");
    expect(page.imageHash).toBe("hash123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes provider-reported token usage through to the PageTranslation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ...VALID_OUTPUT,
        usage: { tokensIn: 1234, tokensOut: 56 },
      }),
    );
    const { provider } = makeProvider(fetchMock);

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.tokensIn).toBe(1234);
    expect(page.tokensOut).toBe(56);
  });

  it("sends the settings temperature on the primary request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(VALID_OUTPUT));
    const { provider } = makeProvider(fetchMock);

    await provider.translatePage(
      makeJob(),
      makeSettings({ temperature: 0.3 }),
      new AbortController().signal,
    );

    expect(provider.temperatures).toEqual([0.3]);
  });

  it("threads job.isRegion into the prompt (§4.3 suffix), and omits it otherwise", async () => {
    // Fresh Response per call — a shared instance's body can only be read once.
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(VALID_OUTPUT)));
    const { provider } = makeProvider(fetchMock);

    await provider.translatePage(
      makeJob({ isRegion: true }),
      makeSettings(),
      new AbortController().signal,
    );
    expect(provider.userTexts[0]).toContain(REGION_SUFFIX);

    const { provider: plain } = makeProvider(fetchMock);
    await plain.translatePage(makeJob(), makeSettings(), new AbortController().signal);
    expect(plain.userTexts[0]).not.toContain(REGION_SUFFIX);
  });

  it("remaps tile-local bboxes into full-image space when tileOffset is set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        kind: "json",
        value: {
          source_lang: "ja",
          regions: [{ bbox: [0, 0, 0.2, 0.2], original: "x", translated: "X", is_sfx: false }],
        },
      }),
    );
    const { provider } = makeProvider(fetchMock);

    const page = await provider.translatePage(
      makeJob({ tileOffset: { x: 0, y: 0.5, w: 1, h: 0.5 } }),
      makeSettings(),
      new AbortController().signal,
    );

    // y lifted by the tile's y-offset (0.5), h scaled by the tile height (0.5).
    expect(page.regions[0]?.bbox).toEqual({ x: 0, y: 0.5, w: 0.2, h: 0.1 });
  });
});

describe("ProviderBase — auth / abort guards (before any fetch)", () => {
  it("throws auth without calling fetch when no API key is set", async () => {
    const fetchMock = vi.fn();
    const { provider } = makeProvider(fetchMock);
    await expect(
      provider.translatePage(
        makeJob(),
        makeSettings({ apiKey: "" }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: "auth" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws aborted without calling fetch when the signal already fired", async () => {
    const fetchMock = vi.fn();
    const { provider } = makeProvider(fetchMock);
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.translatePage(makeJob(), makeSettings(), controller.signal),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ProviderBase — §3 dead-signal guard at callOnce (never fetch on a dead signal)", () => {
  /**
   * A provider whose `buildRequest` aborts a controller — simulating a cancel that
   * lands AFTER `translatePage`'s entry `throwIfAborted` (the signal was live then)
   * but BEFORE `callOnce` reaches `fetch`. `onBuild` fires each build so a test can
   * choose to abort on the primary build or only on the repair re-entry.
   */
  class LateAbortProvider extends TestProvider {
    onBuild: () => void = () => {};
    protected override buildRequest(ctx: BuildContext): ProviderRequest {
      this.onBuild();
      return super.buildRequest(ctx);
    }
  }

  it("does not call fetch when the signal aborts between entry and callOnce (primary path)", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(VALID_OUTPUT));
    const provider = new LateAbortProvider("openai", {
      fetchFn: fetchMock,
      sleep: async () => {},
    });
    provider.onBuild = () => controller.abort(); // dies just before callOnce's guard

    await expect(
      provider.translatePage(makeJob(), makeSettings(), controller.signal),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(fetchMock).not.toHaveBeenCalled(); // the guard prevented the ghost request
  });

  it("does not call fetch on the repair re-entry when the signal aborts after the primary (repair path)", async () => {
    const controller = new AbortController();
    // Primary returns malformed text → a repair retry is attempted; the signal
    // aborts before the repair build, so the repair fetch must never fire.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ kind: "text", value: "not json at all" }));
    const provider = new LateAbortProvider("openai", {
      fetchFn: fetchMock,
      sleep: async () => {},
    });
    let builds = 0;
    provider.onBuild = () => {
      builds += 1;
      if (builds === 2) controller.abort(); // abort just before the repair's fetch
    };

    await expect(
      provider.translatePage(makeJob(), makeSettings(), controller.signal),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // primary only — no repair fetch
  });
});

describe("ProviderBase — HTTP error mapping", () => {
  it("maps 401 to auth and does not retry", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, { status: 401 }));
    const { provider } = makeProvider(fetchMock);
    await expect(
      provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "auth", status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("maps a 5xx to network", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, { status: 503 }));
    const { provider } = makeProvider(fetchMock);
    await expect(
      provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "network", status: 503 });
  });

  it("maps a fetch throw to network and an AbortError to aborted", async () => {
    const netMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const { provider: p1 } = makeProvider(netMock);
    await expect(
      p1.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "network" });

    const abortMock = vi.fn().mockRejectedValue(new DOMException("x", "AbortError"));
    const { provider: p2 } = makeProvider(abortMock);
    await expect(
      p2.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "aborted" });
  });

  it("surfaces a provider refusal without retrying", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ kind: "refusal", message: "declined" }));
    const { provider } = makeProvider(fetchMock);
    await expect(
      provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "refusal" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("ProviderBase — rate-limit backoff", () => {
  it("retries 429s on the backoff ladder then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse({}, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider, sleeps } = makeProvider(fetchMock, {
      backoffMs: [2000, 8000, 30000],
    });

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.regions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([2000, 8000]);
  });

  it("honors a retry-after header over the fixed ladder", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({}, { status: 429, headers: { "retry-after": "5" } }),
      )
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider, sleeps } = makeProvider(fetchMock);

    await provider.translatePage(makeJob(), makeSettings(), new AbortController().signal);
    expect(sleeps).toEqual([5000]);
  });

  it("caps an absurd retry-after at MAX_RETRY_AFTER_MS (edge: hour-long header)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({}, { status: 429, headers: { "retry-after": "3600" } }),
      )
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider, sleeps } = makeProvider(fetchMock);

    await provider.translatePage(makeJob(), makeSettings(), new AbortController().signal);
    expect(sleeps).toEqual([60_000]);
  });

  it("treats a 529 overloaded response like a rate limit and retries", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, { status: 529 }))
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider, sleeps } = makeProvider(fetchMock);

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.regions).toHaveLength(1);
    expect(sleeps).toEqual([2000]); // first ladder step
  });

  it("gives up after exhausting the ladder", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, { status: 429 }));
    const { provider, sleeps } = makeProvider(fetchMock, { backoffMs: [10, 20] });
    await expect(
      provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "rate-limit" });
    // 2 backoff waits, then a 3rd failing attempt with no wait left.
    expect(sleeps).toEqual([10, 20]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("ProviderBase — network/5xx transient retry (Phase 11 §4)", () => {
  it("retries a fetch throw and succeeds on the second attempt", async () => {
    // The headline case: a one-second connection blip mid-chapter. Before Phase 11
    // nothing retried this and the page kept a permanent ⚠.
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("NetworkError when attempting to fetch"))
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider, sleeps } = makeProvider(fetchMock);

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.regions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]); // first ladder rung
  });

  it("retries a 5xx (mapHttpError folds it into `network`) and succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider, sleeps } = makeProvider(fetchMock);

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.regions).toHaveLength(1);
    expect(sleeps).toEqual([2000]);
  });

  it("stops at NETWORK_RETRY_ATTEMPTS — shorter than the rate-limit ladder", async () => {
    // WHY capped at 2 while rate-limit gets 3: a 429 tells us WHEN the provider
    // will be ready; a transport fault promises nothing, and each attempt
    // re-uploads the whole image against the caller's timeout budget.
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("down"));
    const { provider, sleeps } = makeProvider(fetchMock, {
      backoffMs: [10, 20, 30],
    });

    await expect(
      provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "network" });

    expect(sleeps).toEqual([10, 20]); // 2 waits, NOT the third rung
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it("never retries the deterministic kinds (auth / 4xx unknown)", async () => {
    // Repeating these just re-spends on the same verdict.
    for (const [status, kind] of [
      [401, "auth"],
      [403, "auth"],
      [400, "unknown"],
    ] as const) {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, { status }));
      const { provider, sleeps } = makeProvider(fetchMock);
      await expect(
        provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
      ).rejects.toMatchObject({ kind });
      expect(sleeps).toEqual([]);
      // 400 re-enters callOnce once for the downgrade probe; neither is a backoff.
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
    }
  });

  it("does not retry an abort (it is control flow, not a transient fault)", async () => {
    const err = new DOMException("aborted", "AbortError");
    const fetchMock = vi.fn().mockRejectedValue(err);
    const { provider, sleeps } = makeProvider(fetchMock);

    await expect(
      provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(sleeps).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps separate budgets: a rate-limit does not consume the network allowance", async () => {
    // Sharing one counter would let a couple of 429s silently eat the network
    // budget for a request that then hits one transport fault.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, { status: 429 }))
      .mockRejectedValueOnce(new TypeError("blip"))
      .mockRejectedValueOnce(new TypeError("blip"))
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider, sleeps } = makeProvider(fetchMock, {
      backoffMs: [10, 20, 30],
    });

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.regions).toHaveLength(1);
    // 429 took rung 0; the two network failures took rungs 0 and 1 of their OWN
    // budget — all four attempts ran.
    expect(sleeps).toEqual([10, 10, 20]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("aborting during a network backoff rejects promptly (sleep honors the signal)", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("down"));
    const controller = new AbortController();
    const provider = new TestProvider("openai", {
      fetchFn: fetchMock,
      // A sleep that aborts instead of waiting out the rung — the real
      // defaultSleep rejects on the signal the same way.
      sleep: async () => {
        controller.abort();
        throw new ProviderError("aborted", "aborted");
      },
    });

    await expect(
      provider.translatePage(makeJob(), makeSettings(), controller.signal),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // no second attempt after the abort
  });
});

describe("ProviderBase — malformed repair retry", () => {
  it("retries once with a repair nudge when the first response is malformed", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ kind: "text", value: "not json at all" }))
      .mockResolvedValueOnce(jsonResponse(VALID_OUTPUT));
    const { provider } = makeProvider(fetchMock);

    const page = await provider.translatePage(
      makeJob(),
      makeSettings(),
      new AbortController().signal,
    );

    expect(page.regions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The second request carried the repair instruction at temperature 0
    // (PROMPTS.md §6.4: deterministic repair pass).
    expect(provider.userTexts).toHaveLength(2);
    expect(provider.userTexts[1]).toContain("not valid JSON");
    expect(provider.temperatures).toEqual([0.25, 0]);
  });

  it("propagates malformed when the repair attempt also fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ kind: "text", value: "still garbage" }));
    const { provider } = makeProvider(fetchMock);

    await expect(
      provider.translatePage(makeJob(), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "malformed" });
    expect(fetchMock).toHaveBeenCalledTimes(2); // one primary + one repair
  });
});

describe("ProviderBase — translateBatch (F12, §4.2)", () => {
  /** N single-tile jobs with distinct imageHashes (h0..h{n-1}). */
  function makeBatchJobs(n: number): TranslateJob[] {
    return Array.from({ length: n }, (_, i) =>
      makeJob({ imageHash: `h${i}` }),
    );
  }

  /** A ProviderOutput wrapping a batch body (TestProvider returns it verbatim). */
  function batchOutput(pagesBody: unknown, usage?: { tokensIn: number; tokensOut: number }): ProviderOutput {
    return { kind: "json", value: pagesBody, usage } as ProviderOutput;
  }

  it("parses a 3-page batch → 3 sanitized PageTranslations in order (golden)", async () => {
    const body = goldenJson("batch_3_pages.json");
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(batchOutput(body)));
    const { provider } = makeProvider(fetchMock);

    const pages = await provider.translateBatch(
      makeBatchJobs(3),
      makeSettings(),
      new AbortController().signal,
    );

    expect(pages).toHaveLength(3);
    // Order preserved + stamped with each job's own imageHash.
    expect(pages.map((p) => p.imageHash)).toEqual(["h0", "h1", "h2"]);
    expect(pages[0]!.regions.map((r) => r.translated)).toEqual(["Morning", "Let's go"]);
    expect(pages[1]!.regions).toHaveLength(3);
    expect(pages[2]!.regions[0]!.translated).toBe("We did it!");
    expect(pages.every((p) => p.sourceLang === "ja")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1); // ONE HTTP request for all 3
  });

  it("sends N image blocks + the batch user text in ONE request", async () => {
    const body = goldenJson("batch_3_pages.json");
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(batchOutput(body)));
    const { provider } = makeProvider(fetchMock);

    await provider.translateBatch(makeBatchJobs(3), makeSettings(), new AbortController().signal);

    expect(provider.batchImageCounts).toEqual([3]);
    expect(provider.userTexts[0]).toContain("Translate these 3 pages");
  });

  it("throws BatchLengthError when pages.length !== n (no repair retry)", async () => {
    const body = goldenJson("batch_wrong_length.json"); // 2 pages
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(batchOutput(body)));
    const { provider } = makeProvider(fetchMock);

    await expect(
      provider.translateBatch(makeBatchJobs(3), makeSettings(), new AbortController().signal),
    ).rejects.toBeInstanceOf(BatchLengthError);
    // Wrong length is NOT malformed → no whole-batch repair retry.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("splits the aggregate usage evenly across members, summing EXACTLY to the total", async () => {
    const body = goldenJson("batch_3_pages.json");
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(batchOutput(body, { tokensIn: 100, tokensOut: 10 })));
    const { provider } = makeProvider(fetchMock);

    const pages = await provider.translateBatch(
      makeBatchJobs(3),
      makeSettings(),
      new AbortController().signal,
    );

    // Remainder on the first → [34,33,33] sums to 100 exactly (no loss/double count).
    expect(pages.map((p) => p.tokensIn)).toEqual([34, 33, 33]);
    expect(pages.reduce((s, p) => s + (p.tokensIn ?? 0), 0)).toBe(100);
    expect(pages.map((p) => p.tokensOut)).toEqual([4, 3, 3]);
  });

  it("runs ONE whole-batch repair retry on malformed JSON, then propagates", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ kind: "text", value: "not json at all" }));
    const { provider } = makeProvider(fetchMock);

    await expect(
      provider.translateBatch(makeBatchJobs(2), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "malformed" });
    expect(fetchMock).toHaveBeenCalledTimes(2); // primary + one repair
    expect(provider.userTexts[1]).toContain("not valid JSON");
  });

  it("surfaces a batch refusal as a refusal ProviderError (caller splits)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ kind: "refusal", message: "declined" }));
    const { provider } = makeProvider(fetchMock);

    await expect(
      provider.translateBatch(makeBatchJobs(2), makeSettings(), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "refusal" });
  });

  it("fails with auth (no split) when the key is missing, and returns [] for zero jobs", async () => {
    const fetchMock = vi.fn();
    const { provider } = makeProvider(fetchMock);
    await expect(
      provider.translateBatch(makeBatchJobs(2), makeSettings({ apiKey: "" }), new AbortController().signal),
    ).rejects.toMatchObject({ kind: "auth" });
    expect(await provider.translateBatch([], makeSettings(), new AbortController().signal)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
