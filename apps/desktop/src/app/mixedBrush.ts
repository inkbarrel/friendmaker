import type { BrushSize, PixelMap, DrawingProfile } from "../types.js";
import { buildAutomaticBrushSetupCommands } from "../brushBehavior.js";
import { estimateRuntimeMs, generateScanlinePlan } from "../path/scanline.js";
import { serializeCommands } from "../protocol/serializer.js";

export interface MixedBrushAnalysis {
  previewOnly: true;
  totalPixels: number;
  totalStamps: number;
  singlePixelStamps: number;
  savedStamps: number;
  groups: { brushSize: BrushSize; colorIndex: number; colorHex: string; stamps: number; pixels: number }[];
  stamps: { x: number; y: number; brushSize: BrushSize; colorIndex: number; colorHex: string }[];
}

// Coverage analysis in physical pixels only. This does not assume that the game
// can navigate between the centers or preserve cursor position when switching.
export function analyzeMixedBrush(pixelMap: PixelMap): MixedBrushAnalysis {
  const height = pixelMap.length;
  const width = pixelMap[0]?.length ?? 0;
  const covered = new Uint8Array(width * height);
  const groups: MixedBrushAnalysis["groups"] = [];
  const stamps: MixedBrushAnalysis["stamps"] = [];
  const groupMap = new Map<string, MixedBrushAnalysis["groups"][number]>();
  let totalPixels = 0;
  for (const row of pixelMap) for (const pixel of row) {
    if (pixel.alpha > 0 && pixel.colorIndex >= 0) totalPixels += 1;
  }
  for (const size of [27, 19, 13, 7, 3, 1] as const) {
    for (let y = 0; y <= height - size; y += 1) {
      for (let x = 0; x <= width - size; x += 1) {
        const first = pixelMap[y]?.[x];
        if (!first || first.alpha <= 0 || first.colorIndex < 0 || covered[y * width + x]) continue;
        let fits = true;
        for (let dy = 0; dy < size && fits; dy += 1) {
          for (let dx = 0; dx < size; dx += 1) {
            const pixel = pixelMap[y + dy]?.[x + dx];
            if (!pixel || pixel.alpha <= 0 || pixel.colorIndex !== first.colorIndex ||
                pixel.colorHex !== first.colorHex || covered[(y + dy) * width + x + dx]) {
              fits = false;
              break;
            }
          }
        }
        if (!fits) continue;
        for (let dy = 0; dy < size; dy += 1) covered.fill(1, (y + dy) * width + x, (y + dy) * width + x + size);
        const key = `${size}:${first.colorIndex}:${first.colorHex}`;
        let group = groupMap.get(key);
        if (!group) {
          group = { brushSize: size, colorIndex: first.colorIndex, colorHex: first.colorHex, stamps: 0, pixels: 0 };
          groupMap.set(key, group);
          groups.push(group);
        }
        group.stamps += 1;
        group.pixels += size * size;
        stamps.push({ x: x + Math.floor(size / 2), y: y + Math.floor(size / 2), brushSize: size,
          colorIndex: first.colorIndex, colorHex: first.colorHex });
      }
    }
  }
  const totalStamps = groups.reduce((sum, group) => sum + group.stamps, 0);
  return {
    previewOnly: true, totalPixels, totalStamps,
    singlePixelStamps: groups.filter((group) => group.brushSize === 1).reduce((sum, group) => sum + group.stamps, 0),
    savedStamps: totalPixels - totalStamps, groups, stamps,
  };
}

export function estimateMixedBrush(analysis: MixedBrushAnalysis, pixelMap: PixelMap, profile: DrawingProfile) {
  const onePixelProfile = { ...profile, brushSize: 1 as const, brushShape: "square" as const };
  const fixed = generateScanlinePlan(pixelMap, onePixelProfile);
  const fixedMs = estimateRuntimeMs(fixed.commands, onePixelProfile);
  // Keep palette setup/order/cost identical to the existing 1px baseline.
  const paletteCommands = fixed.commands.filter((command) =>
    ["color", "paletteConfig", "basicPaletteConfig", "basicPaletteReset"].includes(command.type) ||
    (command.type === "wait" && command.ms !== 150 && command.ms !== 3000));
  const colorOrder = fixed.resumePlan.segments.map((segment) => segment.colorHex);
  const groups = [...analysis.groups].sort((a, b) => {
    const ai = colorOrder.indexOf(a.colorHex), bi = colorOrder.indexOf(b.colorHex);
    return ai - bi || a.colorIndex - b.colorIndex || b.brushSize - a.brushSize;
  });
  let cursor = { x: Math.floor(profile.canvasWidth / 2), y: Math.floor(profile.canvasHeight / 2) };
  let previous: { brushSize: BrushSize; brushShape: "square" } | undefined;
  let moveSteps = 0, brushMs = 0, switchCount = 0;
  const slices = [];
  for (const group of groups) {
    const selected = { brushSize: group.brushSize, brushShape: "square" as const };
    const switching = !previous || previous.brushSize !== group.brushSize;
    const switchCommands = switching ? buildAutomaticBrushSetupCommands(selected, previous, "remembered") : [];
    const switchMs = estimateRuntimeMs(switchCommands, profile);
    brushMs += switchMs;
    if (switching) switchCount += 1;
    const points = analysis.stamps.filter((stamp) => stamp.brushSize === group.brushSize &&
      stamp.colorIndex === group.colorIndex && stamp.colorHex === group.colorHex);
    // Serpentine order; movement is estimated in physical 1px increments.
    const rows = [...new Set(points.map((point) => point.y))].sort((a, b) => a - b);
    const rowIndex = new Map(rows.map((y, index) => [y, index]));
    points.sort((a, b) => a.y - b.y || (((rowIndex.get(a.y) ?? 0) % 2) ? b.x - a.x : a.x - b.x));
    let steps = 0;
    for (const point of points) {
      steps += Math.abs(point.x - cursor.x) + Math.abs(point.y - cursor.y);
      cursor = point;
    }
    moveSteps += steps;
    slices.push({ ...group, moveSteps: steps, switchMs, switchCommands: serializeCommands(switchCommands),
      estimatedMs: (steps + group.stamps) * (profile.buttonPressDuration + profile.inputDelay) + switchMs });
    previous = selected;
  }
  const paletteMs = estimateRuntimeMs(paletteCommands, profile);
  const moveMs = moveSteps * (profile.buttonPressDuration + profile.inputDelay);
  const paintMs = analysis.totalStamps * (profile.buttonPressDuration + profile.inputDelay);
  const totalMs = paletteMs + brushMs + moveMs + paintMs;
  return { estimatedOnly: true, fixedMs, totalMs, paletteMs, brushMs, moveMs, paintMs,
    switchCount, savedMs: fixedMs - totalMs, recommended: totalMs < fixedMs, slices,
    assumptions: "切笔菜单记忆上次选项；切笔与调色保留位置；每次方向键移动1像素；未计串口/蓝牙额外延迟。待实机验证。" };
}
