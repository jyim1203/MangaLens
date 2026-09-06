/**
 * Shadow-DOM overlay manager: one host element per translated image (§7.2).
 *
 * Thin browser shell — every *decision* it makes is delegated to a tested pure
 * helper ({@link regionToPx}, {@link filterRegions}, {@link errorKindToMessage},
 * {@link resolveFontSize} via BubbleBox). It owns the DOM lifecycle: host
 * creation/teardown, position sync, and state (pending / done / error).
 *
 * WHY host appended to `document.body`, not a sibling of the image: inserting a
 * sibling mutates the reader's own layout (`:last-child`, flex/grid item counts)
 * — handoff rule 6 forbids observable interference. WHY an OPEN shadow root:
 * debuggability; `closed` buys nothing against a page that can already see the
 * host node. Styles live only inside each shadow root (never the page document).
 */
import styles from "../styles.css?inline";
import { createLogger } from "../../shared/log";
import { t } from "../../shared/i18n";
import { OVERLAY_HOST_ATTR } from "../../shared/constants";
import type { Settings } from "../../shared/settings";
import type { PageTranslation } from "../../shared/types";
import type { Candidate } from "../scanner";
import { displayedSizeChanged, regionToPx, type PxRect, type Size } from "./geometry";
import { readContentBox } from "./contentBox";
import { filterRegions } from "./regionFilter";
import { computeContainedFillSuppression, trimOverlaps } from "./overlapTrim";
import { computeFallbackCoverRects } from "./coverPad";
import { errorKindToMessage } from "./errorMessages";
import { createSpinnerBadge } from "./spinnerWolf";
import { createShadowMeasurer, renderBubbleBox } from "./BubbleBox";
import { expandPeeked, hitTestRegion, peekRepaintTargets, type PeekHover } from "./peek";
import type { ProviderErrorKind } from "../../shared/types";

const log = createLogger("overlay");

/** Options for {@link OverlayManager}. */
export interface OverlayManagerOptions {
  settings: Settings;
  /** Host page hostname, for the watermark filter (PROMPTS §9). */
  hostname: string;
  /** Called when an overlay notices its image left the DOM (viewport queue then
   *  cancels + unregisters). */
  onImageGone?: (candidateId: string) => void;
  /**
   * Phase 11: the user activated a failed overlay's ⚠ badge (click, Enter or
   * Space) to retry that page. Wired to `ViewportQueue.retry`. Absent ⇒ the badge
   * stays a passive indicator (no affordance, no handlers) — which is exactly what
   * the region-select overlay wants, since a drag-select result has no tracked
   * candidate to re-send.
   */
  onRetry?: (candidate: Candidate) => void;
}

type OverlayState = "pending" | "done" | "error";

interface OverlayEntry {
  candidate: Candidate;
  host: HTMLElement;
  shadow: ShadowRoot;
  container: HTMLElement;
  measureEl: HTMLElement;
  resizeObserver?: ResizeObserver;
  onImgLoad?: () => void;
  state: OverlayState;
  /** Last rendered page, kept so a font/settings change can re-render in place. */
  page?: PageTranslation;
  /** Displayed image size at the last {@link OverlayManager.paint}, so a resize
   *  (window/zoom/re-flow) can re-run layout only when it actually changed
   *  (item 1). Undefined until the entry has been painted at least once. */
  lastPaintedSize?: Size;
  /** Overlay-local pixel rects of the regions drawn at the last paint (post-filter),
   *  in draw order, for peek hover hit-testing (F14). Rebuilt each paint; a peek
   *  index is into THIS array, and paint() re-derives the same order deterministically
   *  (filterRegions is pure), so hit-test and repaint stay aligned. Phase 10 §1:
   *  index-aligned with the raw region arrays — a render failure STILL records its
   *  rect (the push is unconditional), so {@link expandPeeked}'s co-peek runs on the
   *  same index space the hit-test uses. */
  paintedRects?: PxRect[];
}

/**
 * Manages all image overlays for the active page. Satisfies the viewport queue's
 * `OverlaySink` ({@link setPending} / {@link render} / {@link setError} /
 * {@link clear}).
 */
export class OverlayManager {
  private settings: Settings;
  private readonly hostname: string;
  private readonly onImageGone?: (candidateId: string) => void;
  private readonly onRetry?: (candidate: Candidate) => void;
  private readonly entries = new Map<string, OverlayEntry>();
  private started = false;

  /** rAF coalescing state for position syncs (item 1). */
  private syncScheduled = false;
  private rafHandle: number | undefined;

  /** Peek (F14) state. `peekAll` (hotkey/command) reveals the raw art under EVERY
   *  bubble; `peekHover` reveals just the hovered one (plus its co-peeked
   *  neighbours); peekAll dominates. */
  private peekAll = false;
  private peekHover: PeekHover | null = null;
  private lastMouse: { x: number; y: number } | undefined;
  private peekScheduled = false;
  private peekRafHandle: number | undefined;

  // rAF-coalesced peek hover: mousemove fires constantly, so mark dirty and
  // hit-test once per frame (like the position sync), repainting only on an
  // enter/leave transition (peekRepaintTargets).
  private readonly onMouseMove = (e: MouseEvent): void => {
    this.lastMouse = { x: e.clientX, y: e.clientY };
    this.schedulePeek();
  };

  // WHY coalesce through one rAF: the capture-phase scroll listener and every
  // per-image ResizeObserver would otherwise do a getBoundingClientRect + style
  // write *per event*. We instead mark dirty and sync once per frame — one rect
  // read + style write per entry per frame, which also throttles the repaint
  // churn a continuous drag-resize's ResizeObserver loop would produce.
  private readonly onScrollOrResize = (): void => this.scheduleSync();

  constructor(opts: OverlayManagerOptions) {
    this.settings = opts.settings;
    this.hostname = opts.hostname;
    this.onImageGone = opts.onImageGone;
    this.onRetry = opts.onRetry;
  }

  /** Attach the shared scroll/resize listeners. Idempotent. */
  start(): void {
    if (this.started) return;
    this.started = true;
    // One passive listener pair shared by ALL overlays (§7.2 — not per-overlay).
    window.addEventListener("scroll", this.onScrollOrResize, {
      passive: true,
      capture: true,
    });
    window.addEventListener("resize", this.onScrollOrResize, { passive: true });
    // One document-level passive mousemove drives hover-peek (F14). WHY attach
    // unconditionally rather than only "while ≥1 done overlay exists": the
    // handler early-returns when no done entry has painted bubbles, so the extra
    // state of add/removing the listener per transition isn't worth it. No
    // pointer-events change anywhere — peek is purely geometric hit-testing (§7.2).
    window.addEventListener("mousemove", this.onMouseMove, { passive: true });
  }

  /** Show the pending skeleton for a candidate (creating its host if needed). */
  setPending(candidate: Candidate): void {
    const entry = this.ensure(candidate);
    if (!entry) return;
    entry.state = "pending";
    entry.page = undefined;
    this.clearContent(entry);
    const skeleton = document.createElement("div");
    skeleton.className = "mangalens-skeleton";
    entry.container.appendChild(skeleton);
    // Phase 9.8 §2: the spinning wolf badge marks "actively translating" (top-left),
    // distinct from the skeleton's "this page area" shimmer — both stay while pending
    // (deliberate; flagged in PROGRESS). `render`/`setError`/`clear` all rebuild the
    // container via clearContent, so removal is free. Wrapped so a parse failure can
    // never throw out of setPending (rule 5) — the skeleton alone still reads.
    try {
      entry.container.appendChild(createSpinnerBadge(document));
    } catch (err) {
      log.warn("failed to build spinner badge", err);
    }
    this.positionEntry(entry);
  }

  /** Render a finished translation (filters + fits + draws bubbles). */
  render(candidate: Candidate, page: PageTranslation): void {
    const entry = this.ensure(candidate);
    if (!entry) return;
    entry.state = "done";
    entry.page = page;
    this.paint(entry);
  }

  /**
   * Show the ⚠ error badge; `aborted` renders nothing (silent).
   *
   * Phase 11: when {@link OverlayManagerOptions.onRetry} is wired the badge is a
   * real control — hoverable (so its `title` message is finally reachable at all;
   * before Phase 11 the whole overlay tree was `pointer-events: none`, which
   * silently suppressed the tooltip and left `network`/`malformed`/`refusal`/
   * `unknown` as an unexplained red glyph), clickable, focusable, and operable
   * with Enter/Space. The `pointer-events: auto` opt-in lives in `styles.css` on
   * `.mangalens-badge` ALONE — never the container — so §7.2's "the reader site
   * keeps working" contract still holds everywhere else, including the whole
   * pending/done surface. Precedent: `.mangalens-toast` already does this.
   *
   * No badge teardown is needed on retry: the re-send calls {@link setPending},
   * whose `clearContent` rebuilds the container and takes the badge (and its
   * listeners, which die with the element) with it.
   */
  setError(candidate: Candidate, errorKind: ProviderErrorKind): void {
    const message = errorKindToMessage(errorKind);
    if (message === null) {
      // aborted → render nothing; drop any host we may have created.
      this.clear(candidate);
      return;
    }
    const entry = this.ensure(candidate);
    if (!entry) return;
    entry.state = "error";
    entry.page = undefined;
    this.clearContent(entry);
    const badge = document.createElement("div");
    badge.className = "mangalens-badge";
    badge.textContent = "⚠";
    badge.title = message;
    if (this.onRetry) {
      const retryHint = t("errorRetryHint", undefined, "click to retry");
      badge.title = `${message} — ${retryHint}`;
      badge.setAttribute("role", "button");
      // WHY an explicit aria-label rather than leaning on the text content: a
      // screen reader would otherwise announce the bare "⚠" glyph. The label
      // carries the failure AND the affordance, matching the visual tooltip.
      badge.setAttribute("aria-label", badge.title);
      // Focusable so the retry is reachable without a pointer. `role="button"`
      // alone is not operable — hence the keydown mirror below.
      badge.setAttribute("tabindex", "0");
      // `candidate` (not entry.candidate) is what the caller identified; the
      // queue re-checks identity against its own record before re-sending.
      const fire = (): void => {
        // Guard the handler itself (rule 6): an exception must never escape into
        // the host page from a listener we attached to the reader's document.
        try {
          this.onRetry?.(candidate);
        } catch (err) {
          log.warn("retry handler threw", err);
        }
      };
      badge.addEventListener("click", (e) => {
        // The reader's page-forward-on-click must not also fire (§7.2): this is
        // the ONE pixel region where we deliberately take the click, so stop it
        // from reaching the host.
        e.preventDefault();
        e.stopPropagation();
        fire();
      });
      badge.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); // Space must not scroll the reader.
        e.stopPropagation();
        fire();
      });
    }
    entry.container.appendChild(badge);
    this.positionEntry(entry);
  }

  /** Remove a candidate's overlay entirely (teardown). */
  clear(candidate: Candidate): void {
    this.teardownEntry(candidate.id);
  }

  /**
   * Apply new settings. Font/rendering changes re-render existing `done`
   * overlays in place (§7.2 restyle path); the hostname is fixed for the page.
   */
  setSettings(settings: Settings): void {
    this.settings = settings;
    for (const entry of this.entries.values()) {
      if (entry.state === "done" && entry.page) this.paint(entry);
    }
  }

  /** Reposition (and re-paint if resized) every overlay now, synchronously. */
  syncPositions(): void {
    for (const [id, entry] of [...this.entries]) {
      if (!entry.candidate.el.isConnected) {
        // Image left the DOM: tear down and let the queue cancel + unregister.
        this.teardownEntry(id);
        try {
          this.onImageGone?.(id);
        } catch (err) {
          log.warn("onImageGone handler threw", err);
        }
        continue;
      }
      this.syncEntry(entry);
    }
  }

  /**
   * Toggle "peek" on every done overlay (F14 hotkey / `peek-original` command →
   * `togglePeekOriginal` message) — view the raw page / hide all translation
   * overlays. Flips the global flag and repaints every done entry so each bubble
   * goes transparent, revealing the untouched art beneath (and back).
   */
  togglePeekAll(): void {
    this.peekAll = !this.peekAll;
    // WHY reset the hover here: hover state is UNMAINTAINED while peekAll is on
    // (processPeek early-returns, so peekHover is frozen at whatever bubble the
    // pointer was over when peek-all engaged). Toggling peek-all OFF then repaints
    // every done entry consulting that STALE hover — a bubble the pointer left long
    // ago would stay stuck transparent (revealing its art) for a keyboard-only user
    // until the next mousemove happens to re-run the hit-test. Clearing it (both directions is
    // simplest) lets the next real mousemove re-establish a live hover.
    this.peekHover = null;
    for (const entry of this.entries.values()) {
      if (entry.state === "done" && entry.page) this.paint(entry);
    }
  }

  /** Mark the hover peek dirty; hit-test once on the next frame. */
  private schedulePeek(): void {
    if (this.peekScheduled) return;
    this.peekScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      this.peekRafHandle = requestAnimationFrame(() => {
        this.peekRafHandle = undefined;
        this.peekScheduled = false;
        this.processPeek();
      });
    } else {
      this.peekScheduled = false;
      this.processPeek();
    }
  }

  /**
   * Hit-test the last pointer position against every done overlay's painted
   * bubbles and repaint only the entries whose hovered bubble changed
   * ({@link peekRepaintTargets}). A no-op while `peekAll` is on (every bubble is
   * already revealed) or when the pointer is over no bubble and wasn't before.
   */
  private processPeek(): void {
    if (this.peekAll) return; // toggle-all wins; hover would just fight it
    const pt = this.lastMouse;
    if (!pt) return;

    let hover: PeekHover | null = null;
    for (const entry of this.entries.values()) {
      if (entry.state !== "done" || !entry.paintedRects?.length) continue;
      // Hit-test against the DRAWN-BITMAP rect (Phase 7.3), not the element box:
      // paintedRects are overlay-local coords relative to the content box top-left,
      // and hovering the letterbox bar next to the bitmap must NOT count as inside.
      const rect = readContentBox(entry.candidate.el);
      if (!rect) continue;
      const local = { x: pt.x - rect.left, y: pt.y - rect.top };
      if (local.x < 0 || local.y < 0 || local.x > rect.width || local.y > rect.height) {
        continue;
      }
      const idx = hitTestRegion(local, entry.paintedRects);
      if (idx !== null) {
        hover = { entryId: entry.candidate.id, regionIndex: idx };
        break;
      }
    }

    const targets = peekRepaintTargets(this.peekHover, hover);
    this.peekHover = hover;
    for (const id of targets) {
      const entry = this.entries.get(id);
      if (entry && entry.state === "done" && entry.page) this.paint(entry);
    }
  }

  /** Mark positions dirty and flush once on the next animation frame (item 1). */
  private scheduleSync(): void {
    if (this.syncScheduled) return;
    this.syncScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      this.rafHandle = requestAnimationFrame(() => {
        this.rafHandle = undefined;
        this.syncScheduled = false;
        this.syncPositions();
      });
    } else {
      // No rAF (non-browser/test env): fall back to a synchronous sync.
      this.syncScheduled = false;
      this.syncPositions();
    }
  }

  /**
   * Position one entry's host and, if it's a `done` overlay whose displayed size
   * changed since its last paint, re-paint it (item 1). WHY re-paint, not a CSS
   * transform-scale of the container: `auto`-size text must re-fit to the new box
   * and `fixed`-size text must NOT visually scale — only re-running textFit per
   * region gets both right. The size-changed test is the pure
   * {@link displayedSizeChanged}.
   */
  private syncEntry(entry: OverlayEntry): void {
    const contentRect = this.positionEntry(entry);
    if (entry.state !== "done" || !entry.page || !contentRect) return;
    // Key the repaint on the DRAWN-BITMAP size (Phase 7.3): a reader switching Fit
    // Both → Fit Width changes the drawn size even when the element box is stable,
    // and we must re-fit against what we painted with.
    if (
      displayedSizeChanged(entry.lastPaintedSize, {
        w: contentRect.width,
        h: contentRect.height,
      })
    ) {
      this.paint(entry);
    }
  }

  /** Tear down every overlay and drop the shared listeners. */
  stop(): void {
    if (this.rafHandle !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafHandle);
    }
    if (
      this.peekRafHandle !== undefined &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this.peekRafHandle);
    }
    this.rafHandle = undefined;
    this.peekRafHandle = undefined;
    this.syncScheduled = false;
    this.peekScheduled = false;
    // Reset peek so a re-activate starts clean (handoff item 6 / deactivate resets).
    this.peekAll = false;
    this.peekHover = null;
    this.lastMouse = undefined;
    for (const id of [...this.entries.keys()]) this.teardownEntry(id);
    if (this.started) {
      window.removeEventListener("scroll", this.onScrollOrResize, {
        capture: true,
      } as EventListenerOptions);
      window.removeEventListener("resize", this.onScrollOrResize);
      window.removeEventListener("mousemove", this.onMouseMove);
      this.started = false;
    }
  }

  // --- internals -----------------------------------------------------------

  /** Get or create the overlay host for a candidate. Returns null on failure. */
  private ensure(candidate: Candidate): OverlayEntry | null {
    const existing = this.entries.get(candidate.id);
    if (existing) return existing;
    // WHY bail on a disconnected element: a region result (or the page path's narrow
    // render-vs-removal race) can arrive after the reader swapped/removed the image
    // during the multi-second provider round trip. Creating a host for it would append
    // an invisible zero-size node to <body> that only the NEXT scroll/resize position
    // sync reaps — never, if the page doesn't scroll, so it lingers until deactivate.
    // Matches syncPositions' convention (disconnected ⇒ no overlay); all callers
    // already tolerate a null return.
    if (!candidate.el.isConnected) return null;
    try {
      const host = document.createElement("div");
      // Marker the scanner uses to skip our own hosts' style mutations (item 4).
      host.setAttribute(OVERLAY_HOST_ATTR, candidate.id);
      Object.assign(host.style, {
        position: "absolute",
        margin: "0",
        padding: "0",
        border: "0",
        zIndex: "2147483646",
        pointerEvents: "none",
      } satisfies Partial<CSSStyleDeclaration>);

      const shadow = host.attachShadow({ mode: "open" });
      const styleEl = document.createElement("style");
      styleEl.textContent = styles;
      shadow.appendChild(styleEl);

      const container = document.createElement("div");
      container.className = "mangalens-container";
      shadow.appendChild(container);

      // Offscreen measuring element for auto-fit (BubbleBox reads scroll size).
      const measureEl = document.createElement("div");
      Object.assign(measureEl.style, {
        position: "absolute",
        left: "-99999px",
        top: "0",
        visibility: "hidden",
        whiteSpace: "normal",
        wordBreak: "break-word",
        pointerEvents: "none",
      } satisfies Partial<CSSStyleDeclaration>);
      shadow.appendChild(measureEl);

      document.body.appendChild(host);

      const entry: OverlayEntry = {
        candidate,
        host,
        shadow,
        container,
        measureEl,
        state: "pending",
      };

      // Re-sync on the image's own resize + late decode (load changes the rect).
      // Both route through the rAF-batched sync so a `done` overlay re-paints
      // (not just re-positions) when the displayed size changed (item 1).
      if (typeof ResizeObserver !== "undefined") {
        entry.resizeObserver = new ResizeObserver(() => this.scheduleSync());
        entry.resizeObserver.observe(candidate.el);
      }
      if (candidate.el instanceof HTMLImageElement) {
        entry.onImgLoad = () => this.scheduleSync();
        candidate.el.addEventListener("load", entry.onImgLoad);
      }

      this.entries.set(candidate.id, entry);
      this.positionEntry(entry);
      return entry;
    } catch (err) {
      // Fail soft (rule 6): no overlay, but never break the page.
      log.warn("failed to create overlay host", err);
      return null;
    }
  }

  /** Filter → fit → draw the bubbles for a `done` entry. */
  private paint(entry: OverlayEntry): void {
    const page = entry.page;
    if (!page) return;
    this.clearContent(entry);
    // positionEntry returns the DRAWN-BITMAP content rect (Phase 7.3) it just
    // positioned the host to — reuse it as the displayed size so bubbles map onto
    // the bitmap, not the letterboxed element box. Null (unreadable/disconnected)
    // ⇒ nothing to paint against.
    const contentRect = this.positionEntry(entry);
    if (!contentRect) return;

    // filter (view drops) → trim (nudge overlapping neighbours apart, item 3) →
    // paint. Both are pure and deterministic, so paintedRects (indexed by the
    // painted array below) and a later peek hit-test stay aligned — paint()
    // re-derives the same order every time.
    const regions = trimOverlaps(
      filterRegions(page.regions, {
        hostname: this.hostname,
        translateSfx: this.settings.translateSfx,
      }),
    );
    // Phase 9.4 §3: a region whose trimmed draw box is fully contained by
    // another's suppresses its (redundant) fill — the outer fill already covers
    // it. Parallel to `regions`, indexed by the raw region index below; keeps the
    // label. Pure/deterministic, so it stays aligned across repaints.
    const suppressFills = computeContainedFillSuppression(regions);
    const displayedW = contentRect.width;
    const displayedH = contentRect.height;
    // Overlay-local px rects for every region (one bbox→px map per region, §7.2).
    // Computed up front so the §3 cover-pad can clamp each snap-failure bubble
    // against its NEIGHBOURS' rects; snapped/non-bubble entries pass through as-is.
    const rects = regions.map((r) => regionToPx(r.bbox, displayedW, displayedH));
    // Phase 9.5 §3: grow a snap-FAILURE bubble's fallback fill outward toward
    // balloon size, neighbour-clamped so it never spills onto an adjacent region.
    // Parallel to `regions`/`rects`; every other region returns its own rect.
    const coverRects = computeFallbackCoverRects(regions, rects, {
      width: displayedW,
      height: displayedH,
    });
    // Record the CONTENT size we're painting against so a later resize re-paints
    // only when the DRAWN bitmap actually changed (item 1, via displayedSizeChanged
    // in syncEntry — a Fit-Both→Fit-Width flip changes the bitmap size even if the
    // element box is stable).
    entry.lastPaintedSize = { w: displayedW, h: displayedH };
    const makeMeasure = createShadowMeasurer(entry.measureEl, this.settings.font);

    // Phase 10 §1: which regions render transparent (reveal the art). peekAll (the
    // hotkey) reveals every bubble; otherwise expandPeeked resolves the single
    // hovered region PLUS any contained/containing neighbour whose fill would else be
    // left covering the revealed art (co-peek), run on the RAW coverRects so its
    // indices line up with the loop below.
    const hoverIdx =
      !this.peekAll && this.peekHover !== null && this.peekHover.entryId === entry.candidate.id
        ? this.peekHover.regionIndex
        : null;
    const peeked = expandPeeked(hoverIdx, coverRects);

    // Record the painted rects so a peek hover hit-tests and indexes the SAME regions
    // it will repaint (F14). Painted index === raw region index BY CONSTRUCTION: every
    // region pushes its cover rect UNCONDITIONALLY (even one whose render throws), so
    // the hit-test can index straight into this array and expandPeeked's co-peek runs
    // on the same index space.
    const paintedRects: PxRect[] = [];

    for (let i = 0; i < regions.length; i++) {
      const region = regions[i]!;
      const px = rects[i]!;
      // The box draws at its cover rect (§3) — identical to `px` for every
      // snapped/non-bubble region — so peek hit-testing uses that drawn rect too.
      const drawRect = coverRects[i]!;
      // Push BEFORE the render attempt: a thrown region still records its hit-test
      // geometry (the index-alignment invariant), just appends no box — hovering it
      // re-throws the same deterministic skip, fail-soft.
      paintedRects.push(drawRect);
      const peek = this.peekAll || peeked[i] === true;
      try {
        const box = renderBubbleBox(region, px, this.settings.font, makeMeasure, {
          peek,
          suppressFill: suppressFills[i],
          drawRect,
        });
        entry.container.appendChild(box);
      } catch (err) {
        log.warn("failed to render region (skipping)", err);
      }
    }

    entry.paintedRects = paintedRects;
  }

  /**
   * Position an entry's host over its image's DRAWN BITMAP (rect + page scroll
   * offset, §7.2) and RETURN that content rect so {@link paint}/{@link syncEntry}
   * reuse it instead of re-reading (keeps the one-read-per-entry-per-frame budget).
   *
   * Phase 7.3: the target is {@link readContentBox}, the object-fit-aware drawn-
   * bitmap rect, NOT the element box — under `object-fit: contain`/`cover` the
   * bitmap is letterboxed/overflowed inside the element, so the host must cover the
   * bitmap for bubbles (and the skeleton / error badge) to land on the artwork.
   * On a broken read `readContentBox` fails soft to the element rect (rule 4).
   *
   * @returns the content-box client rect used, or null if it couldn't be read.
   */
  private positionEntry(entry: OverlayEntry): PxRect | null {
    try {
      const rect = readContentBox(entry.candidate.el);
      if (!rect) return null;
      // WHY rect + scroll: this assumes the host's containing block is the initial
      // one, anchored at the document origin. That holds while the host is a plain
      // body child, but breaks whenever `<body>`/`<html>` establishes a containing
      // block (e.g. `position: relative` on body, even the UA-default 8 px body
      // margin, or a transform/filter on body). Content-level transforms are fine —
      // the image's rect already reflects them and our host is outside that subtree.
      let left = rect.left + window.scrollX;
      let top = rect.top + window.scrollY;
      Object.assign(entry.host.style, {
        left: `${left}px`,
        top: `${top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      } satisfies Partial<CSSStyleDeclaration>);

      // Item 2 (Phase 5.1): measure the residual error and correct it — robust to
      // every containing-block cause at once, and idempotent (a correct position
      // yields a zero delta, so re-running does nothing). Compares the host's actual
      // rect to the TARGET content rect; with the rAF batching above the extra rect
      // read is once per frame, not per scroll event.
      const hostRect = entry.host.getBoundingClientRect();
      const dx = hostRect.left - rect.left;
      const dy = hostRect.top - rect.top;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        left -= dx;
        top -= dy;
        entry.host.style.left = `${left}px`;
        entry.host.style.top = `${top}px`;
      }
      return rect;
    } catch (err) {
      log.warn("failed to position overlay", err);
      return null;
    }
  }

  /** Remove all child content from an entry's container. */
  private clearContent(entry: OverlayEntry): void {
    entry.container.replaceChildren();
  }

  /** Fully tear down one entry: listeners, observer, and host node. */
  private teardownEntry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    try {
      entry.resizeObserver?.disconnect();
      if (entry.onImgLoad && entry.candidate.el instanceof HTMLImageElement) {
        entry.candidate.el.removeEventListener("load", entry.onImgLoad);
      }
      entry.host.remove();
    } catch (err) {
      log.warn("failed to tear down overlay", err);
    }
  }
}
