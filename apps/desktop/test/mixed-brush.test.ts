import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { analyzeMixedBrush, estimateMixedBrush } from "../src/app/mixedBrush.js";
import { buildAutomaticBrushSetupCommands } from "../src/brushBehavior.js";
import { DEFAULT_PROFILE } from "../src/config/defaultProfile.js";
import type { PixelMap } from "../src/types.js";
import { startWebServer } from "../src/web/server.js";

function solid(width: number, height: number): PixelMap {
  return Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => ({
    x, y, alpha: 255, colorIndex: 0, colorHex: "#000000",
  })));
}

test("mixed coverage uses large uniform squares and preserves isolated single-pixel details", () => {
  const map = solid(28, 27);
  for (const row of map) row[27]!.colorHex = "#ffffff";
  for (const row of map) row[27]!.colorIndex = 1;
  const result = analyzeMixedBrush(map);
  assert.equal(result.totalPixels, 756);
  assert.equal(result.groups.find((group) => group.brushSize === 27)?.stamps, 1);
  assert.equal(result.singlePixelStamps, 27);
  assert.equal(result.totalStamps, 28);
  assert.equal(result.savedStamps, 728);
  assert.equal(result.groups.reduce((sum, group) => sum + group.pixels, 0), result.totalPixels);
});

test("mixed plan groups adjacent large tiles into one paint run and leaves the outer edge for smaller brushes", () => {
  const map = solid(55, 27);
  map[0]![54]!.colorIndex = 1;
  map[0]![54]!.colorHex = "#ffffff";
  const result = analyzeMixedBrush(map);
  const largeRun = result.runs.find((run) => run.brushSize === 27 && run.colorIndex === 0);
  assert.ok(largeRun);
  assert.equal(largeRun.stamps, 2);
  assert.equal(largeRun.endX - largeRun.startX, 27);
  assert.equal(result.groups.filter((group) => group.brushSize === 1).reduce((sum, group) => sum + group.pixels, 0), 27);
  assert.equal(result.groups.reduce((sum, group) => sum + group.pixels, 0), result.totalPixels);
});

test("mixed coverage cannot cross transparency, absent cells or another color", () => {
  const map = solid(3, 3);
  map[1]![1]!.alpha = 0;
  assert.equal(analyzeMixedBrush(map).totalStamps, 8);
  map[1]![1]!.alpha = 255;
  map[1]![1]!.colorIndex = 1;
  assert.equal(analyzeMixedBrush(map).singlePixelStamps, 9);
  assert.deepEqual(analyzeMixedBrush([]).groups, []);
  assert.equal(analyzeMixedBrush([map[0]!, []]).totalStamps, 3);
});

test("mixed preview API returns coverage and no executable commands or resume plan", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "friendmaker-mixed-"));
  const server = await startWebServer({ port: 0, recoverySessionsRoot: root });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const png = await sharp({ create: { width: 3, height: 3, channels: 4, background: "#000000" } }).png().toBuffer();
  const response = await fetch(`${server.url}/api/generate`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ imageDataUrl: `data:image/png;base64,${png.toString("base64")}`, size: 27,
      previewScale: 1, mode: "mono", brushSize: 19, drawingStrategy: "mixed-1-preview" }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json() as { commands: string[]; resumePlan: unknown; profile: { brushSize: number };
    stats: { commandCount: number; estimatedRuntimeMs: number | null; mixedBrush: { totalPixels: number; totalStamps: number } } };
  assert.equal(payload.profile.brushSize, 1);
  assert.deepEqual(payload.commands, []);
  assert.equal(payload.resumePlan, null);
  assert.equal(payload.stats.commandCount, 0);
  assert.ok(Number(payload.stats.estimatedRuntimeMs) > 0);
  assert.equal(payload.stats.mixedBrush.totalPixels, 729);
  assert.equal(payload.stats.mixedBrush.totalStamps, 1);
});

test("brush switch can navigate from a remembered square brush and waits for canvas return", () => {
  const commands = buildAutomaticBrushSetupCommands({ brushSize: 1, brushShape: "square" },
    { brushSize: 27, brushShape: "square" }, "remembered");
  assert.ok(commands.some((command) => command.type === "move" && command.dx === -5 && command.dy === 0));
  assert.deepEqual(commands.at(-1), { type: "wait", ms: 3000 });
  assert.equal(commands.filter((command) => command.type === "press" && command.button === "A").length, 3);
});

test("mixed timing totals costs and matches fixed coverage when no larger brush fits", () => {
  const map = solid(3, 3);
  map[1]![1]!.alpha = 0;
  const estimate = estimateMixedBrush(analyzeMixedBrush(map), map, { ...DEFAULT_PROFILE, canvasWidth: 3, canvasHeight: 3, brushSize: 1 });
  assert.equal(estimate.candidateSwitchCount, 1);
  assert.equal(estimate.totalMs, estimate.moveMs + estimate.paintMs + estimate.brushMs + estimate.paletteMs);
  assert.ok(estimate.slices.every((slice) => slice.brushSize === 1));
  assert.equal(estimate.paintMs, 4 * 110);
  assert.ok(estimate.totalMs <= estimate.fixedMs);
});

test("mixed candidate falls back to fixed duration when fine-detail routing is slower", () => {
  const map = Array.from({ length: 32 }, (_, y) => Array.from({ length: 32 }, (_, x) => {
    const colorIndex = (x + y) % 2;
    return { x, y, alpha: 255, colorIndex, colorHex: colorIndex ? "#ffffff" : "#000000" };
  }));
  const estimate = estimateMixedBrush(analyzeMixedBrush(map), map,
    { ...DEFAULT_PROFILE, canvasWidth: 32, canvasHeight: 32, brushSize: 1, colorMode: "palette" });
  assert.ok(estimate.candidateMs > estimate.fixedMs);
  assert.equal(estimate.mixedPlanUsed, false);
  assert.equal(estimate.totalMs, estimate.fixedMs);
  assert.equal(estimate.savedMs, 0);
  assert.equal(estimate.switchCount, 0);
});
