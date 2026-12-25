import assert from "node:assert/strict";
import { test } from "node:test";

import sharp from "sharp";

import { generateDrawPlan } from "../src/app/generateDrawPlan.js";
import { DEFAULT_PALETTE } from "../src/config/defaultProfile.js";
import { OFFICIAL_PALETTE } from "../src/config/officialPalette.js";
import { pixelizeImage } from "../src/image/pixelize.js";
import { colorDistanceSquared, compositeOnWhite, parseHexColor } from "../src/utils/colors.js";
import type { DrawingProfile } from "../src/types.js";

const OFFICIAL_REGRESSION_TARGETS = [
  2, 5, 6, 7, 8, 9, 16, 17, 22, 24, 27, 28, 29, 31, 33, 34, 36, 38, 40, 41, 42, 43,
  44, 45, 46, 48, 51, 52, 54, 55, 56, 59, 60, 61, 62, 70, 71, 72, 73, 75, 76, 79, 81, 83,
];

interface RawRgbaImage {
  width: number;
  height: number;
  channels: 4;
  data: Buffer;
}

function makeProfile(overrides: Partial<DrawingProfile> = {}): DrawingProfile {
  return {
    profileName: "test",
    baudRate: 115200,
    canvasWidth: 256,
    canvasHeight: 256,
    resizeMode: "contain",
    cellMoveDuration: 80,
    inputDelay: 100,
    homeDuration: 1800,
    buttonPressDuration: 100,
    colorChangeDuration: 450,
    ackTimeoutMs: 2_000,
    commandRetryCount: 1,
    drawButton: "A",
    colorMode: "mono",
    colorCount: 2,
    monoThreshold: 128,
    palette: ["#000000", "#ffffff"],
    brushSize: 1,
    brushShape: "square",
    startCursor: "center",
    startTool: "pen",
    startColorIndex: 0,
    centerToTopLeftDx: 0,
    centerToTopLeftDy: 0,
    ...overrides,
  };
}

function buildNoisyOfficialRegressionSource(seed: number): RawRgbaImage {
  let value = seed >>> 0;
  const rand = () => {
    value = (value * 1_664_525 + 1_013_904_223) >>> 0;
    return value / 4_294_967_296;
  };
  const blockSize = 6;
  const columns = 4;
  const rows = Math.ceil(OFFICIAL_REGRESSION_TARGETS.length / columns);
  const width = columns * blockSize;
  const height = rows * blockSize;
  const data = Buffer.alloc(width * height * 4);
  const palette = OFFICIAL_PALETTE.map((colorHex) => parseHexColor(colorHex));

  for (const [index, targetIndex] of OFFICIAL_REGRESSION_TARGETS.entries()) {
    const baseColor = palette[targetIndex];

    if (!baseColor) {
      continue;
    }

    const originX = (index % columns) * blockSize;
    const originY = Math.floor(index / columns) * blockSize;

    for (let y = 0; y < blockSize; y += 1) {
      for (let x = 0; x < blockSize; x += 1) {
        const offset = ((originY + y) * width + (originX + x)) * 4;
        const deltaR = Math.round((rand() - 0.5) * 24);
        const deltaG = Math.round((rand() - 0.5) * 24);
        const deltaB = Math.round((rand() - 0.5) * 24);

        data[offset] = Math.max(0, Math.min(255, baseColor.r + deltaR));
        data[offset + 1] = Math.max(0, Math.min(255, baseColor.g + deltaG));
        data[offset + 2] = Math.max(0, Math.min(255, baseColor.b + deltaB));
        data[offset + 3] = 255;
      }
    }
  }

  return { width, height, channels: 4, data };
}

async function rawImageToPng(image: RawRgbaImage): Promise<Buffer> {
  return sharp(image.data, {
    raw: {
      width: image.width,
      height: image.height,
      channels: image.channels,
    },
  })
    .png()
    .toBuffer();
}

function getDirectNearestOfficialColorIndexes(image: RawRgbaImage): number[] {
  const paletteEntries = OFFICIAL_PALETTE.map((colorHex, colorIndex) => ({
    colorIndex,
    rgb: parseHexColor(colorHex),
  }));
  const usedIndexes = new Set<number>();

  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * image.channels;
      const alpha = image.channels >= 4 ? (image.data[offset + 3] ?? 255) : 255;

      if (alpha <= 16) {
        continue;
      }

      const rgb = compositeOnWhite(
        image.data[offset] ?? 0,
        image.data[offset + 1] ?? 0,
        image.data[offset + 2] ?? 0,
        alpha,
      );
      let nearestEntry = paletteEntries[0];
      let nearestDistance = Number.POSITIVE_INFINITY;

      for (const entry of paletteEntries) {
        const distance = colorDistanceSquared(rgb, entry.rgb);

        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestEntry = entry;
        }
      }

      if (nearestEntry) {
        usedIndexes.add(nearestEntry.colorIndex);
      }
    }
  }

  return Array.from(usedIndexes).sort((left, right) => left - right);
}

test("official 84-color previews keep direct nearest official palette matches for noisy close colors", async () => {
  const source = buildNoisyOfficialRegressionSource(1);
  const profile = makeProfile({
    canvasWidth: source.width,
    canvasHeight: source.height,
    brushSize: 1,
    colorMode: "official",
    colorCount: 84,
    palette: OFFICIAL_PALETTE.slice(),
  });
  const pixelized = await pixelizeImage(await rawImageToPng(source), profile);
  const expectedIndexes = getDirectNearestOfficialColorIndexes(source);

  assert.deepEqual(pixelized.usedColorIndexes, expectedIndexes);
  assert.equal(pixelized.usedColorIndexes.includes(0), true);
  assert.equal(pixelized.usedColorIndexes.includes(2), true);
  assert.equal(pixelized.usedColorIndexes.includes(18), true);
  assert.equal(pixelized.usedColorIndexes.includes(68), true);
  assert.equal(pixelized.usedColorIndexes.includes(80), true);
});

test("official color limiting keeps the final drawable cell map within the requested count and deterministic", async () => {
  const source = buildNoisyOfficialRegressionSource(1);
  const input = await rawImageToPng(source);
  const profile = makeProfile({
    canvasWidth: source.width,
    canvasHeight: source.height,
    brushSize: 3,
    colorMode: "official",
    colorCount: 32,
    palette: OFFICIAL_PALETTE.slice(),
  });
  const first = await pixelizeImage(input, profile);
  const second = await pixelizeImage(input, profile);

  assert.equal(first.usedColorIndexes.length <= 32, true);
  assert.deepEqual(second.usedColorIndexes, first.usedColorIndexes);
  assert.deepEqual(second.pixelMap, first.pixelMap);
});

test("palette previews never report more colors than the user selected", async () => {
  const source = buildNoisyOfficialRegressionSource(7);
  const input = await rawImageToPng(source);

  for (const colorCount of [8, 32, 84]) {
    const profile = makeProfile({
      canvasWidth: source.width,
      canvasHeight: source.height,
      brushSize: 1,
      colorMode: "palette",
      colorCount,
      palette: DEFAULT_PALETTE.slice(0, colorCount),
    });
    const plan = await generateDrawPlan(input, profile, 1);

    assert.equal(plan.usedColorIndexes.length <= colorCount, true);
    assert.equal(plan.paletteHexes.length <= colorCount, true);
    assert.equal(plan.paletteHexes.length, plan.usedColorIndexes.length);
  }
});

test("palette mode composites semi-transparent fringes onto white instead of darkening them", async () => {
  const width = 32;
  const height = 32;
  const data = Buffer.alloc(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      if (x < 16) {
        // Semi-transparent dark anti-aliasing fringe (alpha=32 => composites to ~223 on white)
        data[offset] = 0;
        data[offset + 1] = 0;
        data[offset + 2] = 0;
        data[offset + 3] = 32;
      } else {
        data[offset] = 250;
        data[offset + 1] = 240;
        data[offset + 2] = 240;
        data[offset + 3] = 255;
      }
    }
  }

  const input = await rawImageToPng({ width, height, channels: 4, data });
  const profile = makeProfile({
    canvasWidth: width,
    canvasHeight: height,
    brushSize: 1,
    colorMode: "palette",
    colorCount: 8,
    palette: DEFAULT_PALETTE.slice(0, 8),
  });
  const pixelized = await pixelizeImage(input, profile);
  const fringePixel = pixelized.pixelMap[8]?.[4];
  assert.ok(fringePixel);
  const fringeRgb = parseHexColor(fringePixel.colorHex);
  // Composited on white, RGB(0,0,0,a=32) is RGB(223,223,223), never near-black.
  assert.ok(fringeRgb.r >= 200 && fringeRgb.g >= 200 && fringeRgb.b >= 200);
});

test("low-color palette mode preserves bright vivid foreground tones alongside large dark backgrounds", async () => {
  const width = 64;
  const height = 64;
  const data = Buffer.alloc(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      let r = 20 + Math.floor((x / width) * 35);
      let g = 18 + Math.floor((y / height) * 30);
      let b = 32 + Math.floor(((x + y) / (width + height)) * 35);

      if (x >= 10 && x < 24 && y >= 10 && y < 24) {
        // Warm peach skin patch
        r = 248;
        g = 188;
        b = 148;
      } else if (x >= 34 && x < 48 && y >= 10 && y < 24) {
        // Vivid pink hair patch
        r = 235;
        g = 90;
        b = 145;
      } else if (x >= 22 && x < 36 && y >= 34 && y < 48) {
        // Bright sky blue patch
        r = 80;
        g = 175;
        b = 245;
      }

      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }

  const input = await rawImageToPng({ width, height, channels: 4, data });
  const profile = makeProfile({
    canvasWidth: width,
    canvasHeight: height,
    brushSize: 1,
    colorMode: "palette",
    colorCount: 8,
    palette: DEFAULT_PALETTE.slice(0, 8),
  });
  const pixelized = await pixelizeImage(input, profile);
  const skin = parseHexColor(pixelized.pixelMap[16]![16]!.colorHex);
  const pink = parseHexColor(pixelized.pixelMap[16]![40]!.colorHex);
  const blue = parseHexColor(pixelized.pixelMap[40]![28]!.colorHex);

  assert.ok(skin.r > 210 && skin.g > 150, `expected bright warm skin, got ${JSON.stringify(skin)}`);
  assert.ok(pink.r > 190 && pink.r - pink.g > 80, `expected vivid pink, got ${JSON.stringify(pink)}`);
  assert.ok(blue.b > 200 && blue.b - blue.r > 100, `expected bright blue, got ${JSON.stringify(blue)}`);
});

test("low-color palette mode preserves minority warm hues against a large saturated cool background", async () => {
  const width = 64;
  const height = 64;
  const data = Buffer.alloc(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      // Large vibrant cool blue/violet gradient backdrop (>75% of canvas)
      let r = 24 + Math.floor((y / height) * 95);
      let g = 70 + Math.floor((y / height) * 45);
      let b = 225 - Math.floor((x / width) * 60);

      if (x >= 20 && x < 44 && y >= 24 && y < 48) {
        // Dark neutral clothing
        r = 46;
        g = 42;
        b = 54;
      }
      if (x >= 24 && x < 34 && y >= 14 && y < 24) {
        // Smaller warm amber/brown hair region (~2.4% of canvas)
        r = 165;
        g = 102;
        b = 84;
      }
      if (x >= 34 && x < 44 && y >= 14 && y < 24) {
        // Smaller warm rose/burgundy accent (~2.4% of canvas)
        r = 148;
        g = 72;
        b = 92;
      }

      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }

  const input = await rawImageToPng({ width, height, channels: 4, data });
  const profile = makeProfile({
    canvasWidth: width,
    canvasHeight: height,
    brushSize: 1,
    colorMode: "palette",
    colorCount: 8,
    palette: DEFAULT_PALETTE.slice(0, 8),
  });
  const pixelized = await pixelizeImage(input, profile);
  const warmHair = parseHexColor(pixelized.pixelMap[18]![28]!.colorHex);
  const warmRose = parseHexColor(pixelized.pixelMap[18]![38]!.colorHex);

  assert.ok(
    warmHair.r > warmHair.b + 20,
    `expected warm foreground hair slot to stay warm (r > b + 20), got ${JSON.stringify(warmHair)}`,
  );
  assert.ok(
    warmRose.r > warmRose.b + 10,
    `expected warm rose accent to avoid collapsing into cool blue/grey, got ${JSON.stringify(warmRose)}`,
  );
});
