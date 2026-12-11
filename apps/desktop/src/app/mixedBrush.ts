import type { BrushSize, DrawingProfile, PixelMap } from "../types.js";
import { buildAutomaticBrushSetupCommands } from "../brushBehavior.js";
import { estimateRuntimeMs, generateScanlinePlan } from "../path/scanline.js";
import { serializeCommands } from "../protocol/serializer.js";
import { getLineCommandMetrics } from "../protocol/lineMetrics.js";
import { colorCommand, waitCommand } from "../protocol/commands.js";

const MIXED_SIZES = [27, 19, 13, 7, 3, 1] as const satisfies readonly BrushSize[];
type MixedSize = (typeof MIXED_SIZES)[number];
interface Tile { x: number; y: number; colorIndex: number; colorHex: string }
interface MixedRun {
  brushSize: MixedSize; colorIndex: number; colorHex: string; row: number;
  startX: number; endX: number; y: number; stamps: number; pixels: number;
}

export interface MixedBrushAnalysis {
  previewOnly: true;
  totalPixels: number;
  totalStamps: number;
  singlePixelStamps: number;
  savedStamps: number;
  groups: { brushSize: MixedSize; colorIndex: number; colorHex: string; stamps: number; pixels: number }[];
  runs: MixedRun[];
}

/** Cover only complete, uniform brush tiles; leave every border/transition pixel for smaller brushes. */
export function analyzeMixedBrush(pixelMap: PixelMap): MixedBrushAnalysis {
  const height = pixelMap.length;
  const width = pixelMap.reduce((max, row) => Math.max(max, row.length), 0);
  const covered = new Uint8Array(width * height);
  const totalPixels = pixelMap.reduce((sum, row) => sum + row.filter((p) => p.alpha > 0 && p.colorIndex >= 0).length, 0);
  const groups = new Map<string, MixedBrushAnalysis["groups"][number]>();
  const tilesBySize = new Map<MixedSize, Tile[]>();

  for (const size of MIXED_SIZES) {
    const columns = Math.floor(width / size);
    const rows = Math.floor(height / size);
    const originX = Math.floor((width - columns * size) / 2);
    const originY = Math.floor((height - rows * size) / 2);
    const tiles: Tile[] = [];
    for (let row = 0; row < rows; row += 1) {
      const y = originY + row * size;
      for (let column = 0; column < columns; column += 1) {
        const x = originX + column * size;
        const first = pixelMap[y]?.[x];
        if (!first || first.alpha <= 0 || first.colorIndex < 0) continue;
        let fits = true;
        for (let dy = 0; dy < size && fits; dy += 1) {
          for (let dx = 0; dx < size; dx += 1) {
            const index = (y + dy) * width + x + dx;
            const pixel = pixelMap[y + dy]?.[x + dx];
            if (!pixel || covered[index] || pixel.alpha <= 0 || pixel.colorIndex !== first.colorIndex || pixel.colorHex !== first.colorHex) {
              fits = false;
              break;
            }
          }
        }
        if (!fits) continue;
        for (let dy = 0; dy < size; dy += 1) covered.fill(1, (y + dy) * width + x, (y + dy) * width + x + size);
        tiles.push({ x: x + Math.floor(size / 2), y: y + Math.floor(size / 2), colorIndex: first.colorIndex, colorHex: first.colorHex });
        const key = `${size}:${first.colorIndex}:${first.colorHex}`;
        const group = groups.get(key) ?? { brushSize: size, colorIndex: first.colorIndex, colorHex: first.colorHex, stamps: 0, pixels: 0 };
        group.stamps += 1;
        group.pixels += size * size;
        groups.set(key, group);
      }
    }
    tilesBySize.set(size, tiles);
  }

  const runs: MixedRun[] = [];
  for (const size of MIXED_SIZES) {
    const byColorRow = new Map<string, Tile[]>();
    for (const tile of tilesBySize.get(size) ?? []) {
      const row = Math.round((tile.y - Math.floor(size / 2) - Math.floor((height - Math.floor(height / size) * size) / 2)) / size);
      const key = `${tile.colorIndex}:${tile.colorHex}:${row}`;
      const rowTiles = byColorRow.get(key) ?? [];
      rowTiles.push(tile);
      byColorRow.set(key, rowTiles);
    }
    for (const rowTiles of byColorRow.values()) {
      rowTiles.sort((a, b) => a.x - b.x);
      let current: Tile[] = [];
      const flush = () => {
        if (!current.length) return;
        const first = current[0]!, last = current.at(-1)!;
        const row = Math.round((first.y - Math.floor(size / 2) - Math.floor((height - Math.floor(height / size) * size) / 2)) / size);
        runs.push({ brushSize: size, colorIndex: first.colorIndex, colorHex: first.colorHex, row,
          startX: first.x, endX: last.x, y: first.y, stamps: current.length, pixels: current.length * size * size });
        current = [];
      };
      for (const tile of rowTiles) {
        if (current.length && tile.x - current.at(-1)!.x !== size) flush();
        current.push(tile);
      }
      flush();
    }
  }
  const groupList = [...groups.values()].sort((a, b) => b.brushSize - a.brushSize || a.colorIndex - b.colorIndex);
  const totalStamps = groupList.reduce((sum, group) => sum + group.stamps, 0);
  return { previewOnly: true, totalPixels, totalStamps,
    singlePixelStamps: groupList.filter((group) => group.brushSize === 1).reduce((sum, group) => sum + group.stamps, 0),
    savedStamps: totalPixels - totalStamps, groups: groupList, runs };
}

function chooseRunOrder(runs: MixedRun[], start: { x: number; y: number }) {
  const candidates = [
    [...runs].sort((a, b) => a.row - b.row || a.startX - b.startX),
    [...runs].sort((a, b) => a.row - b.row || b.endX - a.endX),
    [...runs].sort((a, b) => b.row - a.row || a.startX - b.startX),
    [...runs].sort((a, b) => b.row - a.row || b.endX - a.endX),
  ];
  let best = candidates[0] ?? [];
  let bestCost = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    let cursor = start;
    let cost = 0;
    for (const run of candidate) {
      const forward = Math.abs(cursor.x - run.startX) + Math.abs(cursor.y - run.y);
      const reverse = Math.abs(cursor.x - run.endX) + Math.abs(cursor.y - run.y);
      const reversed = reverse < forward;
      const entryX = reversed ? run.endX : run.startX;
      const exitX = reversed ? run.startX : run.endX;
      cost += Math.min(forward, reverse) + Math.abs(run.endX - run.startX);
      cursor = { x: exitX, y: run.y };
    }
    if (cost < bestCost) { bestCost = cost; best = candidate; }
  }
  return best;
}

export function estimateMixedBrush(analysis: MixedBrushAnalysis, pixelMap: PixelMap, profile: DrawingProfile) {
  const onePixelProfile = { ...profile, brushSize: 1 as const, brushShape: "square" as const };
  const fixed = generateScanlinePlan(pixelMap, onePixelProfile);
  const fixedMs = estimateRuntimeMs(fixed.commands, onePixelProfile);
  const inputCost = profile.buttonPressDuration + profile.inputDelay;
  const center = { x: Math.floor(profile.canvasWidth / 2), y: Math.floor(profile.canvasHeight / 2) };
  const initialBrushCommands = buildAutomaticBrushSetupCommands(onePixelProfile);
  const fixedBody = fixed.commands.slice(1 + initialBrushCommands.length);
  const measurePath = (commands: typeof fixed.commands) => {
    let moves = 0, paints = 0;
    for (const command of commands) {
      if (command.type === "move") moves += Math.abs(command.dx) + Math.abs(command.dy);
      else if (command.type === "line") {
        const metrics = getLineCommandMetrics(command.dx, command.dy, command.stride ?? 1);
        moves += metrics.steps;
        paints += metrics.usesDiscreteStride ? metrics.drawCount : 1;
      } else if (command.type === "draw" || command.type === "press") paints += 1;
    }
    return { moves, paints };
  };
  const configCommands = fixed.commands.filter((command) =>
    ["paletteConfig", "basicPaletteConfig", "basicPaletteReset"].includes(command.type));
  const paletteConfigMs = estimateRuntimeMs(configCommands, profile);
  const colorSelectMs = estimateRuntimeMs([colorCommand(0), waitCommand(500)], profile);
  const fixedMoves = measurePath(fixedBody);
  const fixedBrushMs = estimateRuntimeMs(initialBrushCommands, profile);
  const fixedColorCount = profile.colorMode === "mono"
    ? 0 : new Set(pixelMap.flatMap((row) => row.filter((p) => p.alpha > 0 && p.colorIndex >= 0).map((p) => p.colorIndex))).size;
  const fixedPaletteMs = paletteConfigMs + fixedColorCount * colorSelectMs;
  const fixedPathMs = (fixedMoves.moves + fixedMoves.paints) * inputCost;
  const fixedOtherMs = Math.max(0, fixedMs - fixedBrushMs - fixedPaletteMs - fixedPathMs);
  const fixedCost = { brushMs: fixedBrushMs, moveMs: fixedMoves.moves * inputCost,
    paintMs: fixedMoves.paints * inputCost, paletteMs: fixedPaletteMs + fixedOtherMs };

  const baselineOrder = fixed.resumePlan.segments.map((segment) => segment.colorHex);
  const coarseColorIds = [...new Set(analysis.runs.filter((run) => run.brushSize > 1).map((run) => run.colorIndex))].sort((a, b) => {
    const area = (id: number) => analysis.runs.filter((run) => run.colorIndex === id && run.brushSize > 1).reduce((sum, run) => sum + run.pixels, 0);
    const aColor = analysis.runs.find((run) => run.colorIndex === a)?.colorHex ?? "";
    const bColor = analysis.runs.find((run) => run.colorIndex === b)?.colorHex ?? "";
    return area(b) - area(a) || baselineOrder.indexOf(aColor) - baselineOrder.indexOf(bColor) || a - b;
  });
  const coarseRuns = analysis.runs.filter((run) => run.brushSize > 1);
  let cursor = center;
  let previous: { brushSize: BrushSize; brushShape: "square" } | undefined;
  let coarseMoves = 0, coarsePaints = 0, coarseBrushMs = 0, switchCount = 0;
  const slices: Array<MixedRun & { moveSteps: number; switchMs: number; switchCommands: string; estimatedMs: number }> = [];

  for (const colorIndex of coarseColorIds) {
    const colorRuns = coarseRuns.filter((run) => run.colorIndex === colorIndex);
    for (const size of MIXED_SIZES.filter((value) => value > 1)) {
      const candidates = colorRuns.filter((run) => run.brushSize === size);
      if (!candidates.length) continue;
      const selected = { brushSize: size, brushShape: "square" as const };
      const switching = !previous || previous.brushSize !== size;
      const switchCommands = switching
        ? buildAutomaticBrushSetupCommands(selected, previous, previous ? "remembered" : "default") : [];
      const switchMs = estimateRuntimeMs(switchCommands, profile);
      coarseBrushMs += switchMs;
      if (switching) switchCount += 1;
      const order = chooseRunOrder(candidates, cursor);
      let firstRunInGroup = true;
      for (const run of order) {
        const forward = Math.abs(cursor.x - run.startX) + Math.abs(cursor.y - run.y);
        const reverse = Math.abs(cursor.x - run.endX) + Math.abs(cursor.y - run.y);
        const reversed = reverse < forward;
        const entry = reversed ? run.endX : run.startX;
        const exit = reversed ? run.startX : run.endX;
        const steps = Math.min(forward, reverse) + Math.abs(run.endX - run.startX);
        const runSwitchMs = firstRunInGroup ? switchMs : 0;
        const runSwitchCommands = firstRunInGroup ? serializeCommands(switchCommands).join("\n") : "";
        slices.push({ ...run, startX: entry, endX: exit, moveSteps: steps, switchMs: runSwitchMs,
          switchCommands: runSwitchCommands, estimatedMs: (steps + run.stamps) * inputCost + runSwitchMs });
        firstRunInGroup = false;
        coarseMoves += steps;
        coarsePaints += run.stamps;
        cursor = { x: exit, y: run.y };
        previous = selected;
      }
    }
  }

  const residualMap = pixelMap.map((row) => row.map((pixel) => ({ ...pixel })));
  for (const run of coarseRuns) {
    for (let x = Math.min(run.startX, run.endX); x <= Math.max(run.startX, run.endX); x += run.brushSize) {
      const left = x - Math.floor(run.brushSize / 2);
      const top = run.y - Math.floor(run.brushSize / 2);
      for (let dy = 0; dy < run.brushSize; dy += 1) {
        for (let dx = 0; dx < run.brushSize; dx += 1) {
          const pixel = residualMap[top + dy]?.[left + dx];
          if (pixel) { pixel.alpha = 0; pixel.colorIndex = -1; }
        }
      }
    }
  }
  const residualPlan = generateScanlinePlan(residualMap, onePixelProfile);
  const residualPath = measurePath(residualPlan.commands);
  const residualColors = new Set(residualMap.flatMap((row) => row.filter((p) => p.alpha > 0 && p.colorIndex >= 0).map((p) => p.colorIndex)));
  const residualBrushCommands = buildAutomaticBrushSetupCommands(onePixelProfile, previous, previous ? "remembered" : "default");
  const residualBrushMs = residualColors.size > 0 ? estimateRuntimeMs(residualBrushCommands, profile) : 0;
  if (residualColors.size > 0 && (!previous || previous.brushSize !== 1)) switchCount += 1;
  const residualMoves = Math.abs(cursor.x - center.x) + Math.abs(cursor.y - center.y) + residualPath.moves;
  const residualPaints = residualPath.paints;
  const residualSelects = profile.colorMode === "mono" ? 0 : residualColors.size;
  const coarseSelects = profile.colorMode === "mono" ? 0 : coarseColorIds.length;
  const paletteMs = paletteConfigMs + (residualSelects + coarseSelects) * colorSelectMs;
  const brushMs = coarseBrushMs + residualBrushMs;
  const moveMs = (coarseMoves + residualMoves) * inputCost;
  const paintMs = (coarsePaints + residualPaints) * inputCost;
  const candidateMs = paletteMs + brushMs + moveMs + paintMs;
  const mixedPlanUsed = candidateMs <= fixedMs;
  const colorOrder = [...coarseColorIds.map((id) => analysis.runs.find((run) => run.colorIndex === id)?.colorHex ?? ""),
    ...baselineOrder.filter((hex) => !coarseColorIds.some((id) => analysis.runs.find((run) => run.colorIndex === id)?.colorHex === hex))];
  if (!mixedPlanUsed) {
    return { estimatedOnly: true, fixedMs, totalMs: fixedMs, candidateMs, ...fixedCost, switchCount: 0,
      candidateSwitchCount: switchCount, savedMs: 0, recommended: false, mixedPlanUsed, colorOrder, slices,
      assumptions: "混合候选慢于固定方案；采用时间已回退为固定方案估时。" };
  }
  return { estimatedOnly: true, fixedMs, totalMs: candidateMs, candidateMs, paletteMs, brushMs, moveMs, paintMs,
    switchCount, candidateSwitchCount: switchCount, savedMs: fixedMs - candidateMs, recommended: true,
    mixedPlanUsed, colorOrder, slices,
    assumptions: "粗笔刷只覆盖完整同色色块，细节沿用现有1px扫描线；切笔后位置和新网格对齐尚待实测。" };
}