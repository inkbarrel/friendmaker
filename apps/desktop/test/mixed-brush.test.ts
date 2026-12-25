import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import {
  analyzeMixedBrush,
  estimateMixedBrush,
  generateMixedBrushPlan,
  verifyMixedBrushCommands,
} from "../src/app/mixedBrush.js";
import { buildRecoveryExecutionPlan } from "../src/app/recovery.js";
import { buildAutomaticBrushSetupCommands } from "../src/brushBehavior.js";
import { DEFAULT_PROFILE } from "../src/config/defaultProfile.js";
import { serializeCommands } from "../src/protocol/serializer.js";
import { SimulatedAckSender } from "../src/simulator/sender.js";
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
  // The isolated white pixel at (54, 0) must stay 1px while overlapping medium brushes can cover the remaining black edge
  assert.equal(
    result.groups.find((group) => group.colorIndex === 1 && group.brushSize === 1)?.pixels,
    1,
  );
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

test("mixed brush API returns executable commands and recovery plan", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "friendmaker-mixed-"));
  const server = await startWebServer({ port: 0, recoverySessionsRoot: root });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const png = await sharp({ create: { width: 27, height: 27, channels: 4, background: "#000000" } }).png().toBuffer();
  const response = await fetch(`${server.url}/api/generate`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ imageDataUrl: `data:image/png;base64,${png.toString("base64")}`, size: 27,
      previewScale: 1, mode: "mono", brushSize: 19, drawingStrategy: "mixed-1" }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json() as {
    commands: string[];
    resumePlan: { segments: Array<{ resumePrefixCommands: string[] }> } | null;
    profile: { brushSize: number; drawingStrategy: string };
    stats: { commandCount: number; estimatedRuntimeMs: number; mixedBrush: { totalPixels: number; totalStamps: number; timing: { mixedPlanUsed: boolean } } };
  };
  assert.equal(payload.profile.brushSize, 1);
  assert.equal(payload.profile.drawingStrategy, "mixed-1");
  assert.ok(payload.commands.length > 0);
  assert.equal(payload.stats.commandCount, payload.commands.length);
  assert.ok(payload.resumePlan && payload.resumePlan.segments.length > 0);
  assert.ok(payload.stats.estimatedRuntimeMs > 0);
  assert.equal(payload.stats.mixedBrush.totalPixels, 729);
  assert.equal(payload.stats.mixedBrush.totalStamps, 1);
  assert.equal(payload.stats.mixedBrush.timing.mixedPlanUsed, true);
});

test("brush switch can navigate from a remembered square brush and waits for canvas return", () => {
  const commands = buildAutomaticBrushSetupCommands({ brushSize: 1, brushShape: "square" },
    { brushSize: 27, brushShape: "square" }, "remembered");
  assert.ok(commands.some((command) => command.type === "move" && command.dx === -5 && command.dy === 0));
  assert.deepEqual(commands.at(-1), { type: "wait", ms: 1000 });
  assert.equal(commands.filter((command) => command.type === "press" && command.button === "A").length, 1);
  assert.equal(commands.filter((command) => command.type === "press" && command.button === "B").length, 1);
});

test("mixed timing totals costs and matches fixed coverage when no larger brush fits", () => {
  const map = solid(3, 3);
  map[1]![1]!.alpha = 0;
  const estimate = estimateMixedBrush(analyzeMixedBrush(map), map, { ...DEFAULT_PROFILE, canvasWidth: 3, canvasHeight: 3, brushSize: 1 });
  assert.equal(estimate.candidateSwitchCount, 1);
  assert.equal(estimate.totalMs, estimate.moveMs + estimate.paintMs + estimate.brushMs + estimate.paletteMs);
  assert.ok(estimate.slices.every((slice) => slice.brushSize === 1));
  assert.ok(estimate.totalMs <= estimate.fixedMs);
});

test("mixed candidate falls back to fixed duration when fine-detail routing has no coarse gain", () => {
  const map = Array.from({ length: 32 }, (_, y) => Array.from({ length: 32 }, (_, x) => {
    const colorIndex = (x + y) % 2;
    return { x, y, alpha: colorIndex ? 0 : 255, colorIndex, colorHex: colorIndex ? "#ffffff" : "#000000" };
  }));
  const estimate = estimateMixedBrush(analyzeMixedBrush(map), map,
    { ...DEFAULT_PROFILE, canvasWidth: 32, canvasHeight: 32, brushSize: 1, colorMode: "palette" });
  assert.equal(estimate.mixedPlanUsed, false);
  assert.equal(estimate.totalMs, estimate.fixedMs);
  assert.equal(estimate.savedMs, 0);
  assert.equal(estimate.switchCount, 0);
});

test("opaque checkerboard can use a solid undercoat unlike a transparent checkerboard", () => {
  const map = Array.from({ length: 32 }, (_, y) => Array.from({ length: 32 }, (_, x) => {
    const colorIndex = (x + y) % 2;
    return { x, y, alpha: 255, colorIndex, colorHex: colorIndex ? "#ffffff" : "#000000" };
  }));
  const profile = { ...DEFAULT_PROFILE, canvasWidth: 32, canvasHeight: 32, brushSize: 1 as const, colorMode: 'palette' as const };
  const plan = generateMixedBrushPlan(map, profile);
  assert.ok(plan.timing.totalMs < plan.timing.fixedMs);
  assert.ok(verifyMixedBrushCommands(plan.commands, map, profile).exact);
});

test("mixed brush commands reconstruct multi-color blocks with holes 100% pixel-exact and support recovery", async () => {
  const width = 64;
  const height = 64;
  const map: PixelMap = Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => {
      // Transparent border on bottom-right corner
      if (x >= 60 && y >= 60) {
        return { x, y, alpha: 0, colorIndex: -1, colorHex: "#000000" };
      }
      // Inner blue square with a 1px red cross inside
      if (x >= 16 && x < 48 && y >= 16 && y < 48) {
        if (x === 32 || y === 32) {
          return { x, y, alpha: 255, colorIndex: 2, colorHex: "#e35245" };
        }
        return { x, y, alpha: 255, colorIndex: 1, colorHex: "#307ac4" };
      }
      return { x, y, alpha: 255, colorIndex: 0, colorHex: "#82b9dc" };
    }),
  );

  const profile = {
    ...DEFAULT_PROFILE,
    canvasWidth: width,
    canvasHeight: height,
    brushSize: 1 as const,
    colorMode: "palette" as const,
    colorCount: 3,
    palette: ["#82b9dc", "#307ac4", "#e35245"],
  };

  const mixedPlan = generateMixedBrushPlan(map, profile);
  assert.equal(mixedPlan.timing.mixedPlanUsed, true);
  assert.ok(mixedPlan.timing.totalMs < mixedPlan.timing.fixedMs, "expected mixed plan to be strictly faster than fixed 1px");

  // Verify 100% pixel-exact reconstruction
  const verification = verifyMixedBrushCommands(mixedPlan.commands, map, profile);
  assert.deepEqual(verification, {
    exact: true,
    missingPixels: 0,
    extraPixels: 0,
    wrongColorPixels: 0,
  });

  // Verify recovery execution plan completes to the original total
  const serialized = serializeCommands(mixedPlan.commands);
  assert.ok(mixedPlan.resumePlan.segments.length >= 3);
  const midCommand = Math.floor(serialized.length / 2);
  const recovery = buildRecoveryExecutionPlan({
    commands: serialized,
    resumePlan: mixedPlan.resumePlan,
    completedCommands: midCommand,
  });
  let completed = recovery.resumedFromCompletedCommands;
  await new SimulatedAckSender().send(recovery.commands, {
    ackTimeoutMs: profile.ackTimeoutMs,
    retries: 0,
    ackDelayMs: 0,
    onProgress: ({ index }) => {
      completed = recovery.progressMap[index - 1] ?? completed;
    },
  });
  assert.equal(completed, serialized.length);
});


test('layered fill repairs future details and preserves transparent holes', () => {
  const map = solid(96, 96);
  for (const row of map) for (const p of row) {
    if (p.x >= 43 && p.x < 49 && p.y >= 43 && p.y < 49) {
      p.alpha = 0; p.colorIndex = -1;
    } else if (p.x % 8 === 3 && p.y % 8 === 3) {
      p.colorIndex = 1; p.colorHex = '#ff0000';
    }
  }
  const profile = { ...DEFAULT_PROFILE, canvasWidth: 96, canvasHeight: 96,
    colorMode: 'palette' as const, brushSize: 1 as const, palette: ['#000000', '#ff0000'] };
  const plan = generateMixedBrushPlan(map, profile);
  assert.match(plan.timing.assumptions, /分层/);
  assert.ok(verifyMixedBrushCommands(plan.commands, map, profile).exact);
  assert.equal(plan.analysis.totalPixels, 96 * 96 - 36);
  for (const segment of plan.resumePlan.segments) {
    assert.ok(['line', 'draw'].includes(plan.commands[segment.bodyStartCommandIndex]!.type));
  }
});
