import type { InputTiming } from "./timing.js";

const COLOR_PALETTE_SLOT_COUNT = 9;
const COLOR_PALETTE_RESET_TO_BOTTOM_STEPS = 18;
const COLOR_PALETTE_BOTTOM_CLAMP_GUARD_STEPS = 2;
const COLOR_PALETTE_MENU_PRESS_DURATION_MS = 90;
const COLOR_PALETTE_MENU_INPUT_DELAY_MS = 150;
const COLOR_PALETTE_MENU_OPEN_SETTLE_MS = 180;
const COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS = 180;
const COLOR_PALETTE_EDITOR_HUE_RESET_HOLD_MS = 2_500;
const COLOR_PALETTE_EDITOR_HUE_STEP_COUNT = 200;
const COLOR_PALETTE_EDITOR_SATURATION_STEP_COUNT = 213;
const COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT = 112;
const COLOR_PALETTE_EDITOR_RESET_UP_HOLD_MS = 2_500;
const COLOR_PALETTE_EDITOR_RESET_LEFT_HOLD_MS = 4_500;
const COLOR_PALETTE_EDITOR_MOVE_STEP_MS = 20;
const COLOR_PALETTE_EDITOR_HUE_RESET_SETTLE_MS = 500;
const BASIC_COLOR_GRID_ROWS = 7;
const BASIC_COLOR_GRID_COLS = 12;
const BASIC_COLOR_TAB_SETTLE_MS = 140;
const BASIC_COLOR_INITIAL_SLOT_ROWS = [6, 0, 3, 3, 3, 3, 3, 3, 3] as const;
const BASIC_COLOR_INITIAL_SLOT_COLS = [0, 0, 10, 9, 8, 6, 5, 2, 1] as const;
const PALETTE_CONFIG_TIMEOUT_MARGIN_MS = 5_000;

export interface LinearHsvSteps {
  hue: number;
  saturation: number;
  value: number;
  needsHue: boolean;
  hueSteps: number;
  saturationSteps: number;
  valueDropSteps: number;
}

interface PaletteTimingOptions {
  includeTimeoutMargin?: boolean;
  basicPaletteState?: BasicPaletteTimingState;
  activePaletteSlot?: number | null;
}

export interface BasicPaletteTimingState {
  slotRows: number[];
  slotCols: number[];
}

function clampPaletteSlotIndex(index: number): number {
  if (index < 0) {
    return 0;
  }

  if (index >= COLOR_PALETTE_SLOT_COUNT) {
    return COLOR_PALETTE_SLOT_COUNT - 1;
  }

  return index;
}

function clampBasicColorRow(row: number): number {
  if (row < 0) {
    return 0;
  }

  if (row >= BASIC_COLOR_GRID_ROWS) {
    return BASIC_COLOR_GRID_ROWS - 1;
  }

  return row;
}

function clampBasicColorCol(col: number): number {
  if (col < 0) {
    return 0;
  }

  if (col >= BASIC_COLOR_GRID_COLS) {
    return BASIC_COLOR_GRID_COLS - 1;
  }

  return col;
}

function scaleChannelToSteps(value: number, steps: number): number {
  if (steps <= 0) {
    return 0;
  }

  const clamped = value < 0 ? 0 : value > 1 ? 1 : value;
  return Math.round(clamped * steps);
}

function srgbByteToLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function computeCustomPaletteEditorSteps(
  red: number,
  green: number,
  blue: number,
): LinearHsvSteps {
  const r = srgbByteToLinear(red);
  const g = srgbByteToLinear(green);
  const b = srgbByteToLinear(blue);
  const maxChannel = Math.max(r, g, b);
  const minChannel = Math.min(r, g, b);
  const delta = maxChannel - minChannel;
  let hue = 0;

  if (delta > 0) {
    if (maxChannel === r) {
      hue = 60 * (((g - b) / delta) % 6);
    } else if (maxChannel === g) {
      hue = 60 * ((b - r) / delta + 2);
    } else {
      hue = 60 * ((r - g) / delta + 4);
    }
  }

  if (hue < 0) {
    hue += 360;
  }

  const saturation = maxChannel <= 0 ? 0 : delta / maxChannel;
  const value = maxChannel;
  const valueDropSteps = scaleChannelToSteps(1 - value, COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT);
  const saturationSteps =
    valueDropSteps >= COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT
      ? 0
      : scaleChannelToSteps(saturation, COLOR_PALETTE_EDITOR_SATURATION_STEP_COUNT);
  const needsHue = saturationSteps > 0 && valueDropSteps < COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT;
  let hueSteps = 0;

  if (needsHue) {
    const hueRatio = hue <= 0 ? 0 : (360 - hue) / 360;
    const rawHueSteps = Math.round(hueRatio * COLOR_PALETTE_EDITOR_HUE_STEP_COUNT);
    hueSteps = rawHueSteps >= COLOR_PALETTE_EDITOR_HUE_STEP_COUNT ? 0 : rawHueSteps;
  }

  return {
    hue,
    saturation,
    value,
    needsHue,
    hueSteps,
    saturationSteps,
    valueDropSteps,
  };
}

function timeoutMargin(options: PaletteTimingOptions): number {
  return options.includeTimeoutMargin ? PALETTE_CONFIG_TIMEOUT_MARGIN_MS : 0;
}

export function createBasicPaletteTimingState(): BasicPaletteTimingState {
  return {
    slotRows: [...BASIC_COLOR_INITIAL_SLOT_ROWS],
    slotCols: [...BASIC_COLOR_INITIAL_SLOT_COLS],
  };
}

export function resetBasicPaletteTimingState(state: BasicPaletteTimingState): void {
  state.slotRows = [...BASIC_COLOR_INITIAL_SLOT_ROWS];
  state.slotCols = [...BASIC_COLOR_INITIAL_SLOT_COLS];
}

export function updateBasicPaletteTimingState(
  state: BasicPaletteTimingState,
  slotIndex: number,
  targetRow: number,
  targetCol: number,
): void {
  const normalizedSlot = clampPaletteSlotIndex(slotIndex);

  state.slotRows[normalizedSlot] = clampBasicColorRow(targetRow);
  state.slotCols[normalizedSlot] = clampBasicColorCol(targetCol);
}

export function estimatePaletteSlotSelectionDurationMs(
  slotIndex: number,
  activePaletteSlot: number | null = null,
): number {
  const normalizedSlot = clampPaletteSlotIndex(slotIndex);
  const menuPressMs = COLOR_PALETTE_MENU_PRESS_DURATION_MS + COLOR_PALETTE_MENU_INPUT_DELAY_MS;

  if (activePaletteSlot === null || activePaletteSlot < 0) {
    return (
      menuPressMs +
      COLOR_PALETTE_MENU_OPEN_SETTLE_MS +
      COLOR_PALETTE_RESET_TO_BOTTOM_STEPS * menuPressMs +
      (COLOR_PALETTE_SLOT_COUNT - 1 - normalizedSlot) * menuPressMs
    );
  }

  const normalizedActive = clampPaletteSlotIndex(activePaletteSlot);

  if (normalizedSlot === COLOR_PALETTE_SLOT_COUNT - 1) {
    const delta = normalizedSlot - normalizedActive;
    const downSteps = (delta > 0 ? delta : 0) + COLOR_PALETTE_BOTTOM_CLAMP_GUARD_STEPS;
    return menuPressMs + COLOR_PALETTE_MENU_OPEN_SETTLE_MS + downSteps * menuPressMs;
  }

  const moveSteps = Math.abs(normalizedSlot - normalizedActive);
  return menuPressMs + COLOR_PALETTE_MENU_OPEN_SETTLE_MS + moveSteps * menuPressMs;
}

export function estimateColorSelectDurationMs(
  slotIndex: number,
  timing: InputTiming,
  options: PaletteTimingOptions = {},
): number {
  const normalizedSlot = clampPaletteSlotIndex(slotIndex);
  if (
    options.activePaletteSlot !== undefined &&
    options.activePaletteSlot !== null &&
    options.activePaletteSlot >= 0 &&
    clampPaletteSlotIndex(options.activePaletteSlot) === normalizedSlot
  ) {
    return timing.inputDelayMs + timeoutMargin(options);
  }

  const menuPressMs = COLOR_PALETTE_MENU_PRESS_DURATION_MS + COLOR_PALETTE_MENU_INPUT_DELAY_MS;

  return (
    estimatePaletteSlotSelectionDurationMs(normalizedSlot, options.activePaletteSlot ?? null) +
    2 * menuPressMs +
    timing.inputDelayMs +
    timeoutMargin(options)
  );
}

export function estimatePaletteConfigDurationMs(
  slotIndex: number,
  red: number,
  green: number,
  blue: number,
  timing: InputTiming,
  options: PaletteTimingOptions = {},
): number {
  const normalizedSlot = clampPaletteSlotIndex(slotIndex);
  const steps = computeCustomPaletteEditorSteps(red, green, blue);
  const generalPressMs = timing.buttonPressMs + timing.inputDelayMs;
  const menuPressMs = COLOR_PALETTE_MENU_PRESS_DURATION_MS + COLOR_PALETTE_MENU_INPUT_DELAY_MS;

  return (
    estimatePaletteSlotSelectionDurationMs(normalizedSlot, options.activePaletteSlot ?? null) +
    menuPressMs +
    COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS +
    menuPressMs +
    BASIC_COLOR_TAB_SETTLE_MS +
    (COLOR_PALETTE_EDITOR_RESET_UP_HOLD_MS + timing.inputDelayMs) +
    (COLOR_PALETTE_EDITOR_RESET_LEFT_HOLD_MS + timing.inputDelayMs) +
    (steps.needsHue
      ? COLOR_PALETTE_EDITOR_HUE_RESET_HOLD_MS +
        timing.inputDelayMs +
        COLOR_PALETTE_EDITOR_HUE_RESET_SETTLE_MS +
        steps.hueSteps * generalPressMs
      : 0) +
    (steps.saturationSteps > 0
      ? steps.saturationSteps * COLOR_PALETTE_EDITOR_MOVE_STEP_MS + timing.inputDelayMs
      : 0) +
    steps.valueDropSteps * generalPressMs +
    3 * menuPressMs +
    timing.inputDelayMs +
    timeoutMargin(options)
  );
}

export function estimateBasicPaletteConfigDurationMs(
  slotIndex: number,
  targetRow: number,
  targetCol: number,
  timing: InputTiming,
  options: PaletteTimingOptions = {},
): number {
  const normalizedSlot = clampPaletteSlotIndex(slotIndex);
  const normalizedTargetRow = clampBasicColorRow(targetRow);
  const normalizedTargetCol = clampBasicColorCol(targetCol);
  const menuPressMs = COLOR_PALETTE_MENU_PRESS_DURATION_MS + COLOR_PALETTE_MENU_INPUT_DELAY_MS;
  const currentRows = options.basicPaletteState?.slotRows ?? BASIC_COLOR_INITIAL_SLOT_ROWS;
  const currentCols = options.basicPaletteState?.slotCols ?? BASIC_COLOR_INITIAL_SLOT_COLS;
  const currentRow = clampBasicColorRow(
    currentRows[normalizedSlot] ?? BASIC_COLOR_INITIAL_SLOT_ROWS[normalizedSlot] ?? 0,
  );
  const currentCol = clampBasicColorCol(
    currentCols[normalizedSlot] ?? BASIC_COLOR_INITIAL_SLOT_COLS[normalizedSlot] ?? 0,
  );
  const gridMoveSteps =
    Math.abs(normalizedTargetRow - currentRow) + Math.abs(normalizedTargetCol - currentCol);

  return (
    estimatePaletteSlotSelectionDurationMs(normalizedSlot, options.activePaletteSlot ?? null) +
    menuPressMs +
    COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS +
    menuPressMs +
    BASIC_COLOR_TAB_SETTLE_MS +
    (gridMoveSteps + 1) * menuPressMs +
    timing.inputDelayMs +
    timeoutMargin(options)
  );
}
