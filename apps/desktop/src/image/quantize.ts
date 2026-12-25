import type { ColorMode, Pixel, PixelMap, RgbColor } from "../types.js";
import {
  colorDistanceSquared,
  compositeOnWhite,
  luminance,
  parseHexColor,
  rgbToHex,
} from "../utils/colors.js";

const TRANSPARENCY_ALPHA_THRESHOLD = 16;
const PALETTE_KMEANS_MAX_ITERATIONS = 18;
const PALETTE_OKLAB_CHROMA_WEIGHT = 1.6;
const PALETTE_HUE_SECTOR_COUNT = 12;
const PALETTE_HUE_CHROMA_FLOOR = 0.03;
const PALETTE_HUE_NOVELTY_BOOST = 6.0;
const PALETTE_SAME_HUE_DAMPEN = 1.2;
const SRGB_TO_LINEAR = Float64Array.from({ length: 256 }, (_, value) => {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
});

interface PaletteEntry {
  colorHex: string;
  colorIndex: number;
  rgb: RgbColor;
}

interface HistogramBin {
  count: number;
  linR: number;
  linG: number;
  linB: number;
}

interface OklabColorBin {
  count: number;
  seedWeight: number;
  sectorGate: number;
  linR: number;
  linG: number;
  linB: number;
  L: number;
  a: number;
  b: number;
  chroma: number;
  ux: number;
  uy: number;
}

interface PaletteCenter {
  L: number;
  a: number;
  b: number;
  r: number;
  g: number;
  bl: number;
  chroma: number;
  ux: number;
  uy: number;
}

function isTransparentAlpha(alpha: number): boolean {
  return alpha <= TRANSPARENCY_ALPHA_THRESHOLD;
}

function linearToSrgbByte(linear: number): number {
  const clamped = linear <= 0 ? 0 : linear >= 1 ? 1 : linear;
  const srgb =
    clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(srgb * 255)));
}

function rgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const R = SRGB_TO_LINEAR[r] ?? 0;
  const G = SRGB_TO_LINEAR[g] ?? 0;
  const B = SRGB_TO_LINEAR[b] ?? 0;
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

function oklabDistanceSquared(
  L1: number,
  a1: number,
  b1: number,
  L2: number,
  a2: number,
  b2: number,
): number {
  const dL = L1 - L2;
  const da = a1 - a2;
  const db = b1 - b2;
  return dL * dL + PALETTE_OKLAB_CHROMA_WEIGHT * (da * da + db * db);
}

function buildMonoPixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    monoThreshold: number;
    palette: string[];
  },
): PixelMap {
  const monoPalette = options.palette.slice(0, 2);
  const pixelMap: PixelMap = [];

  for (let y = 0; y < image.height; y += 1) {
    const row: Pixel[] = [];

    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * image.channels;
      const r = image.data[offset] ?? 0;
      const g = image.data[offset + 1] ?? 0;
      const b = image.data[offset + 2] ?? 0;
      const a = image.channels >= 4 ? (image.data[offset + 3] ?? 255) : 255;

      if (isTransparentAlpha(a)) {
        row.push({
          x,
          y,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      const rgb = compositeOnWhite(r, g, b, a);
      const colorIndex =
        luminance(rgb) < options.monoThreshold ? 0 : Math.min(1, monoPalette.length - 1);

      row.push({
        x,
        y,
        colorIndex,
        colorHex: monoPalette[colorIndex] ?? monoPalette[0] ?? "#000000",
        alpha: 255,
      });
    }

    pixelMap.push(row);
  }

  return pixelMap;
}

function buildPalettePixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    palette: string[];
    colorCount: number;
  },
): PixelMap {
  const targetColors = Math.max(2, options.colorCount || options.palette.length);
  const totalPixels = image.width * image.height;
  const pixelRgb = new Uint8Array(totalPixels * 3);
  const pixelVisible = new Uint8Array(totalPixels);
  const bins = new Map<number, HistogramBin>();
  let visibleCount = 0;

  for (let index = 0; index < totalPixels; index += 1) {
    const offset = index * image.channels;
    const r0 = image.data[offset] ?? 0;
    const g0 = image.data[offset + 1] ?? 0;
    const b0 = image.data[offset + 2] ?? 0;
    const alpha = image.channels >= 4 ? (image.data[offset + 3] ?? 255) : 255;

    if (isTransparentAlpha(alpha)) {
      continue;
    }

    // Composite semi-transparent anti-aliased edge pixels onto white so alpha
    // fringes do not collapse into dark halos or pull cluster means darker.
    const rgb = alpha < 255 ? compositeOnWhite(r0, g0, b0, alpha) : { r: r0, g: g0, b: b0 };
    pixelVisible[index] = 1;
    pixelRgb[index * 3] = rgb.r;
    pixelRgb[index * 3 + 1] = rgb.g;
    pixelRgb[index * 3 + 2] = rgb.b;
    visibleCount += 1;

    const binKey = ((rgb.r >> 2) << 12) | ((rgb.g >> 2) << 6) | (rgb.b >> 2);
    let bin = bins.get(binKey);
    if (!bin) {
      bin = { count: 0, linR: 0, linG: 0, linB: 0 };
      bins.set(binKey, bin);
    }
    bin.count += 1;
    bin.linR += SRGB_TO_LINEAR[rgb.r] ?? 0;
    bin.linG += SRGB_TO_LINEAR[rgb.g] ?? 0;
    bin.linB += SRGB_TO_LINEAR[rgb.b] ?? 0;
  }

  if (visibleCount === 0) {
    return Array.from({ length: image.height }, (_, y) =>
      Array.from({ length: image.width }, (_, x) => ({
        x,
        y,
        colorIndex: -1,
        colorHex: "#ffffff",
        alpha: 0,
      })),
    );
  }

  // At low color counts (e.g. 8-16 colors), gently boost perceptual chroma,
  // lightness salience, and cross-hue diversity on non-noise color bins so
  // large dark or single-hue backgrounds do not consume most slots and crush
  // bright/vivid or opposite-hue foreground tones.
  const lowColorFactor = Math.max(0, Math.min(1, (24 - targetColors) / 16));
  const hueDiversityFactor = Math.max(0, Math.min(1, (28 - targetColors) / 18));
  const minSalientCount = Math.max(8, visibleCount * 0.0005);
  const minSectorCount = Math.max(20, visibleCount * 0.008);
  const sectorCounts = new Float64Array(PALETTE_HUE_SECTOR_COUNT);
  const rawBins: Array<{
    count: number;
    linR: number;
    linG: number;
    linB: number;
    L: number;
    a: number;
    b: number;
    chroma: number;
    sector: number;
  }> = [];

  for (const bin of bins.values()) {
    const avgLinR = bin.linR / bin.count;
    const avgLinG = bin.linG / bin.count;
    const avgLinB = bin.linB / bin.count;
    const r = linearToSrgbByte(avgLinR);
    const g = linearToSrgbByte(avgLinG);
    const bl = linearToSrgbByte(avgLinB);
    const [L, a, b] = rgbToOklab(r, g, bl);
    const chroma = Math.hypot(a, b);
    let sector = -1;

    if (chroma >= PALETTE_HUE_CHROMA_FLOOR) {
      let angle = Math.atan2(b, a);
      if (angle < 0) {
        angle += Math.PI * 2;
      }
      sector = Math.min(
        PALETTE_HUE_SECTOR_COUNT - 1,
        Math.floor((angle / (Math.PI * 2)) * PALETTE_HUE_SECTOR_COUNT),
      );
      sectorCounts[sector]! += bin.count;
    }

    rawBins.push({
      count: bin.count,
      linR: avgLinR,
      linG: avgLinG,
      linB: avgLinB,
      L,
      a,
      b,
      chroma,
      sector,
    });
  }

  const colorBins: OklabColorBin[] = rawBins.map((bin) => {
    const salienceGate = Math.min(1, bin.count / minSalientCount);
    const effectiveExp = 1 - lowColorFactor * salienceGate * 0.32;
    const seedWeight =
      Math.pow(bin.count, effectiveExp) *
      (1 + lowColorFactor * salienceGate * 3.0 * bin.chroma) *
      (1 + lowColorFactor * salienceGate * 0.5 * bin.L);

    let sectorSupport = 0;
    if (bin.sector >= 0) {
      const prevSector = (bin.sector + PALETTE_HUE_SECTOR_COUNT - 1) % PALETTE_HUE_SECTOR_COUNT;
      const nextSector = (bin.sector + 1) % PALETTE_HUE_SECTOR_COUNT;
      sectorSupport =
        sectorCounts[bin.sector]! + 0.35 * (sectorCounts[prevSector]! + sectorCounts[nextSector]!);
    }

    const sectorGate = bin.sector >= 0 ? Math.min(1, sectorSupport / minSectorCount) : 0;
    const ux = bin.chroma > 1e-6 ? bin.a / bin.chroma : 0;
    const uy = bin.chroma > 1e-6 ? bin.b / bin.chroma : 0;

    return {
      count: bin.count,
      seedWeight,
      sectorGate,
      linR: bin.linR,
      linG: bin.linG,
      linB: bin.linB,
      L: bin.L,
      a: bin.a,
      b: bin.b,
      chroma: bin.chroma,
      ux,
      uy,
    };
  });

  // Deterministic max-weighted-distance seeding in perceptual OKLab space,
  // with cross-hue novelty gating at low color counts so distinct foreground
  // hue families survive large monochrome or single-hue backgrounds.
  const clusterCount = Math.min(targetColors, colorBins.length);
  const centers: PaletteCenter[] = [];
  let firstSeedIndex = 0;

  for (let i = 1; i < colorBins.length; i += 1) {
    if (colorBins[i]!.seedWeight > colorBins[firstSeedIndex]!.seedWeight) {
      firstSeedIndex = i;
    }
  }

  const pushSeed = (binIndex: number): void => {
    const bin = colorBins[binIndex]!;
    centers.push({
      L: bin.L,
      a: bin.a,
      b: bin.b,
      r: linearToSrgbByte(bin.linR),
      g: linearToSrgbByte(bin.linG),
      bl: linearToSrgbByte(bin.linB),
      chroma: bin.chroma,
      ux: bin.ux,
      uy: bin.uy,
    });
  };
  pushSeed(firstSeedIndex);

  const minDistanceByBin = new Float64Array(colorBins.length).fill(Number.POSITIVE_INFINITY);
  const maxHueSimilarityByBin = new Float64Array(colorBins.length).fill(-1);
  for (let seedStep = 1; seedStep < clusterCount; seedStep += 1) {
    const lastCenter = centers[seedStep - 1]!;
    const lastChromatic = lastCenter.chroma >= PALETTE_HUE_CHROMA_FLOOR;
    let bestBinIndex = 0;
    let bestScore = -1;

    for (let i = 0; i < colorBins.length; i += 1) {
      const bin = colorBins[i]!;
      const distance = oklabDistanceSquared(
        bin.L,
        bin.a,
        bin.b,
        lastCenter.L,
        lastCenter.a,
        lastCenter.b,
      );
      if (distance < minDistanceByBin[i]!) {
        minDistanceByBin[i] = distance;
      }
      if (lastChromatic && bin.chroma >= PALETTE_HUE_CHROMA_FLOOR) {
        const similarity = bin.ux * lastCenter.ux + bin.uy * lastCenter.uy;
        if (similarity > maxHueSimilarityByBin[i]!) {
          maxHueSimilarityByBin[i] = similarity;
        }
      }

      let hueFactor = 1;
      if (hueDiversityFactor > 0 && bin.chroma >= 0.035 && bin.sectorGate > 0) {
        const chromaGate = Math.min(1, (bin.chroma - 0.025) / 0.06);
        const maxSim = maxHueSimilarityByBin[i]!;
        const novelty = maxSim <= -0.99 ? 0.75 : Math.max(0, 0.5 * (1 - maxSim));
        if (novelty > 0.2) {
          hueFactor =
            1 +
            hueDiversityFactor * PALETTE_HUE_NOVELTY_BOOST * bin.sectorGate * chromaGate * novelty;
        } else if (maxSim > 0.78) {
          hueFactor = 1 / (1 + hueDiversityFactor * PALETTE_SAME_HUE_DAMPEN);
        }
      }

      const score = minDistanceByBin[i]! * bin.seedWeight * hueFactor;
      if (score > bestScore) {
        bestScore = score;
        bestBinIndex = i;
      }
    }

    pushSeed(bestBinIndex);
  }

  // Refine cluster centroids in OKLab using linear-light RGB averaging so wide
  // low-color clusters preserve optical brightness without gamma-2.2 darkening.
  const binAssignments = new Int32Array(colorBins.length).fill(-1);
  for (let iteration = 0; iteration < PALETTE_KMEANS_MAX_ITERATIONS; iteration += 1) {
    let changed = false;
    const sumLinR = new Float64Array(clusterCount);
    const sumLinG = new Float64Array(clusterCount);
    const sumLinB = new Float64Array(clusterCount);
    const sumCount = new Float64Array(clusterCount);

    for (let i = 0; i < colorBins.length; i += 1) {
      const bin = colorBins[i]!;
      let bestCluster = 0;
      let bestDistance = Number.POSITIVE_INFINITY;

      for (let c = 0; c < clusterCount; c += 1) {
        const center = centers[c]!;
        const distance = oklabDistanceSquared(bin.L, bin.a, bin.b, center.L, center.a, center.b);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestCluster = c;
        }
      }

      if (binAssignments[i] !== bestCluster) {
        changed = true;
        binAssignments[i] = bestCluster;
      }

      sumLinR[bestCluster]! += bin.linR * bin.count;
      sumLinG[bestCluster]! += bin.linG * bin.count;
      sumLinB[bestCluster]! += bin.linB * bin.count;
      sumCount[bestCluster]! += bin.count;
    }

    if (!changed) {
      break;
    }

    for (let c = 0; c < clusterCount; c += 1) {
      const count = sumCount[c]!;
      if (count <= 0) {
        continue;
      }
      const r = linearToSrgbByte(sumLinR[c]! / count);
      const g = linearToSrgbByte(sumLinG[c]! / count);
      const bl = linearToSrgbByte(sumLinB[c]! / count);
      const [L, a, b] = rgbToOklab(r, g, bl);
      const chroma = Math.hypot(a, b);
      centers[c] = {
        L,
        a,
        b,
        r,
        g,
        bl,
        chroma,
        ux: chroma > 1e-6 ? a / chroma : 0,
        uy: chroma > 1e-6 ? b / chroma : 0,
      };
    }
  }

  // Deduplicate identical sRGB hex centroids and assign every visible pixel to
  // its exact nearest final center.
  const uniqueCenters: PaletteCenter[] = [];
  const hexes: string[] = [];
  const seenHex = new Set<string>();

  for (const center of centers) {
    const hex = rgbToHex({ r: center.r, g: center.g, b: center.bl });
    if (!seenHex.has(hex)) {
      seenHex.add(hex);
      uniqueCenters.push(center);
      hexes.push(hex);
    }
  }

  const nearestByRgb = new Map<number, number>();
  const pixelMap: PixelMap = [];

  for (let y = 0; y < image.height; y += 1) {
    const row: Pixel[] = [];

    for (let x = 0; x < image.width; x += 1) {
      const index = y * image.width + x;

      if (!pixelVisible[index]) {
        row.push({
          x,
          y,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      const r = pixelRgb[index * 3]!;
      const g = pixelRgb[index * 3 + 1]!;
      const b = pixelRgb[index * 3 + 2]!;
      const rgbKey = (r << 16) | (g << 8) | b;
      let colorIndex = nearestByRgb.get(rgbKey);

      if (colorIndex === undefined) {
        const [L, a, ob] = rgbToOklab(r, g, b);
        let bestCluster = 0;
        let bestDistance = Number.POSITIVE_INFINITY;

        for (let c = 0; c < uniqueCenters.length; c += 1) {
          const center = uniqueCenters[c]!;
          const distance = oklabDistanceSquared(L, a, ob, center.L, center.a, center.b);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestCluster = c;
          }
        }

        colorIndex = bestCluster;
        nearestByRgb.set(rgbKey, colorIndex);
      }

      row.push({
        x,
        y,
        colorIndex,
        colorHex: hexes[colorIndex] ?? "#000000",
        alpha: 255,
      });
    }

    pixelMap.push(row);
  }

  return pixelMap;
}

function buildFixedPalettePixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  paletteEntries: PaletteEntry[],
): PixelMap {
  const pixelMap: PixelMap = [];

  for (let y = 0; y < image.height; y += 1) {
    const row: Pixel[] = [];

    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * image.channels;
      const r = image.data[offset] ?? 0;
      const g = image.data[offset + 1] ?? 0;
      const b = image.data[offset + 2] ?? 0;
      const a = image.channels >= 4 ? (image.data[offset + 3] ?? 255) : 255;

      if (isTransparentAlpha(a)) {
        row.push({
          x,
          y,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      const rgb = compositeOnWhite(r, g, b, a);

      let nearestColor = paletteEntries[0];
      let nearestDistance = Number.POSITIVE_INFINITY;

      for (const color of paletteEntries) {
        const distance = colorDistanceSquared(rgb, color.rgb);

        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestColor = color;
        }
      }

      row.push({
        x,
        y,
        colorIndex: nearestColor?.colorIndex ?? 0,
        colorHex: nearestColor?.colorHex ?? "#000000",
        alpha: 255,
      });
    }

    pixelMap.push(row);
  }

  return pixelMap;
}

function buildOfficialPalettePixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    palette: string[];
    colorCount: number;
  },
): PixelMap {
  const officialPaletteEntries = options.palette.map((colorHex, colorIndex) => ({
    colorHex,
    colorIndex,
    rgb: parseHexColor(colorHex),
  }));

  return buildFixedPalettePixelMap(image, officialPaletteEntries);
}

export function quantizePixels(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    colorMode: ColorMode;
    colorCount: number;
    monoThreshold: number;
    palette: string[];
  },
): PixelMap {
  if (options.colorMode === "mono") {
    return buildMonoPixelMap(image, options);
  }

  if (options.colorMode === "official") {
    return buildOfficialPalettePixelMap(image, options);
  }

  return buildPalettePixelMap(image, options);
}
