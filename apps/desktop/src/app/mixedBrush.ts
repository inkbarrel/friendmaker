import type { BrushSize, DrawingProfile, Pixel, PixelMap, ResumePlan, ResumeSegment } from "../types.js";
import { buildAutomaticBrushSetupCommands } from "../brushBehavior.js";
import { officialPaletteCellFromIndex } from "../config/officialPalette.js";
import {
  estimateRuntimeMs,
  generateScanlinePlan,
  orderCanvasRuns,
  regionalRuns,
  createRecenterMacroCommands,
  type RecenterStats,
  type CanvasRunEndpoint,
} from "../path/scanline.js";
import {
  basicPaletteConfigCommand,
  basicPaletteResetCommand,
  colorCommand,
  drawCommand,
  endCommand,
  inputConfigCommand,
  lineCommand,
  moveCommand,
  paletteConfigCommand,
  waitCommand,
  type DrawCommand,
} from "../protocol/commands.js";
import { serializeCommand, serializeCommands } from "../protocol/serializer.js";

const MIXED_SIZES = [27, 19, 13, 7, 3, 1] as const satisfies readonly BrushSize[];
const COARSE_SIZES = [27, 19, 13, 7, 3] as const satisfies readonly BrushSize[];
const PALETTE_SLOT_COUNT = 9;
const CUSTOM_PALETTE_WORK_SLOT = PALETTE_SLOT_COUNT - 1;
const COLOR_SELECT_CANVAS_SETTLE_WAIT_MS = 500;

type MixedSize = (typeof MIXED_SIZES)[number];

export interface MixedRun {
  brushSize: MixedSize;
  colorIndex: number;
  colorHex: string;
  row: number;
  startX: number;
  endX: number;
  y: number;
  endY?: number;
  axis?: "horizontal" | "vertical";
  stamps: number;
  pixels: number;
}

export interface MixedBrushAnalysis {
  previewOnly: boolean;
  totalPixels: number;
  totalStamps: number;
  singlePixelStamps: number;
  savedStamps: number;
  groups: { brushSize: MixedSize; colorIndex: number; colorHex: string; stamps: number; pixels: number }[];
  runs: MixedRun[];
}

export interface MixedBrushSliceTiming extends MixedRun {
  moveSteps: number;
  switchMs: number;
  switchCommands: string;
  estimatedMs: number;
}

export interface MixedBrushTimingEstimate {
  estimatedOnly: boolean;
  fixedMs: number;
  totalMs: number;
  candidateMs: number;
  brushMs: number;
  moveMs: number;
  paintMs: number;
  paletteMs: number;
  switchCount: number;
  candidateSwitchCount: number;
  savedMs: number;
  recommended: boolean;
  mixedPlanUsed: boolean;
  colorOrder: string[];
  slices: MixedBrushSliceTiming[];
  assumptions: string;
}

export interface GeneratedMixedBrushPlan {
  recenterStats?: RecenterStats;
  commands: DrawCommand[];
  resumePlan: ResumePlan;
  analysis: MixedBrushAnalysis;
  timing: MixedBrushTimingEstimate;
}

interface ColorMeta {
  colorIndex: number;
  colorHex: string;
}

interface InternalRun extends CanvasRunEndpoint {
  brushSize: MixedSize;
  axis: "horizontal" | "vertical";
  /** Number of newly covered pixels contributed by this run. */
  newPixels: number;
  /** Equivalent non-overlapping stamp count for reporting. */
  stamps: number;
}

function getDimensions(pixelMap: PixelMap): { width: number; height: number } {
  const height = pixelMap.length;
  let width = 0;
  for (const row of pixelMap) {
    if (row.length > width) width = row.length;
  }
  return { width, height };
}

function getUsedColorsFromMap(pixelMap: PixelMap): ColorMeta[] {
  const byIndex = new Map<number, string>();
  for (const row of pixelMap) {
    for (const pixel of row) {
      if (pixel.alpha <= 0 || pixel.colorIndex < 0) continue;
      if (!byIndex.has(pixel.colorIndex)) {
        byIndex.set(pixel.colorIndex, pixel.colorHex);
      }
    }
  }
  return Array.from(byIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([colorIndex, colorHex]) => ({ colorIndex, colorHex }));
}

function buildColorMaskAndDp(
  pixelMap: PixelMap,
  width: number,
  height: number,
  colorIndex: number,
  colorHex: string,
  future?: ReadonlySet<number>,
): { mask: Uint8Array; dp: Uint16Array; pixelCount: number } {
  const mask = new Uint8Array(width * height);
  const dp = new Uint16Array(width * height);
  let pixelCount = 0;

  for (let y = 0; y < height; y += 1) {
    const row = pixelMap[y];
    if (!row) continue;
    const rowOffset = y * width;
    for (let x = 0; x < row.length; x += 1) {
      const p = row[x];
      if (p && p.alpha > 0 && p.colorIndex === colorIndex && p.colorHex === colorHex) {
        mask[rowOffset + x] = 1;
        pixelCount += 1;
      }
    }
  }

  for (let y = height - 1; y >= 0; y -= 1) {
    const rowOffset = y * width;
    const nextRowOffset = (y + 1) * width;
    for (let x = width - 1; x >= 0; x -= 1) {
      // Only enlarge the legal footprint, never the pixels credited to this color.
      const p = pixelMap[y]?.[x];
      if (!mask[rowOffset + x] && !(p && p.alpha > 0 && future?.has(p.colorIndex))) continue;
      if (y === height - 1 || x === width - 1) {
        dp[rowOffset + x] = 1;
      } else {
        const right = dp[rowOffset + x + 1]!;
        const down = dp[nextRowOffset + x]!;
        const diag = dp[nextRowOffset + x + 1]!;
        const minNeighbor = right < down ? (right < diag ? right : diag) : (down < diag ? down : diag);
        dp[rowOffset + x] = minNeighbor + 1;
      }
    }
  }

  return { mask, dp, pixelCount };
}

function countUncoveredInRect(
  mask: Uint8Array,
  covered: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let count = 0;
  for (let y = y0; y <= y1; y += 1) {
    const rowOffset = y * width;
    for (let x = x0; x <= x1; x += 1) {
      const idx = rowOffset + x;
      if (mask[idx] && !covered[idx]) {
        count += 1;
      }
    }
  }
  return count;
}

function markCoveredRect(
  mask: Uint8Array,
  covered: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let newlyCovered = 0;
  for (let y = y0; y <= y1; y += 1) {
    const rowOffset = y * width;
    for (let x = x0; x <= x1; x += 1) {
      const idx = rowOffset + x;
      if (mask[idx] && !covered[idx]) {
        covered[idx] = 1;
        newlyCovered += 1;
      }
    }
  }
  return newlyCovered;
}

function hasUncoveredInRowSpan(
  mask: Uint8Array,
  covered: Uint8Array,
  width: number,
  y: number,
  x0: number,
  x1: number,
): boolean {
  const rowOffset = y * width;
  for (let x = x0; x <= x1; x += 1) {
    const idx = rowOffset + x;
    if (mask[idx] && !covered[idx]) {
      return true;
    }
  }
  return false;
}

function hasUncoveredInColSpan(
  mask: Uint8Array,
  covered: Uint8Array,
  width: number,
  x: number,
  y0: number,
  y1: number,
): boolean {
  for (let y = y0; y <= y1; y += 1) {
    const idx = y * width + x;
    if (mask[idx] && !covered[idx]) {
      return true;
    }
  }
  return false;
}

/**
 * Cover remaining uncovered pixels of a color with a single coarse square brush `size`
 * using free positioning and lossless same-color overlap.
 *
 * Uses top-anchored + bottom-boundary strip selection (or left-anchored + right-boundary
 * for vertical orientation) so solid blocks of arbitrary dimensions are covered in
 * minimal passes without leaving 1px edge slivers.
 */
function coverWithCoarseBrush(
  mask: Uint8Array,
  dp: Uint16Array,
  covered: Uint8Array,
  width: number,
  height: number,
  size: MixedSize,
  axis: "horizontal" | "vertical",
): InternalRun[] {
  const r = Math.floor(size / 2);
  if (width < size || height < size) {
    return [];
  }

  const isValidCenter = (cx: number, cy: number): boolean => {
    if (cx < r || cy < r || cx + r >= width || cy + r >= height) {
      return false;
    }
    return dp[(cy - r) * width + (cx - r)]! >= size;
  };

  // Minimum uncovered pixels for a run of length L (cost = 1 + L actions) to beat 1px drawing
  const minGainForRun = (spanLength: number): number => {
    const actionCost = spanLength + 1;
    // Require saving at least `size` actions or 2x efficiency over 1px
    return Math.max(size + 2, Math.ceil(actionCost * 1.8));
  };

  const runs: InternalRun[] = [];

  if (axis === "horizontal") {
    for (let cy = r; cy <= height - 1 - r; cy += 1) {
      let cx = r;
      while (cx <= width - 1 - r) {
        if (!isValidCenter(cx, cy)) {
          cx += 1;
          continue;
        }
        // Find maximal contiguous valid span [spanStart .. spanEnd] on row cy
        const spanStart = cx;
        while (cx <= width - 1 - r && isValidCenter(cx, cy)) {
          cx += 1;
        }
        const spanEnd = cx - 1;

        // Within [spanStart .. spanEnd], find sub-intervals that are triggered:
        // either top edge (cy - r) has uncovered pixels, OR (cx, cy + 1) is not valid (bottom boundary)
        let x = spanStart;
        while (x <= spanEnd) {
          const triggered =
            hasUncoveredInRowSpan(mask, covered, width, cy - r, x - r, x + r) ||
            (!isValidCenter(x, cy + 1) &&
              countUncoveredInRect(mask, covered, width, x - r, cy - r, x + r, cy + r) > 0);

          if (!triggered) {
            x += 1;
            continue;
          }

          // Start a horizontal run at runStart = x
          const runStart = x;
          let runEnd = x;
          // Extend while next center is valid and adds uncovered pixels (or stays triggered)
          let probe = x + 1;
          while (probe <= spanEnd) {
            const addsRightCol = hasUncoveredInColSpan(
              mask,
              covered,
              width,
              probe + r,
              cy - r,
              cy + r,
            );
            const isTopOrBottomTriggered =
              hasUncoveredInRowSpan(mask, covered, width, cy - r, probe - r, probe + r) ||
              (!isValidCenter(probe, cy + 1) &&
                countUncoveredInRect(mask, covered, width, probe - r, cy - r, probe + r, cy + r) > 0);
            if (!addsRightCol && !isTopOrBottomTriggered) {
              break;
            }
            if (addsRightCol) {
              runEnd = probe;
            }
            probe += 1;
          }

          // Trim left if leftmost stamp contributes 0 uncovered pixels that aren't already covered by runStart+1
          let trimmedStart = runStart;
          while (
            trimmedStart < runEnd &&
            !hasUncoveredInColSpan(mask, covered, width, trimmedStart - r, cy - r, cy + r)
          ) {
            trimmedStart += 1;
          }

          const uncovered = countUncoveredInRect(
            mask,
            covered,
            width,
            trimmedStart - r,
            cy - r,
            runEnd + r,
            cy + r,
          );
          const spanLen = runEnd - trimmedStart;
          if (uncovered >= minGainForRun(spanLen)) {
            const newlyCovered = markCoveredRect(
              mask,
              covered,
              width,
              trimmedStart - r,
              cy - r,
              runEnd + r,
              cy + r,
            );
            const stamps = Math.max(1, Math.ceil((spanLen + size) / size));
            runs.push({
              brushSize: size,
              axis: "horizontal",
              x0: trimmedStart,
              y0: cy,
              x1: runEnd,
              y1: cy,
              newPixels: newlyCovered,
              stamps,
            });
          }

          x = probe + 1;
        }
      }
    }
  } else {
    for (let cx = r; cx <= width - 1 - r; cx += 1) {
      let cy = r;
      while (cy <= height - 1 - r) {
        if (!isValidCenter(cx, cy)) {
          cy += 1;
          continue;
        }
        const spanStart = cy;
        while (cy <= height - 1 - r && isValidCenter(cx, cy)) {
          cy += 1;
        }
        const spanEnd = cy - 1;

        let y = spanStart;
        while (y <= spanEnd) {
          const triggered =
            hasUncoveredInColSpan(mask, covered, width, cx - r, y - r, y + r) ||
            (!isValidCenter(cx + 1, y) &&
              countUncoveredInRect(mask, covered, width, cx - r, y - r, cx + r, y + r) > 0);

          if (!triggered) {
            y += 1;
            continue;
          }

          const runStart = y;
          let runEnd = y;
          let probe = y + 1;
          while (probe <= spanEnd) {
            const addsBottomRow = hasUncoveredInRowSpan(
              mask,
              covered,
              width,
              probe + r,
              cx - r,
              cx + r,
            );
            const isLeftOrRightTriggered =
              hasUncoveredInColSpan(mask, covered, width, cx - r, probe - r, probe + r) ||
              (!isValidCenter(cx + 1, probe) &&
                countUncoveredInRect(mask, covered, width, cx - r, probe - r, cx + r, probe + r) > 0);
            if (!addsBottomRow && !isLeftOrRightTriggered) {
              break;
            }
            if (addsBottomRow) {
              runEnd = probe;
            }
            probe += 1;
          }

          let trimmedStart = runStart;
          while (
            trimmedStart < runEnd &&
            !hasUncoveredInRowSpan(mask, covered, width, trimmedStart - r, cx - r, cx + r)
          ) {
            trimmedStart += 1;
          }

          const uncovered = countUncoveredInRect(
            mask,
            covered,
            width,
            cx - r,
            trimmedStart - r,
            cx + r,
            runEnd + r,
          );
          const spanLen = runEnd - trimmedStart;
          if (uncovered >= minGainForRun(spanLen)) {
            const newlyCovered = markCoveredRect(
              mask,
              covered,
              width,
              cx - r,
              trimmedStart - r,
              cx + r,
              runEnd + r,
            );
            const stamps = Math.max(1, Math.ceil((spanLen + size) / size));
            runs.push({
              brushSize: size,
              axis: "vertical",
              x0: cx,
              y0: trimmedStart,
              x1: cx,
              y1: runEnd,
              newPixels: newlyCovered,
              stamps,
            });
          }

          y = probe + 1;
        }
      }
    }
  }

  return runs;
}

function buildOnePixelRuns(
  mask: Uint8Array,
  covered: Uint8Array,
  width: number,
  height: number,
  axis: "horizontal" | "vertical",
): InternalRun[] {
  const runs: InternalRun[] = [];
  if (axis === "horizontal") {
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * width;
      let x = 0;
      while (x < width) {
        if (!mask[rowOffset + x] || covered[rowOffset + x]) {
          x += 1;
          continue;
        }
        const startX = x;
        while (x < width && mask[rowOffset + x] && !covered[rowOffset + x]) {
          x += 1;
        }
        const endX = x - 1;
        const len = endX - startX + 1;
        runs.push({
          brushSize: 1,
          axis: "horizontal",
          x0: startX,
          y0: y,
          x1: endX,
          y1: y,
          newPixels: len,
          stamps: len,
        });
      }
    }
  } else {
    for (let x = 0; x < width; x += 1) {
      let y = 0;
      while (y < height) {
        if (!mask[y * width + x] || covered[y * width + x]) {
          y += 1;
          continue;
        }
        const startY = y;
        while (y < height && mask[y * width + x] && !covered[y * width + x]) {
          y += 1;
        }
        const endY = y - 1;
        const len = endY - startY + 1;
        runs.push({
          brushSize: 1,
          axis: "vertical",
          x0: x,
          y0: startY,
          x1: x,
          y1: endY,
          newPixels: len,
          stamps: len,
        });
      }
    }
  }
  return runs;
}

function estimateRunsTotalActions(runs: InternalRun[]): number {
  if (runs.length === 0) return 0;
  const paint = runs.reduce((sum, r) => sum + Math.abs(r.x1 - r.x0) + Math.abs(r.y1 - r.y0) + 1, 0);
  if (runs.length === 1) return paint;
  const first = runs[0]!;
  const { travelSteps } = orderCanvasRuns(runs, { x: first.x0, y: first.y0 }, 1);
  return paint + travelSteps;
}

function coverColorWithAllowedSizes(
  mask: Uint8Array,
  dp: Uint16Array,
  width: number,
  height: number,
  allowedCoarseSizes: readonly MixedSize[],
): Map<MixedSize, InternalRun[]> {
  const covered = new Uint8Array(width * height);
  const runsBySize = new Map<MixedSize, InternalRun[]>();

  for (const size of allowedCoarseSizes) {
    if (size <= 1) continue;
    // Compare horizontal vs vertical strip covering for this brush size (including travel cost)
    const coveredH = new Uint8Array(covered);
    const runsH = coverWithCoarseBrush(mask, dp, coveredH, width, height, size, "horizontal");
    const costH = estimateRunsTotalActions(runsH);
    const pixH = runsH.reduce((sum, r) => sum + r.newPixels, 0);

    const coveredV = new Uint8Array(covered);
    const runsV = coverWithCoarseBrush(mask, dp, coveredV, width, height, size, "vertical");
    const costV = estimateRunsTotalActions(runsV);
    const pixV = runsV.reduce((sum, r) => sum + r.newPixels, 0);

    // Choose whichever saves more net actions (newPixels - totalActions)
    const netH = pixH - costH;
    const netV = pixV - costV;
    if (netV > netH && runsV.length > 0) {
      covered.set(coveredV);
      runsBySize.set(size, runsV);
    } else if (runsH.length > 0) {
      covered.set(coveredH);
      runsBySize.set(size, runsH);
    }
  }

  // Residual 1px pixels: build both horizontal and vertical runs (chosen later by exact travel+paint cost)
  const onePxH = buildOnePixelRuns(mask, covered, width, height, "horizontal");
  if (onePxH.length > 0) {
    runsBySize.set(1, onePxH);
  }

  return runsBySize;
}

/** Cover uniform color regions using free-positioned square brushes with lossless same-color overlap. */
export function analyzeMixedBrush(pixelMap: PixelMap): MixedBrushAnalysis {
  const { width, height } = getDimensions(pixelMap);
  if (width === 0 || height === 0) {
    return {
      previewOnly: false,
      totalPixels: 0,
      totalStamps: 0,
      singlePixelStamps: 0,
      savedStamps: 0,
      groups: [],
      runs: [],
    };
  }

  const usedColors = getUsedColorsFromMap(pixelMap);
  const groups: MixedBrushAnalysis["groups"] = [];
  const runs: MixedRun[] = [];
  let totalPixels = 0;

  for (const color of usedColors) {
    const { mask, dp, pixelCount } = buildColorMaskAndDp(
      pixelMap,
      width,
      height,
      color.colorIndex,
      color.colorHex,
    );
    totalPixels += pixelCount;

    const runsBySize = coverColorWithAllowedSizes(mask, dp, width, height, COARSE_SIZES);
    for (const size of MIXED_SIZES) {
      const sizeRuns = runsBySize.get(size);
      if (!sizeRuns || sizeRuns.length === 0) continue;

      let groupStamps = 0;
      let groupPixels = 0;
      for (const run of sizeRuns) {
        groupStamps += run.stamps;
        groupPixels += run.newPixels;
        runs.push({
          brushSize: size,
          colorIndex: color.colorIndex,
          colorHex: color.colorHex,
          row: run.y0,
          startX: run.x0,
          endX: run.x1,
          y: run.y0,
          ...(run.axis === "vertical" ? { endY: run.y1, axis: "vertical" as const } : {}),
          stamps: run.stamps,
          pixels: run.newPixels,
        });
      }
      groups.push({
        brushSize: size,
        colorIndex: color.colorIndex,
        colorHex: color.colorHex,
        stamps: groupStamps,
        pixels: groupPixels,
      });
    }
  }

  groups.sort((a, b) => b.brushSize - a.brushSize || a.colorIndex - b.colorIndex);
  const totalStamps = groups.reduce((sum, g) => sum + g.stamps, 0);
  const singlePixelStamps = groups
    .filter((g) => g.brushSize === 1)
    .reduce((sum, g) => sum + g.stamps, 0);

  return {
    previewOnly: false,
    totalPixels,
    totalStamps,
    singlePixelStamps,
    savedStamps: totalPixels - totalStamps,
    groups,
    runs,
  };
}

interface EmittedBrushSlice {
  brushSize: MixedSize;
  commands: DrawCommand[];
  switchCommands: DrawCommand[];
  firstCanvasPosition: { x: number; y: number };
  endCursor: { x: number; y: number };
  moveSteps: number;
  paintActions: number;
  switchMs: number;
  totalMs: number;
  stamps: number;
  pixels: number;
  slices: MixedBrushSliceTiming[];
}

function emitOrderedRuns(
  runs: InternalRun[],
  startCursor: { x: number; y: number },
  brushSize: MixedSize,
  color: ColorMeta,
  profile: DrawingProfile,
  activeBrush: BrushSize | null,
): EmittedBrushSlice {
  const stepMs = profile.buttonPressDuration + profile.inputDelay;
  const switching = activeBrush !== brushSize;
  const switchCommands = switching
    ? buildAutomaticBrushSetupCommands(
        { brushSize, brushShape: "square" },
        activeBrush ? { brushSize: activeBrush, brushShape: "square" } : undefined,
        activeBrush ? "remembered" : "default",
      )
    : [];
  const switchMs = estimateRuntimeMs(switchCommands, profile);

  const { ordered } = orderCanvasRuns(runs, startCursor, 1);
  const commands: DrawCommand[] = [...switchCommands];
  let cursor = { ...startCursor };
  let moveSteps = 0;
  let paintActions = 0;
  let totalStamps = 0;
  let totalPixels = 0;
  let firstCanvasPosition = { ...startCursor };
  const slices: MixedBrushSliceTiming[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const { run, reversed } = ordered[i]!;
    const enterX = reversed ? run.x1 : run.x0;
    const enterY = reversed ? run.y1 : run.y0;
    const exitX = reversed ? run.x0 : run.x1;
    const exitY = reversed ? run.y0 : run.y1;

    if (i === 0) {
      firstCanvasPosition = { x: enterX, y: enterY };
    }

    const mdx = enterX - cursor.x;
    const mdy = enterY - cursor.y;
    const hopSteps = Math.abs(mdx) + Math.abs(mdy);
    if (mdx !== 0 || mdy !== 0) {
      commands.push(moveCommand(mdx, mdy));
      moveSteps += hopSteps;
    }

    const ldx = exitX - enterX;
    const ldy = exitY - enterY;
    const lineSteps = Math.abs(ldx) + Math.abs(ldy);
    if (ldx === 0 && ldy === 0) {
      commands.push(drawCommand(profile.drawButton));
      paintActions += 1;
    } else {
      commands.push(lineCommand(ldx, ldy, 1));
      paintActions += lineSteps + 1;
    }

    const runSwitchMs = i === 0 ? switchMs : 0;
    const runSwitchCmds = i === 0 ? serializeCommands(switchCommands).join("\n") : "";
    const runActionCount = hopSteps + lineSteps + 1;
    slices.push({
      brushSize,
      colorIndex: color.colorIndex,
      colorHex: color.colorHex,
      row: enterY,
      startX: enterX,
      endX: exitX,
      y: enterY,
      ...(run.axis === "vertical" ? { endY: exitY, axis: "vertical" as const } : {}),
      stamps: run.stamps,
      pixels: run.newPixels,
      moveSteps: hopSteps + lineSteps,
      switchMs: runSwitchMs,
      switchCommands: runSwitchCmds,
      estimatedMs: runActionCount * stepMs + runSwitchMs,
    });

    totalStamps += run.stamps;
    totalPixels += run.newPixels;
    cursor = { x: exitX, y: exitY };
  }

  return {
    brushSize,
    commands,
    switchCommands,
    firstCanvasPosition,
    endCursor: cursor,
    moveSteps,
    paintActions,
    switchMs,
    totalMs: switchMs + (moveSteps + paintActions) * stepMs,
    stamps: totalStamps,
    pixels: totalPixels,
    slices,
  };
}

function pickBestOnePixelRuns(
  mask: Uint8Array,
  covered: Uint8Array,
  width: number,
  height: number,
  cursor: { x: number; y: number },
): InternalRun[] {
  const runsH = buildOnePixelRuns(mask, covered, width, height, "horizontal");
  const runsV = buildOnePixelRuns(mask, covered, width, height, "vertical");
  if (runsH.length === 0) return [];
  if (runsV.length === 0) return runsH;

  const ordH = orderCanvasRuns(runsH, cursor, 1);
  const paintH = runsH.reduce((s, r) => s + Math.abs(r.x1 - r.x0) + Math.abs(r.y1 - r.y0) + 1, 0);
  const ordV = orderCanvasRuns(runsV, cursor, 1);
  const paintV = runsV.reduce((s, r) => s + Math.abs(r.x1 - r.x0) + Math.abs(r.y1 - r.y0) + 1, 0);

  const local = regionalRuns(runsH, runsV);
  // Every residual pixel costs one paint action, independent of orientation.
  if (local.length < Math.min(runsH.length, runsV.length) &&
      orderCanvasRuns(local, cursor, 1).travelSteps < Math.min(ordH.travelSteps, ordV.travelSteps)) return local;
  return ordH.travelSteps + paintH <= ordV.travelSteps + paintV ? runsH : runsV;
}

interface ColorPlanCandidate {
  brushSlices: EmittedBrushSlice[];
  endCursor: { x: number; y: number };
  endBrush: BrushSize | null;
  totalMs: number;
  moveSteps: number;
  paintActions: number;
  brushMs: number;
  switchCount: number;
}

function buildColorCandidateForAllowedSizes(
  mask: Uint8Array,
  dp: Uint16Array,
  width: number,
  height: number,
  color: ColorMeta,
  startCursor: { x: number; y: number },
  startBrush: BrushSize | null,
  profile: DrawingProfile,
  allowedCoarseSizes: readonly MixedSize[],
): ColorPlanCandidate {
  const covered = new Uint8Array(width * height);
  const runsBySize = new Map<MixedSize, InternalRun[]>();

  for (const size of allowedCoarseSizes) {
    if (size <= 1) continue;
    const coveredH = new Uint8Array(covered);
    const runsH = coverWithCoarseBrush(mask, dp, coveredH, width, height, size, "horizontal");
    const costH = estimateRunsTotalActions(runsH);
    const pixH = runsH.reduce((sum, r) => sum + r.newPixels, 0);

    const coveredV = new Uint8Array(covered);
    const runsV = coverWithCoarseBrush(mask, dp, coveredV, width, height, size, "vertical");
    const costV = estimateRunsTotalActions(runsV);
    const pixV = runsV.reduce((sum, r) => sum + r.newPixels, 0);

    if (pixV - costV > pixH - costH && runsV.length > 0) {
      covered.set(coveredV);
      runsBySize.set(size, runsV);
    } else if (runsH.length > 0) {
      covered.set(coveredH);
      runsBySize.set(size, runsH);
    }
  }

  // Residual 1px runs
  const onePxRuns = pickBestOnePixelRuns(mask, covered, width, height, startCursor);
  if (onePxRuns.length > 0) {
    runsBySize.set(1, onePxRuns);
  }

  const usedSizes = MIXED_SIZES.filter((s) => (runsBySize.get(s)?.length ?? 0) > 0);
  // Visit active brush first if it's used by this color (saves a ~4.5s brush switch!)
  const orderedSizes: MixedSize[] = [];
  if (startBrush && usedSizes.includes(startBrush)) {
    orderedSizes.push(startBrush);
  }
  for (const s of usedSizes) {
    if (!orderedSizes.includes(s)) {
      orderedSizes.push(s);
    }
  }

  let cursor = { ...startCursor };
  let activeBrush = startBrush;
  const brushSlices: EmittedBrushSlice[] = [];
  let totalMs = 0;
  let moveSteps = 0;
  let paintActions = 0;
  let brushMs = 0;
  let switchCount = 0;

  for (const size of orderedSizes) {
    const sizeRuns = runsBySize.get(size)!;
    const emitted = emitOrderedRuns(sizeRuns, cursor, size, color, profile, activeBrush);
    brushSlices.push(emitted);
    cursor = emitted.endCursor;
    if (emitted.switchCommands.length > 0) {
      switchCount += 1;
    }
    activeBrush = size;
    totalMs += emitted.totalMs;
    moveSteps += emitted.moveSteps;
    paintActions += emitted.paintActions;
    brushMs += emitted.switchMs;
  }

  return {
    brushSlices,
    endCursor: cursor,
    endBrush: activeBrush,
    totalMs,
    moveSteps,
    paintActions,
    brushMs,
    switchCount,
  };
}

function optimizeColorMixedPlan(
  mask: Uint8Array,
  dp: Uint16Array,
  width: number,
  height: number,
  color: ColorMeta,
  startCursor: { x: number; y: number },
  startBrush: BrushSize | null,
  profile: DrawingProfile,
): ColorPlanCandidate {
  const stepMs = profile.buttonPressDuration + profile.inputDelay;
  const switchPenaltyActions = Math.ceil(2_200 / Math.max(1, stepMs));

  // Always compute the 1px-only baseline for this color
  let best = buildColorCandidateForAllowedSizes(
    mask,
    dp,
    width,
    height,
    color,
    startCursor,
    startBrush,
    profile,
    [],
  );

  // Full coarse candidate
  let activeCoarse: MixedSize[] = [...COARSE_SIZES];
  let candidate = buildColorCandidateForAllowedSizes(
    mask,
    dp,
    width,
    height,
    color,
    startCursor,
    startBrush,
    profile,
    activeCoarse,
  );
  if (candidate.totalMs < best.totalMs) {
    best = candidate;
  }

  // Iteratively prune coarse brush sizes that don't pay for their brush switch
  for (let iter = 0; iter < COARSE_SIZES.length; iter += 1) {
    const unprofitable = candidate.brushSlices.filter((slice) => {
      if (slice.brushSize <= 1) return false;
      const savedActions = slice.pixels - (slice.paintActions + slice.moveSteps);
      return savedActions < switchPenaltyActions;
    });

    if (unprofitable.length === 0) {
      break;
    }

    const dropSet = new Set(unprofitable.map((s) => s.brushSize));
    const nextCoarse = activeCoarse.filter((s) => !dropSet.has(s));
    if (nextCoarse.length === activeCoarse.length || nextCoarse.length === 0) {
      break;
    }

    activeCoarse = nextCoarse;
    candidate = buildColorCandidateForAllowedSizes(
      mask,
      dp,
      width,
      height,
      color,
      startCursor,
      startBrush,
      profile,
      activeCoarse,
    );
    if (candidate.totalMs < best.totalMs) {
      best = candidate;
    }
  }

  return best;
}

function orderColorsByCentroid(
  colors: ColorMeta[],
  pixelMap: PixelMap,
  start: { x: number; y: number },
): ColorMeta[] {
  if (colors.length <= 2) return colors;

  const sums = new Map<number, { sx: number; sy: number; n: number }>();
  for (const row of pixelMap) {
    for (const p of row) {
      if (p.alpha <= 0 || p.colorIndex < 0) continue;
      let s = sums.get(p.colorIndex);
      if (!s) {
        s = { sx: 0, sy: 0, n: 0 };
        sums.set(p.colorIndex, s);
      }
      s.sx += p.x;
      s.sy += p.y;
      s.n += 1;
    }
  }

  const remaining = [...colors];
  const ordered: ColorMeta[] = [];
  let cursor = start;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < remaining.length; i += 1) {
      const c = remaining[i]!;
      const s = sums.get(c.colorIndex);
      const cx = s && s.n > 0 ? s.sx / s.n : start.x;
      const cy = s && s.n > 0 ? s.sy / s.n : start.y;
      const dist = Math.abs(cx - cursor.x) + Math.abs(cy - cursor.y);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    const [chosen] = remaining.splice(bestIdx, 1);
    if (!chosen) break;
    ordered.push(chosen);
    const s = sums.get(chosen.colorIndex);
    if (s && s.n > 0) {
      cursor = { x: s.sx / s.n, y: s.sy / s.n };
    }
  }

  return ordered;
}

function buildMixedResumeLabel(
  profile: DrawingProfile,
  segmentIndex: number,
  colorHex: string | null,
  slotIndex: number | null,
  brushSize: BrushSize,
): string {
  if (profile.colorMode === "mono") {
    return `单色 · ${brushSize}px`;
  }
  const normalizedColor = colorHex ? colorHex.toUpperCase() : "未知颜色";
  const slotLabel = slotIndex === null ? "" : ` · 槽位 ${slotIndex + 1}`;
  const prefix = profile.colorMode === "official" ? "官方色" : "自定义色";
  return `${prefix} ${segmentIndex + 1} · ${normalizedColor}${slotLabel} · ${brushSize}px`;
}

export function generateMixedBrushPlan(
  pixelMap: PixelMap,
  profile: DrawingProfile,
  recenter: 'off' | 'time-saving' = 'off',
): GeneratedMixedBrushPlan {
  const one = { ...profile, brushSize: 1 as const, brushShape: 'square' as const };
  const fixed = generateScanlinePlan(pixelMap, one);
  let best = planLayers(pixelMap, one, fixed, false);
  if (profile.colorMode !== 'mono' && getUsedColorsFromMap(pixelMap).length > 1) {
    const layered = planLayers(pixelMap, one, fixed, true);
    if (layered.timing.totalMs < best.timing.totalMs && verifyMixedBrushCommands(layered.commands, pixelMap, one).exact) {
      best = layered;
    }
  }
  if (recenter === 'time-saving' && best.timing.mixedPlanUsed) return recenterBody(best, pixelMap, one);
  return best;
}

function planLayers(
  pixelMap: PixelMap,
  profile: DrawingProfile,
  fixed: ReturnType<typeof generateScanlinePlan>,
  layered: boolean,
): GeneratedMixedBrushPlan {
  const onePixelProfile: DrawingProfile = {
    ...profile,
    brushSize: 1,
    brushShape: "square",
  };
  const future = new Set(layered ? getUsedColorsFromMap(pixelMap).map(c => c.colorIndex) : []);
  const fixedMs = estimateRuntimeMs(fixed.commands, onePixelProfile);
  const { width, height } = getDimensions(pixelMap);
  const center = {
    x: Math.floor(profile.canvasWidth / 2),
    y: Math.floor(profile.canvasHeight / 2),
  };
  const stepMs = profile.buttonPressDuration + profile.inputDelay;

  const commands: DrawCommand[] = [];
  const resumeSegments: ResumeSegment[] = [];
  const inputConfig = inputConfigCommand(
    profile.buttonPressDuration,
    profile.inputDelay,
    profile.homeDuration,
  );
  commands.push(inputConfig);

  let cursor = { ...center };
  let activeBrush: BrushSize | null = null;
  let segmentIndex = 0;
  let totalMoveSteps = 0;
  let totalPaintActions = 0;
  let totalBrushMs = 0;
  let totalSwitchCount = 0;
  const allSlices: MixedBrushSliceTiming[] = [];
  const groupMap = new Map<string, MixedBrushAnalysis["groups"][number]>();
  const analysisRuns: MixedRun[] = [];
  const colorOrder: string[] = [];
  let totalDrawablePixels = 0;

  const appendColorSlices = (
    color: ColorMeta,
    slotIndex: number | null,
    paletteResumePrefix: DrawCommand[],
  ) => {
    future.delete(color.colorIndex);
    const { mask, dp, pixelCount } = buildColorMaskAndDp(
      pixelMap, width, height, color.colorIndex, color.colorHex,
    );
    if (pixelCount === 0) return;

    totalDrawablePixels += pixelCount;
    colorOrder.push(color.colorHex);

    let chosen = optimizeColorMixedPlan(
      mask,
      dp,
      width,
      height,
      color,
      cursor,
      activeBrush,
      onePixelProfile,
    );

    if (future.size && pixelCount >= 32) {
      const relaxed = buildColorMaskAndDp(pixelMap, width, height, color.colorIndex, color.colorHex, future);
      const undercoat = optimizeColorMixedPlan(mask, relaxed.dp, width, height, color, cursor, activeBrush, onePixelProfile);
      if (undercoat.totalMs < chosen.totalMs) chosen = undercoat;
    }
    for (const slice of chosen.brushSlices) {
      const sliceCommandsStart = commands.length;
      commands.push(...slice.commands);
      // Body starts at the first paint/line command after switch + initial move
      let bodyStartCommandIndex = sliceCommandsStart + slice.switchCommands.length;
      if (commands[bodyStartCommandIndex]?.type === "move") {
        bodyStartCommandIndex += 1;
      }

      const defaultBrushSetup = buildAutomaticBrushSetupCommands(
        { brushSize: slice.brushSize, brushShape: "square" },
        undefined,
        "default",
      );
      const resumePrefixCommands: DrawCommand[] = [
        ...defaultBrushSetup,
        ...paletteResumePrefix,
      ];

      resumeSegments.push({
        segmentIndex,
        label: buildMixedResumeLabel(
          onePixelProfile,
          segmentIndex,
          color.colorHex,
          slotIndex,
          slice.brushSize,
        ),
        colorHex: color.colorHex,
        slotIndex,
        resumePrefixCommands: serializeCommands(resumePrefixCommands),
        firstCanvasPosition: slice.firstCanvasPosition,
        bodyStartCommandIndex,
        commandEndExclusive: commands.length,
      });
      segmentIndex += 1;

      const key = `${slice.brushSize}:${color.colorIndex}:${color.colorHex}`;
      const existing = groupMap.get(key) ?? {
        brushSize: slice.brushSize,
        colorIndex: color.colorIndex,
        colorHex: color.colorHex,
        stamps: 0,
        pixels: 0,
      };
      existing.stamps += slice.stamps;
      existing.pixels += slice.pixels;
      groupMap.set(key, existing);

      for (const s of slice.slices) {
        allSlices.push(s);
        analysisRuns.push({
          brushSize: s.brushSize,
          colorIndex: s.colorIndex,
          colorHex: s.colorHex,
          row: s.row,
          startX: s.startX,
          endX: s.endX,
          y: s.y,
          ...(s.axis === "vertical" ? { endY: s.endY, axis: "vertical" as const } : {}),
          stamps: s.stamps,
          pixels: s.pixels,
        });
      }
    }

    cursor = chosen.endCursor;
    activeBrush = chosen.endBrush;
    totalMoveSteps += chosen.moveSteps;
    totalPaintActions += chosen.paintActions;
    totalBrushMs += chosen.brushMs;
    totalSwitchCount += chosen.switchCount;
  };

  if (onePixelProfile.colorMode === "mono") {
    const colorIndex = onePixelProfile.startColorIndex;
    const samplePixel = pixelMap
      .flatMap((row) => row)
      .find((p) => p.alpha > 0 && p.colorIndex === colorIndex);
    if (samplePixel) {
      const monoPalettePrefix: DrawCommand[] =
        colorIndex === 0
          ? []
          : [colorCommand(colorIndex), waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS)];
      appendColorSlices(
        { colorIndex, colorHex: samplePixel.colorHex },
        null,
        monoPalettePrefix,
      );
    }
  } else if (onePixelProfile.colorMode === "palette") {
    const usedColors = orderColorsByCentroid(getUsedColorsFromMap(pixelMap), pixelMap, center);
    for (const color of usedColors) {
      const configCommand = paletteConfigCommand(CUSTOM_PALETTE_WORK_SLOT, color.colorHex);
      commands.push(configCommand);
      commands.push(waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS));
      appendColorSlices(color, CUSTOM_PALETTE_WORK_SLOT, [
        configCommand,
        waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS),
      ]);
    }
  } else {
    const usedColors = orderColorsByCentroid(getUsedColorsFromMap(pixelMap), pixelMap, center);
    let didResetOfficial = false;
    for (let batchStart = 0; batchStart < usedColors.length; batchStart += PALETTE_SLOT_COUNT) {
      const batch = usedColors.slice(batchStart, batchStart + PALETTE_SLOT_COUNT);
      const batchConfigCommands = batch.map((c, slot) => {
        const cell = officialPaletteCellFromIndex(c.colorIndex);
        return basicPaletteConfigCommand(slot, cell.row, cell.col);
      });
      if (!didResetOfficial) {
        commands.push(basicPaletteResetCommand());
        didResetOfficial = true;
      }
      commands.push(...batchConfigCommands);

      for (const [slotIndex, color] of batch.entries()) {
        commands.push(colorCommand(slotIndex));
        commands.push(waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS));
        appendColorSlices(color, slotIndex, [
          basicPaletteResetCommand(),
          ...batchConfigCommands.slice(slotIndex),
          colorCommand(slotIndex),
          waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS),
        ]);
      }
    }
  }

  // If canvas was completely empty, still set up initial 1px brush
  if (activeBrush === null) {
    const fallbackSetup = buildAutomaticBrushSetupCommands(onePixelProfile);
    commands.push(...fallbackSetup);
    totalBrushMs += estimateRuntimeMs(fallbackSetup, onePixelProfile);
    totalSwitchCount += 1;
  }

  commands.push(endCommand());

  const candidateMs = estimateRuntimeMs(commands, onePixelProfile);
  const moveMs = totalMoveSteps * stepMs;
  const paintMs = totalPaintActions * stepMs;
  const paletteMs = Math.max(0, candidateMs - totalBrushMs - moveMs - paintMs);

  const groups = [...groupMap.values()].sort(
    (a, b) => b.brushSize - a.brushSize || a.colorIndex - b.colorIndex,
  );
  const totalStamps = groups.reduce((s, g) => s + g.stamps, 0);
  const singlePixelStamps = groups
    .filter((g) => g.brushSize === 1)
    .reduce((s, g) => s + g.stamps, 0);

  const analysis: MixedBrushAnalysis = {
    previewOnly: false,
    totalPixels: totalDrawablePixels,
    totalStamps,
    singlePixelStamps,
    savedStamps: totalDrawablePixels - totalStamps,
    groups,
    runs: analysisRuns,
  };

  const mixedPlanUsed = candidateMs <= fixedMs && groups.some((g) => g.brushSize > 1);

  if (!mixedPlanUsed) {
    // Fall back cleanly to fixed 1px plan so mixed mode is never slower than fixed 1px
    const initialBrushCommands = buildAutomaticBrushSetupCommands(onePixelProfile);
    const fixedBrushMs = estimateRuntimeMs(initialBrushCommands, onePixelProfile);
    const fixedMoveSteps = fixed.commands
      .slice(1 + initialBrushCommands.length)
      .reduce((sum, c) => (c.type === "move" ? sum + Math.abs(c.dx) + Math.abs(c.dy) : sum), 0);
    const fixedPaintActions = fixed.commands
      .slice(1 + initialBrushCommands.length)
      .reduce((sum, c) => {
        if (c.type === "draw" || c.type === "press") return sum + 1;
        if (c.type === "line") return sum + Math.abs(c.dx) + Math.abs(c.dy) + 1;
        return sum;
      }, 0);
    const fixedMoveMs = fixedMoveSteps * stepMs;
    const fixedPaintMs = fixedPaintActions * stepMs;
    const fixedPaletteMs = Math.max(0, fixedMs - fixedBrushMs - fixedMoveMs - fixedPaintMs);

    return {
      commands: fixed.commands,
      resumePlan: fixed.resumePlan,
      analysis,
      timing: {
        estimatedOnly: false,
        fixedMs,
        totalMs: fixedMs,
        candidateMs,
        brushMs: fixedBrushMs,
        moveMs: fixedMoveMs,
        paintMs: fixedPaintMs,
        paletteMs: fixedPaletteMs,
        switchCount: 0,
        candidateSwitchCount: totalSwitchCount,
        savedMs: 0,
        recommended: false,
        mixedPlanUsed: false,
        colorOrder,
        slices: allSlices,
        assumptions: "当前图片细节密集，混合笔刷无加速收益；已自动采用固定 1px 最优路径。",
      },
    };
  }

  return {
    commands,
    resumePlan: {
      inputConfigCommand: serializeCommand(inputConfig),
      initialCursor: center,
      segments: resumeSegments,
    },
    analysis,
    timing: {
      estimatedOnly: false,
      fixedMs,
      totalMs: candidateMs,
      candidateMs,
      brushMs: totalBrushMs,
      moveMs,
      paintMs,
      paletteMs,
      switchCount: totalSwitchCount,
      candidateSwitchCount: totalSwitchCount,
      savedMs: fixedMs - candidateMs,
      recommended: true,
      mixedPlanUsed: true,
      colorOrder,
      slices: allSlices,
      assumptions: layered ? "分层铺底 · 已逐像素校验" : "自由定位 + 同色无损重叠铺底 + 逐色自动剪枝；每段均支持断点恢复。",
    },
  };
}

export function estimateMixedBrush(
  _analysis: MixedBrushAnalysis,
  pixelMap: PixelMap,
  profile: DrawingProfile,
): MixedBrushTimingEstimate {
  return generateMixedBrushPlan(pixelMap, profile).timing;
}

/**
 * Offline verification simulator: replays a generated mixed-brush DrawCommand sequence
 * on a blank canvas and verifies 100% pixel-exact equivalence with the target PixelMap.
 */
export function verifyMixedBrushCommands(
  commands: DrawCommand[],
  pixelMap: PixelMap,
  profile: DrawingProfile,
): { exact: boolean; missingPixels: number; extraPixels: number; wrongColorPixels: number } {
  const { width, height } = getDimensions(pixelMap);
  const canvas = new Int32Array(width * height).fill(-1);
  const brushSizes: readonly BrushSize[] = [1, 3, 7, 13, 19, 27];
  const paletteSlots = new Int32Array(PALETTE_SLOT_COUNT).fill(-1);
  const colorHexToIndex = new Map<string, number>();

  for (const row of pixelMap) {
    for (const p of row) {
      if (p.alpha > 0 && p.colorIndex >= 0) {
        colorHexToIndex.set(p.colorHex.toLowerCase(), p.colorIndex);
      }
    }
  }

  let cursorX = Math.floor(profile.canvasWidth / 2);
  let cursorY = Math.floor(profile.canvasHeight / 2);
  let activeColorIndex = profile.colorMode === "mono" ? profile.startColorIndex : -1;
  let pickerCol = 2; // Default focus is 7px round (col 2, row 0)
  let pickerRow = 0;
  let activeBrushSize: BrushSize = 7;

  const stamp = (cx: number, cy: number) => {
    const r = Math.floor(activeBrushSize / 2);
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const px = cx + dx;
        const py = cy + dy;
        if (px >= 0 && py >= 0 && px < width && py < height) {
          canvas[py * width + px] = activeColorIndex;
        }
      }
    }
  };

  let i = 0;
  while (i < commands.length) {
    const cmd = commands[i]!;
    // Detect brush picker macro: BTN X, W 150, BTN X, W 150, [M dx dy, W 150], BTN A, W 150, BTN B, W 1000
    if (cmd.type === 'stick' && commands[i + 2]?.type === 'stick') {
      cursorX = Math.floor(profile.canvasWidth / 2);
      cursorY = Math.floor(profile.canvasHeight / 2);
      i += createRecenterMacroCommands().length;
      continue;
    }
    const nextX = commands[i + 2];
    if (
      cmd.type === "press" &&
      cmd.button === "X" &&
      nextX?.type === "press" &&
      nextX.button === "X"
    ) {
      let j = i + 4;
      if (commands[j]?.type === "move") {
        const m = commands[j] as { type: "move"; dx: number; dy: number };
        pickerCol += m.dx;
        pickerRow += m.dy;
        j += 2;
      }
      activeBrushSize = brushSizes[Math.max(0, Math.min(brushSizes.length - 1, pickerCol))] ?? 1;
      // Skip BTN A, W 150, BTN B, W 1000
      i = j + 4;
      continue;
    }

    if (cmd.type === "paletteConfig") {
      const colorIdx = colorHexToIndex.get(cmd.colorHex.toLowerCase()) ?? -1;
      paletteSlots[cmd.slot] = colorIdx;
      activeColorIndex = colorIdx;
    } else if (cmd.type === "basicPaletteConfig") {
      const colorIdx = cmd.row * 12 + cmd.col;
      paletteSlots[cmd.slot] = colorIdx;
      activeColorIndex = colorIdx;
    } else if (cmd.type === "color") {
      activeColorIndex =
        profile.colorMode === "mono" ? cmd.index : (paletteSlots[cmd.index] ?? -1);
    } else if (cmd.type === "move") {
      cursorX += cmd.dx;
      cursorY += cmd.dy;
    } else if (cmd.type === "draw") {
      stamp(cursorX, cursorY);
    } else if (cmd.type === "line") {
      const steps = Math.abs(cmd.dx) + Math.abs(cmd.dy);
      const stepX = cmd.dx === 0 ? 0 : cmd.dx > 0 ? 1 : -1;
      const stepY = cmd.dy === 0 ? 0 : cmd.dy > 0 ? 1 : -1;
      const stride = cmd.stride ?? 1;
      stamp(cursorX, cursorY);
      for (let s = 1; s <= steps; s += 1) {
        cursorX += stepX;
        cursorY += stepY;
        if (stride <= 1 || s % stride === 0) {
          stamp(cursorX, cursorY);
        }
      }
    }

    i += 1;
  }

  let missingPixels = 0;
  let extraPixels = 0;
  let wrongColorPixels = 0;

  for (let y = 0; y < height; y += 1) {
    const row = pixelMap[y];
    for (let x = 0; x < width; x += 1) {
      const p = row?.[x];
      const expected = p && p.alpha > 0 && p.colorIndex >= 0 ? p.colorIndex : -1;
      const actual = canvas[y * width + x]!;
      if (expected === actual) continue;
      if (expected >= 0 && actual < 0) missingPixels += 1;
      else if (expected < 0 && actual >= 0) extraPixels += 1;
      else wrongColorPixels += 1;
    }
  }

  return {
    exact: missingPixels === 0 && extraPixels === 0 && wrongColorPixels === 0,
    missingPixels,
    extraPixels,
    wrongColorPixels,
  };
}

// Only transform canvas moves, never palette/brush setup or the initial resume hop.
function recenterBody(plan: GeneratedMixedBrushPlan, map: PixelMap, profile: DrawingProfile): GeneratedMixedBrushPlan {
  const macro = createRecenterMacroCommands();
  const macroMs = estimateRuntimeMs(macro, profile);
  const step = profile.buttonPressDuration + profile.inputDelay;
  const center = plan.resumePlan.initialCursor;
  const commands: DrawCommand[] = [];
  let index = 0, count = 0, sliceIndex = 0;
  const slices = plan.timing.slices.map(s => ({ ...s }));
  const segments = plan.resumePlan.segments.map(segment => {
    while (index < segment.bodyStartCommandIndex) commands.push(plan.commands[index++]!);
    const bodyStartCommandIndex = commands.length;
    let { x, y } = segment.firstCanvasPosition;
    while (index < segment.commandEndExclusive) {
      const cmd = plan.commands[index++]!;
      if (cmd.type === 'line' || cmd.type === 'move') { x += cmd.dx; y += cmd.dy; }
      if (cmd.type === 'line' || cmd.type === 'draw') sliceIndex++;
      if (cmd.type === 'move') {
        const dx = x - center.x, dy = y - center.y;
        const steps = Math.abs(dx) + Math.abs(dy);
        const saving = (Math.abs(cmd.dx) + Math.abs(cmd.dy) - steps) * step - macroMs;
        if (saving > 0) {
          commands.push(...macro);
          if (steps) commands.push(moveCommand(dx, dy));
          count++;
          const slice = slices[sliceIndex]!;
          slice.moveSteps = steps;
          slice.estimatedMs -= saving;
          continue;
        }
      }
      commands.push(cmd);
    }
    return { ...segment, bodyStartCommandIndex, commandEndExclusive: commands.length };
  });
  if (!count) return plan;
  while (index < plan.commands.length) commands.push(plan.commands[index++]!);
  const totalMs = estimateRuntimeMs(commands, profile);
  const saved = plan.timing.totalMs - totalMs;
  if (saved <= 0 || !verifyMixedBrushCommands(commands, map, profile).exact) return plan;
  return { ...plan, commands, resumePlan: { ...plan.resumePlan, segments },
    timing: { ...plan.timing, slices, totalMs, candidateMs: totalMs, moveMs: plan.timing.moveMs - saved, savedMs: plan.timing.fixedMs - totalMs },
    recenterStats: { recenterCount: count, recenterCandidates: count, recenterSavedMs: saved,
      recenterMacroMs: macroMs, recenterThresholdSteps: Math.floor(macroMs / step) + 1 } };
}
