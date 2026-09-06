/**
 * Phase 11 §2 — `ViewportQueue.retry`, the ⚠ badge's re-send path.
 *
 * Kept in its own file rather than bolted onto `viewportQueue.test.ts` (1922
 * lines) or `viewportWindow.test.ts`: retry is a single small seam with its own
 * hazards, and those two already overlap enough that the Phase 11 review called
 * the partition out.
 *
 * The hazards under test, in the order the handoff ranks them:
 *  1. it must NOT arm or disarm the translate-all intent (the 9.6/9.8/9.9/10 seam);
 *  2. it must reset the `requested` wedge the error branch leaves behind, or the
 *     click is a silent no-op;
 *  3. it must bypass the anchored reading window (a gesture is not automatic spend);
 *  4. it must refuse a candidate that is gone or has been replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "@webext-core/fake-browser";

vi.mock("webextension-polyfill", () => ({ default: fakeBrowser }));
vi.mock("../../src/shared/messages", () => ({ sendToBackground: vi.fn() }));

import { createViewportQueue, type OverlaySink } from "../../src/content/viewportQueue";
import { sendToBackground } from "../../src/shared/messages";
import type { Candidate } from "../../src/content/scanner";

const mockSend = vi.mocked(sendToBackground);
const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Minimal fake IntersectionObserver (same shape as the sibling suites). */
class FakeIO {
  static instances: FakeIO[] = [];
  observeLog: Element[] = [];
  unobserveLog: Element[] = [];
  constructor(
    readonly cb: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit,
  ) {
    FakeIO.instances.push(this);
  }
  observe(el: Element): void {
    this.observeLog.push(el);
  }
  unobserve(el: Element): void {
    this.unobserveLog.push(el);
  }
  disconnect(): void {}
  fire(el: Element, isIntersecting: boolean): void {
    this.cb(
      [{ target: el, isIntersecting } as unknown as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

function fakeOverlay(): OverlaySink {
  return { setPending: vi.fn(), render: vi.fn(), setError: vi.fn(), clear: vi.fn() };
}

function fakeEl(): Element {
  // `height` is load-bearing: the tier-0 confirmation pass measures the visible
  // overlap against CONFIRM_MIN_OVERLAP_PX, so a rect without it never confirms
  // and no AUTOMATIC send ever fires (retry, which bypasses confirmation, would
  // still work — hence the sibling suites' `rect()` helper carries it too).
  return {
    compareDocumentPosition: () => 2,
    getBoundingClientRect: () => ({
      top: 0,
      bottom: 600,
      left: 0,
      right: 800,
      height: 600,
    }),
  } as unknown as Element;
}

const VIEWPORT = { w: 1366, h: 768 };

describe("viewportQueue — retry() (Phase 11 §2)", () => {
  beforeEach(() => {
    FakeIO.instances = [];
    mockSend.mockReset();
    mockSend.mockReturnValue(new Promise<never>(() => {})); // sends hang unless overridden
    vi.stubGlobal(
      "Node",
      Object.assign(function Node() {}, { DOCUMENT_POSITION_FOLLOWING: 4 }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const cand = (id: string, el = fakeEl()): Candidate => ({
    id,
    el,
    url: `https://x/${id}.jpg`,
  });

  function makeQueue(overlay: OverlaySink, autoEnqueue = false, prefetchAhead = 0) {
    return createViewportQueue({
      overlay,
      prefetchAhead,
      autoEnqueue,
      hydrate: false,
      makeRequestId: () => "rq",
      confirmDelayMs: 0,
      getViewport: () => VIEWPORT,
      createObserver: (cb, options) =>
        new FakeIO(cb, options) as unknown as IntersectionObserver,
    });
  }

  const sends = () => mockSend.mock.calls.filter((c) => c[0] === "translatePage");
  const sentUrls = () => sends().map((c) => (c[1] as { imageUrl: string }).imageUrl);
  const lastPayload = () =>
    sends()[sends().length - 1]?.[1] as {
      imageUrl: string;
      priority: number;
      forceRefresh?: boolean;
    };

  // --- Hazard 1: the translate-all intent must be untouched -----------------

  it("does NOT arm the translate-all intent (a later registration stays quiet)", async () => {
    // On a non-auto site nothing auto-sends; an ARMED intent is exactly what would
    // make a later-registered candidate dispatch on its own. So: retry one page,
    // then register a fresh one and assert it stays put.
    const a = cand("a");
    const queue = makeQueue(fakeOverlay());
    queue.register(a);

    queue.retry(a);
    await tick();
    expect(sentUrls()).toEqual(["https://x/a.jpg"]);

    queue.register(cand("b"));
    await tick();
    // Still just the retried page — the retry bought exactly one send.
    expect(sentUrls()).toEqual(["https://x/a.jpg"]);
    queue.stop();
  });

  it("does NOT disarm an armed translate-all intent", async () => {
    // The mirror hazard: requestAll arms the page-scoped intent, and a retry in the
    // middle of a translate-all must not revoke it (pause/stop are the only things
    // that may). Observed the same way — a later registration must STILL auto-send.
    const a = cand("a");
    const queue = makeQueue(fakeOverlay());
    queue.register(a);
    queue.requestAll();
    await tick();
    const afterAll = sentUrls().length;

    queue.retry(a);
    await tick();

    queue.register(cand("late"));
    await tick();
    expect(sentUrls()).toContain("https://x/late.jpg"); // intent survived the retry
    expect(sentUrls().length).toBeGreaterThan(afterAll);
    queue.stop();
  });

  // --- Hazard 2: the `requested` wedge --------------------------------------

  it("resets the requested wedge a provider error leaves behind (else a silent no-op)", async () => {
    // The error branch of sendTranslate leaves `requested: true` and only clears
    // requestId; sendTranslate early-returns on that flag. Without retry()'s reset
    // this second send never happens — the exact silent-no-op this test pins.
    mockSend.mockResolvedValue({ ok: false, errorKind: "network" });
    const a = cand("a");
    const overlay = fakeOverlay();
    const queue = makeQueue(overlay, true, 0);
    queue.register(a);

    const [visible] = FakeIO.instances;
    visible!.fire(a.el, true);
    await tick();
    expect(sends()).toHaveLength(1);
    expect(overlay.setError).toHaveBeenCalledWith(a, "network");

    queue.retry(a);
    await tick();
    expect(sends()).toHaveLength(2); // the wedge was cleared
    queue.stop();
  });

  it("sends at priority 0 with forceRefresh (outranks prefetch; skips a cached failure)", async () => {
    const a = cand("a");
    const queue = makeQueue(fakeOverlay());
    queue.register(a);

    queue.retry(a);
    await tick();
    expect(lastPayload()).toMatchObject({
      imageUrl: "https://x/a.jpg",
      priority: 0,
      forceRefresh: true,
    });
    queue.stop();
  });

  it("a NORMAL send omits forceRefresh entirely (pre-11 message shape preserved)", async () => {
    const a = cand("a");
    const queue = makeQueue(fakeOverlay(), true, 0);
    queue.register(a);

    const [visible] = FakeIO.instances;
    visible!.fire(a.el, true);
    await tick();
    expect(sends()).toHaveLength(1);
    expect(lastPayload()).not.toHaveProperty("forceRefresh");
    queue.stop();
  });

  // --- Hazard 3: the anchored window must not swallow a gesture -------------

  it("bypasses the anchored reading window (no confirmed anchor still sends)", async () => {
    // Cold open with prefetchAhead 0 and nothing confirmed: an automatic send here
    // is suppressed by the §8 window gate. A user gesture must not be.
    const a = cand("a");
    const b = cand("b");
    const queue = makeQueue(fakeOverlay(), true, 0);
    queue.register(a);
    queue.register(b);
    expect(sends()).toHaveLength(0); // nothing automatic has fired

    queue.retry(b); // the LATER page, well outside any window
    await tick();
    expect(sentUrls()).toEqual(["https://x/b.jpg"]);
    queue.stop();
  });

  // --- Hazard 4: identity ---------------------------------------------------

  it("is a no-op for an unregistered candidate (scrolled away / torn down)", async () => {
    const a = cand("a");
    const queue = makeQueue(fakeOverlay());
    queue.register(a);
    queue.unregister(a);

    queue.retry(a);
    await tick();
    expect(sends()).toHaveLength(0);
    queue.stop();
  });

  it("is a no-op when the element was recycled to a different candidate id", async () => {
    // MangaDex recycles <img> elements: the badge the user clicked may belong to a
    // candidate whose element now hosts a different page. Re-sending would paint
    // the wrong translation over it.
    const el = fakeEl();
    const stale = cand("stale", el);
    const fresh = cand("fresh", el);
    const queue = makeQueue(fakeOverlay());
    queue.register(fresh); // the element's CURRENT candidate

    queue.retry(stale); // clicked from the stale overlay
    await tick();
    expect(sends()).toHaveLength(0);
    queue.stop();
  });

  it("never resurrects a candidate after stop()", async () => {
    const a = cand("a");
    const queue = makeQueue(fakeOverlay());
    queue.register(a);
    queue.stop();

    queue.retry(a);
    await tick();
    expect(sends()).toHaveLength(0);
  });

  // --- Pause interaction ----------------------------------------------------

  it("does not send while paused, and leaves nothing wedged for resume", async () => {
    const a = cand("a");
    const queue = makeQueue(fakeOverlay(), true, 0);
    queue.register(a);
    await queue.setPaused(true);
    mockSend.mockClear();
    mockSend.mockReturnValue(new Promise<never>(() => {}));

    queue.retry(a);
    await tick();
    expect(sends()).toHaveLength(0); // sendTranslate's pause gate held

    // Resume re-observes unrequested candidates — the retry must have left the
    // record in exactly that state (not stuck at requested: true).
    await queue.setPaused(false);
    const [visible] = FakeIO.instances;
    visible!.fire(a.el, true);
    await tick();
    expect(sentUrls()).toEqual(["https://x/a.jpg"]);
    queue.stop();
  });
});
