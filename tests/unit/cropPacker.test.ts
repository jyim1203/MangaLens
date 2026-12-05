import { describe, expect, it } from "vitest";
import { planCropSheets, planMultiPageCropSheets } from "../../src/background/cropPacker";
import type { DetectedRegion } from "../../src/shared/types";

function region(x: number, y: number, w: number, h: number): DetectedRegion {
  return { bbox: { x, y, w, h }, kind: "bubble" };
}

describe("cropPacker — planCropSheets", () => {
  it("returns empty array for empty regions or invalid dimensions", () => {
    expect(planCropSheets(1000, 1400, [])).toEqual([]);
    expect(planCropSheets(0, 1400, [region(0.1, 0.1, 0.2, 0.2)])).toEqual([]);
  });

  it("pads crops, clamps to image edges, and assigns 1-based indices", () => {
    const plans = planCropSheets(
      1000,
      1000,
      [region(0.0, 0.0, 0.2, 0.3), region(0.8, 0.7, 0.2, 0.3)],
      { paddingRatio: 0.1, labelBandPx: 24, gap: 10 },
    );
    expect(plans).toHaveLength(1);
    const cells = plans[0]!.cells;
    expect(cells).toHaveLength(2);
    expect(cells[0]!.index).toBe(1);
    expect(cells[0]!.srcX).toBe(0); // clamped at left edge
    expect(cells[0]!.srcY).toBe(0);
    expect(cells[0]!.srcW).toBe(220); // 200 + 20 right pad
    expect(cells[0]!.dstY).toBe(cells[0]!.cellY + 24);

    expect(cells[1]!.index).toBe(2);
    expect(cells[1]!.srcX + cells[1]!.srcW).toBeLessThanOrEqual(1000);
    expect(cells[1]!.srcY + cells[1]!.srcH).toBeLessThanOrEqual(1000);
  });

  it("wraps rows when exceeding maxSheetWidth and respects minCellWidth", () => {
    const plans = planCropSheets(
      1000,
      1000,
      [
        region(0.1, 0.1, 0.02, 0.2), // narrow 20px -> widened to minCellWidth
        region(0.2, 0.1, 0.2, 0.2),
        region(0.5, 0.1, 0.2, 0.2),
      ],
      {
        paddingRatio: 0,
        minCellWidth: 80,
        maxSheetWidth: 360,
        gap: 10,
      },
    );
    expect(plans).toHaveLength(1);
    const [c1, c2, c3] = plans[0]!.cells;
    expect(c1!.cellW).toBe(80);
    expect(c1!.dstX).toBeGreaterThan(c1!.cellX); // horizontally centered
    // c1 (80) + c2 (200) fits in 360; c3 (200) wraps to row 2
    expect(c2!.cellY).toBe(c1!.cellY);
    expect(c3!.cellY).toBeGreaterThan(c1!.cellY);
  });

  it("caps crop long edge at cellMaxEdge and splits into multiple sheets past maxCropsPerSheet", () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      region(0.05 * i, 0.1, 0.4, 0.4),
    );
    const plans = planCropSheets(2000, 2000, many, {
      paddingRatio: 0,
      cellMaxEdge: 200,
      maxCropsPerSheet: 3,
    });
    expect(plans).toHaveLength(2);
    expect(plans[0]!.cells.map((c) => c.index)).toEqual([1, 2, 3]);
    expect(plans[1]!.cells.map((c) => c.index)).toEqual([4, 5]);
    expect(Math.max(plans[0]!.cells[0]!.dstW, plans[0]!.cells[0]!.dstH)).toBe(
      200,
    );
  });

  it("planMultiPageCropSheets packs regions from multiple pages onto shared sheet(s) with global [1]..[N] indices", () => {
    const plans = planMultiPageCropSheets(
      [
        {
          imageW: 1000,
          imageH: 1400,
          regions: [region(0.1, 0.1, 0.2, 0.2), region(0.5, 0.1, 0.2, 0.2)],
        },
        {
          imageW: 1000,
          imageH: 1400,
          regions: [],
        },
        {
          imageW: 800,
          imageH: 1200,
          regions: [region(0.2, 0.3, 0.25, 0.15)],
        },
      ],
      { paddingRatio: 0, maxCropsPerSheet: 16 },
    );
    expect(plans).toHaveLength(1);
    const cells = plans[0]!.cells;
    expect(cells).toHaveLength(3);
    expect(cells.map((c) => c.index)).toEqual([1, 2, 3]);
    expect(cells.map((c) => c.pageIndex)).toEqual([0, 0, 2]);
    expect(cells.map((c) => c.regionIndex)).toEqual([0, 1, 0]);
  });
});
