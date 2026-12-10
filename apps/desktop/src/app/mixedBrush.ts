import type { BrushSize, PixelMap } from "../types.js";

export interface MixedBrushAnalysis {
  previewOnly: true;
  totalPixels: number;
  totalStamps: number;
  singlePixelStamps: number;
  savedStamps: number;
  groups: { brushSize: BrushSize; colorIndex: number; colorHex: string; stamps: number; pixels: number }[];
}

// Coverage analysis in physical pixels only. This does not assume that the game
// can navigate between the centers or preserve cursor position when switching.
export function analyzeMixedBrush(pixelMap: PixelMap): MixedBrushAnalysis {
  const height = pixelMap.length;
  const width = pixelMap[0]?.length ?? 0;
  const covered = new Uint8Array(width * height);
  const groups: MixedBrushAnalysis["groups"] = [];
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
      }
    }
  }
  const totalStamps = groups.reduce((sum, group) => sum + group.stamps, 0);
  return {
    previewOnly: true, totalPixels, totalStamps,
    singlePixelStamps: groups.filter((group) => group.brushSize === 1).reduce((sum, group) => sum + group.stamps, 0),
    savedStamps: totalPixels - totalStamps, groups,
  };
}
