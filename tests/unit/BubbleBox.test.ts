// @vitest-environment jsdom
/**
 * Phase 9.1 §6/§7 + Phase 9.2 DOM assertions for BubbleBox (the thin render
 * shell). Kept minimal per house style — the pure decisions live in
 * shapePath.test.ts/textFit.test.ts; here we only check the layering (fill under
 * every label), the fillColor-gated ellipse fallback, and the narrow-rect widen
 * call-site wiring, which the pure tables can't express.
 */
import { describe, expect, it } from "vitest";
import {
  createShadowMeasurer,
  effectiveFillOpacity,
  renderBubbleBox,
} from "../../src/content/overlay/BubbleBox";
import type { FontSettings } from "../../src/shared/settings";
import type { PxRect } from "../../src/content/overlay/geometry";
import type { TranslatedRegion } from "../../src/shared/types";

const FONT: FontSettings = {
  family: "system-ui, sans-serif",
  sizeMode: "auto",
  fixedSizePx: 16,
  minSizePx: 8,
  maxSizePx: 40,
  color: "#111111",
  stroke: true,
  strokeColor: "#ffffff",
  bubbleFillColor: "#ffffff",
  bubbleFillOpacity: 0.92,
};

/** A measure factory that always "fits" so a label element is always produced. */
const makeMeasure = () => () => ({ w: 10, h: 10 });

/** A square 100×100 rect (aspect 1 → "roundish" for the §7 ellipse table). */
const RECT: PxRect = { left: 0, top: 0, width: 100, height: 100 };

function region(overrides: Partial<TranslatedRegion> = {}): TranslatedRegion {
  return {
    bbox: { x: 0, y: 0, w: 0.5, h: 0.5 },
    original: "こんにちは",
    translated: "Hello",
    isSfx: false,
    kind: "bubble",
    ...overrides,
  };
}

const SQUARE_SHAPE: Array<[number, number]> = [
  [0.05, 0.05],
  [0.45, 0.05],
  [0.45, 0.45],
  [0.05, 0.45],
];

describe("BubbleBox — §6 fill/label layering", () => {
  it("puts the fill at z-index 1, the label at z-index 2, and leaves the box's z-index unset", () => {
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure);
    const fill = box.children[0] as HTMLElement;
    const labelHost = box.children[1] as HTMLElement; // label (no shape → direct child)
    expect(fill.style.zIndex).toBe("1");
    expect(labelHost.style.zIndex).toBe("2");
    expect(box.style.zIndex).toBe(""); // auto — the box must NOT form a stacking context
  });

  it("keeps the layering even when legacy shape points are present (Phase 12.1 feathered fill)", () => {
    const box = renderBubbleBox(
      region({ shape: SQUARE_SHAPE, fillColor: "#ffffff" }),
      RECT,
      FONT,
      makeMeasure,
    );
    const fill = box.children[0] as HTMLElement;
    const label = box.children[1] as HTMLElement;
    expect(fill.style.zIndex).toBe("1");
    expect(fill.style.clipPath).toBe(""); // no hard polygon clip-path
    expect(label.style.zIndex).toBe("2");
    expect(box.style.zIndex).toBe("");
  });
});

describe("BubbleBox — Phase 9.2 narrow-rect rescue", () => {
  // Fixed-advance measurer that emulates the shadow measurer: at a normal box
  // width it wraps (break-word: width clamps to the box, height grows in lines);
  // at the huge probe width it reports the longest word's UNBROKEN extent.
  const ADVANCE = 0.6;
  const wordMeasure = (boxW: number) => (text: string, px: number) => {
    const longest = Math.max(0, ...text.split(/\s+/).map((w) => w.length));
    if (boxW >= 1000) return { w: longest * px * ADVANCE, h: px * 1.2 };
    const totalW = text.length * px * ADVANCE;
    return {
      w: Math.min(totalW, boxW),
      h: px * 1.2 * Math.max(1, Math.ceil(totalW / boxW)),
    };
  };

  // Roundish 100x100 bubble shrinks inner width to 88 / sqrt(2) ≈ 62.23 px.
  const ELLIPSE_INNER_W = 88 * Math.SQRT1_2;

  it("widens the label to the capped ellipse width when the longest word can't fit", () => {
    const box = renderBubbleBox(
      region({ fillColor: "#ffffff", translated: "Extraordinary" }),
      RECT,
      FONT,
      wordMeasure,
    );
    const label = box.children[1] as HTMLElement;
    expect(parseFloat(label.style.width)).toBeCloseTo(78, 5);
  });

  it("keeps the ellipse inner rect when every word fits it (no gratuitous widening)", () => {
    const box = renderBubbleBox(
      region({ fillColor: "#ffffff", translated: "No." }),
      RECT,
      FONT,
      wordMeasure,
    );
    const label = box.children[1] as HTMLElement;
    expect(parseFloat(label.style.width)).toBeCloseTo(ELLIPSE_INNER_W, 5);
  });

  it("caps a fitting word to a small size in the narrow rect — does NOT widen (9.3)", () => {
    // "Besides" (7 glyphs) fits ~62.23 px unbroken up to 14 px (7·0.6·14 = 58.8 ≤ 62.23).
    const box = renderBubbleBox(
      region({ fillColor: "#ffffff", translated: "Besides" }),
      RECT,
      FONT,
      wordMeasure,
    );
    const label = box.children[1] as HTMLElement;
    expect(parseFloat(label.style.width)).toBeCloseTo(ELLIPSE_INNER_W, 5);
    expect(parseFloat(label.style.fontSize)).toBe(14);
  });

  it("widens AND caps when the word can't fit even at minPx (9.3 fallback)", () => {
    // "Extraordinary" (13) overflows 62.23 px at minPx 8 → widen to 78 px (ellipse cap), then 10 px fits.
    const box = renderBubbleBox(
      region({ fillColor: "#ffffff", translated: "Extraordinary" }),
      RECT,
      FONT,
      wordMeasure,
    );
    const label = box.children[1] as HTMLElement;
    expect(parseFloat(label.style.width)).toBeCloseTo(78, 5);
    expect(parseFloat(label.style.fontSize)).toBe(10);
  });
});

describe("BubbleBox — Phase 9.4 §1 effectiveFillOpacity (opaque snap-failure fallback)", () => {
  it("a bubble whose snap accepted no blob (undefined fillColor) → opaque 1", () => {
    expect(effectiveFillOpacity("bubble", undefined, 0.92)).toBe(1);
  });

  it("a thought bubble with no fillColor also → opaque 1", () => {
    expect(effectiveFillOpacity("thought", undefined, 0.92)).toBe(1);
  });

  it("a successfully-snapped bubble (fillColor set) keeps the user opacity", () => {
    expect(effectiveFillOpacity("bubble", "#ffffff", 0.92)).toBe(0.92);
  });

  it("non-bubble kinds with no fillColor keep the user opacity (art stays visible)", () => {
    expect(effectiveFillOpacity("sfx", undefined, 0.92)).toBe(0.92);
    expect(effectiveFillOpacity("caption", undefined, 0.92)).toBe(0.92);
    expect(effectiveFillOpacity(undefined, undefined, 0.92)).toBe(0.92);
  });

  it("is deterministic", () => {
    expect(effectiveFillOpacity("bubble", undefined, 0.5)).toBe(
      effectiveFillOpacity("bubble", undefined, 0.5),
    );
  });

  it("renders a fallback bubble's fill node fully opaque", () => {
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure); // bubble, no fillColor
    const fill = box.children[0] as HTMLElement;
    expect(fill.style.opacity).toBe("1");
  });

  it("renders a snapped bubble's fill node at the user opacity", () => {
    const box = renderBubbleBox(region({ fillColor: "#ffffff" }), RECT, FONT, makeMeasure);
    const fill = box.children[0] as HTMLElement;
    expect(fill.style.opacity).toBe("0.92");
  });

  it("renders an SFX fallback at the user opacity (never whited out)", () => {
    const box = renderBubbleBox(region({ kind: "sfx" }), RECT, FONT, makeMeasure);
    const fill = box.children[0] as HTMLElement;
    expect(fill.style.opacity).toBe("0.92");
  });
});

describe("BubbleBox — Phase 9.4 §3 suppressFill (contained-fill suppression)", () => {
  it("omits the fill node but still paints the label when suppressFill is set", () => {
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure, { suppressFill: true });
    // No fill node — the only child is the label.
    expect(box.children.length).toBe(1);
    const label = box.children[0] as HTMLElement;
    expect(label.style.zIndex).toBe("2"); // it's the label, not a fill
    expect(label.textContent).toBe("Hello");
  });

  it("draws the fill node by default (suppressFill unset)", () => {
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure);
    expect(box.children.length).toBe(2); // fill + label
    expect((box.children[0] as HTMLElement).style.zIndex).toBe("1");
  });
});

describe("BubbleBox — Phase 9.5 §3 drawRect (fallback cover-pad geometry)", () => {
  it("lays the box out at the supplied cover rect (wider fill + larger text rect)", () => {
    const drawRect: PxRect = { left: 10, top: 10, width: 150, height: 150 };
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure, { drawRect });
    // The box element uses the cover rect, not the (smaller) region px rect.
    expect(box.style.left).toBe("10px");
    expect(box.style.top).toBe("10px");
    expect(box.style.width).toBe("150px");
    expect(box.style.height).toBe("150px");
    // The derived inner text rect grows with the box, so the label gets more room.
    const label = box.children[1] as HTMLElement; // no shape → label is a direct child
    const boxNoPad = renderBubbleBox(region(), RECT, FONT, makeMeasure);
    const labelNoPad = boxNoPad.children[1] as HTMLElement;
    expect(parseFloat(label.style.width)).toBeGreaterThan(parseFloat(labelNoPad.style.width));
  });

  it("uses the region's own rect when no drawRect is supplied (snapped/unchanged path)", () => {
    const box = renderBubbleBox(region({ fillColor: "#ffffff" }), RECT, FONT, makeMeasure);
    expect(box.style.left).toBe("0px");
    expect(box.style.width).toBe("100px"); // RECT, untouched
  });
});

describe("BubbleBox — Phase 12.1 feathered opacity fill (replaces clip-path)", () => {
  it("renders a feathered elliptical fill for roundish bubbles (with or without fillColor)", () => {
    const box = renderBubbleBox(
      region({ fillColor: "#ffffff" }),
      RECT,
      FONT,
      makeMeasure,
    );
    expect(box.style.borderRadius).toBe("50%");
    const fill = box.children[0] as HTMLElement;
    expect(fill.style.getPropertyValue("mask-image")).toContain("radial-gradient");
    expect(fill.style.clipPath).toBe("");
  });

  it("renders a soft-feathered rounded rect for captions/signs", () => {
    const box = renderBubbleBox(
      region({ kind: "caption" }),
      RECT,
      FONT,
      makeMeasure,
    );
    expect(box.style.borderRadius).toBe("6px");
    const fill = box.children[0] as HTMLElement;
    expect(fill.style.getPropertyValue("mask-image")).toContain("linear-gradient");
    expect(fill.style.clipPath).toBe("");
  });
});

describe("BubbleBox — Phase 10 §1 peek (reveal the art)", () => {
  it("renders ZERO children — no fill, no label — even with non-empty text", () => {
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure, { peek: true });
    expect(box.children.length).toBe(0);
    expect(box.textContent).toBe(""); // nothing painted; the raw <img> shows through
  });

  it("carries only a 1px dashed hairline cue at outlineOffset -1px", () => {
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure, { peek: true });
    expect(box.style.outline).toBe("1px dashed rgba(90, 90, 90, 0.65)");
    expect(box.style.outlineOffset).toBe("-1px");
  });

  it("leaves the box zIndex/opacity unset (the §6 stacking-context contract)", () => {
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure, { peek: true });
    expect(box.style.zIndex).toBe(""); // no stacking context from the peeked box
    expect(box.style.opacity).toBe(""); // transparency is ABSENT CHILDREN, not opacity
  });

  it("lays the box out at the supplied cover rect (hover hit-test geometry intact)", () => {
    const drawRect: PxRect = { left: 10, top: 20, width: 150, height: 160 };
    const box = renderBubbleBox(region(), RECT, FONT, makeMeasure, { peek: true, drawRect });
    expect(box.style.left).toBe("10px");
    expect(box.style.top).toBe("20px");
    expect(box.style.width).toBe("150px");
    expect(box.style.height).toBe("160px");
  });

  it("never invokes the measurer under peek (textFit pipeline fully skipped)", () => {
    // A measure FACTORY that throws the moment it is called: renderBubbleBox reaches
    // `makeMeasure(WORD_PROBE_WIDTH)` only past the peek early-return, so a peek render
    // must never call it — proving the whole word-probe/fit/label path is skipped.
    const throwingFactory = (): never => {
      throw new Error("measurer must not run under peek");
    };
    expect(() =>
      renderBubbleBox(region({ translated: "Hello there" }), RECT, FONT, throwingFactory, {
        peek: true,
      }),
    ).not.toThrow();
  });
});

describe("createShadowMeasurer — word-probe vs wrap layout", () => {
  it("uses max-content + nowrap for WORD_PROBE_WIDTH (>= 100000) and px width + wrap otherwise", () => {
    const el = document.createElement("div");
    let observedWidth = "";
    let observedWhiteSpace = "";
    Object.defineProperty(el, "scrollWidth", {
      get: () => {
        observedWidth = el.style.width;
        observedWhiteSpace = el.style.whiteSpace;
        return 42;
      },
    });
    Object.defineProperty(el, "scrollHeight", { get: () => 20 });

    const probe = createShadowMeasurer(el, FONT)(100000);
    const probeRes = probe("Extraordinary", 16);
    expect(observedWidth).toBe("max-content");
    expect(observedWhiteSpace).toBe("nowrap");
    // stroke: true adds round(16 * 0.16) = 3px strokePad on both axes
    expect(probeRes).toEqual({ w: 45, h: 23 });

    const wrap = createShadowMeasurer(el, { ...FONT, stroke: false })(120);
    const wrapRes = wrap("Hello world", 16);
    expect(observedWidth).toBe("120px");
    expect(observedWhiteSpace).toBe("normal");
    expect(wrapRes).toEqual({ w: 42, h: 20 });
  });
});
