import { moveCommand, pressButtonCommand, waitCommand, type DrawCommand } from "./protocol/commands.js";
import type { BrushShape, BrushSize, DrawingProfile } from "./types.js";

const BRUSH_PICKER_EXIT_SETTLE_MS = 1_000;
const BRUSH_PICKER_UI_SETTLE_MS = 150;
const DEFAULT_BRUSH_SELECTOR_COLUMN = 2;
const DEFAULT_BRUSH_SELECTOR_ROW = 0;
const BRUSH_SELECTOR_ROW_BY_SHAPE: Record<BrushShape, number> = {
  round: 0,
  square: 1,
};
const BRUSH_SELECTOR_COLUMN_BY_SIZE: Record<BrushSize, number> = {
  1: 0,
  3: 1,
  7: 2,
  13: 3,
  19: 4,
  27: 5,
};

export function normalizeBrushShape(
  value: unknown,
  fallback: BrushShape = "square",
): BrushShape {
  if (value === "round" || value === "square") {
    return value;
  }

  return fallback;
}

export function isUnsupportedBrushShapeSelection(
  brushShape: BrushShape,
  brushSize: BrushSize,
): boolean {
  return brushShape === "round" && brushSize > 1;
}

export function getUnsupportedBrushShapeMessage(
  brushShape: BrushShape,
  brushSize: BrushSize,
): string | null {
  if (!isUnsupportedBrushShapeSelection(brushShape, brushSize)) {
    return null;
  }

  return `当前仅支持 1 号圆形笔刷；圆形 ${brushSize} 号大笔刷暂不支持，请切回方形笔刷或使用 1 号笔。`;
}

export function getUnsupportedBrushShapeMessageForProfile(
  profile: Pick<DrawingProfile, "brushShape" | "brushSize">,
): string | null {
  return getUnsupportedBrushShapeMessage(profile.brushShape, profile.brushSize);
}

export function buildAutomaticBrushSetupCommands(
  profile: Pick<DrawingProfile, "brushSize" | "brushShape">,
  previous?: Pick<DrawingProfile, "brushSize" | "brushShape">,
  focus: "default" | "remembered" = "default",
): DrawCommand[] {
  // Real-device verified flow: pressing X twice opens the brush picker (initially
  // focused on 7px round at row 0 / column 2, and remembering the previous brush
  // on subsequent opens while preserving the canvas cursor position). Choosing
  // the target brush with A and pressing B returns straight to the canvas, which
  // accepts movement/drawing input again after ~1 second.
  const targetColumn = BRUSH_SELECTOR_COLUMN_BY_SIZE[profile.brushSize];
  const targetRow = BRUSH_SELECTOR_ROW_BY_SHAPE[profile.brushShape];
  const dx = targetColumn - (focus === "remembered" && previous
    ? BRUSH_SELECTOR_COLUMN_BY_SIZE[previous.brushSize] : DEFAULT_BRUSH_SELECTOR_COLUMN);
  const dy = targetRow - (focus === "remembered" && previous
    ? BRUSH_SELECTOR_ROW_BY_SHAPE[previous.brushShape] : DEFAULT_BRUSH_SELECTOR_ROW);
  const commands: DrawCommand[] = [
    pressButtonCommand("X"),
    waitCommand(BRUSH_PICKER_UI_SETTLE_MS),
    pressButtonCommand("X"),
    waitCommand(BRUSH_PICKER_UI_SETTLE_MS),
  ];

  if (dx !== 0 || dy !== 0) {
    commands.push(moveCommand(dx, dy));
    commands.push(waitCommand(BRUSH_PICKER_UI_SETTLE_MS));
  }

  commands.push(pressButtonCommand("A"));
  commands.push(waitCommand(BRUSH_PICKER_UI_SETTLE_MS));
  commands.push(pressButtonCommand("B"));
  commands.push(waitCommand(BRUSH_PICKER_EXIT_SETTLE_MS));
  return commands;
}
