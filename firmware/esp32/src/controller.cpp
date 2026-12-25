#include "controller.h"

#include <math.h>

#include "config.h"

namespace {

struct HsvColor {
  float hue;
  float saturation;
  float value;
};

int clampPaletteSlotIndex(int index) {
  if (index < 0) {
    return 0;
  }

  if (index >= COLOR_PALETTE_SLOT_COUNT) {
    return COLOR_PALETTE_SLOT_COUNT - 1;
  }

  return index;
}

uint8_t clampBasicColorRow(int row) {
  if (row < 0) {
    return 0;
  }

  if (row >= BASIC_COLOR_GRID_ROWS) {
    return BASIC_COLOR_GRID_ROWS - 1;
  }

  return static_cast<uint8_t>(row);
}

uint8_t clampBasicColorCol(int col) {
  if (col < 0) {
    return 0;
  }

  if (col >= BASIC_COLOR_GRID_COLS) {
    return BASIC_COLOR_GRID_COLS - 1;
  }

  return static_cast<uint8_t>(col);
}

int basicColorDelta(uint8_t currentValue, uint8_t targetValue) {
  return static_cast<int>(targetValue) - static_cast<int>(currentValue);
}

uint8_t scaleChannelToSteps(float value, uint8_t steps) {
  if (steps == 0) {
    return 0;
  }

  const float clamped = value < 0.0f ? 0.0f : (value > 1.0f ? 1.0f : value);
  return static_cast<uint8_t>(roundf(clamped * steps));
}

float srgbByteToLinear(uint8_t channel) {
  const float s = static_cast<float>(channel) / 255.0f;
  return s <= 0.04045f ? (s / 12.92f) : powf((s + 0.055f) / 1.055f, 2.4f);
}

// Tomodachi Life's custom color picker renders and interpolates its HSV quad
// and hue output in linear RGB before sRGB framebuffer encoding. Converting
// target sRGB colors into linear light prevents under-saturation and washed-out
// dark tones (low contrast) on the Switch canvas.
HsvColor rgbToLinearHsv(uint8_t red, uint8_t green, uint8_t blue) {
  const float r = srgbByteToLinear(red);
  const float g = srgbByteToLinear(green);
  const float b = srgbByteToLinear(blue);

  const float maxChannel = fmaxf(r, fmaxf(g, b));
  const float minChannel = fminf(r, fminf(g, b));
  const float delta = maxChannel - minChannel;

  float hue = 0.0f;

  if (delta > 0.0f) {
    if (maxChannel == r) {
      hue = 60.0f * fmodf(((g - b) / delta), 6.0f);
    } else if (maxChannel == g) {
      hue = 60.0f * (((b - r) / delta) + 2.0f);
    } else {
      hue = 60.0f * (((r - g) / delta) + 4.0f);
    }
  }

  if (hue < 0.0f) {
    hue += 360.0f;
  }

  return {
      hue,
      maxChannel <= 0.0f ? 0.0f : delta / maxChannel,
      maxChannel,
  };
}

bool pressPaletteMenuButton(ControllerTransport &transport, ControllerButton button) {
  return transport.pressButtonReliable(
      button, COLOR_PALETTE_MENU_PRESS_DURATION_MS, COLOR_PALETTE_MENU_INPUT_DELAY_MS);
}

}  // namespace

SwitchController::SwitchController(ControllerTransport &transport) : transport_(transport) {}

void SwitchController::begin() {
  transport_.begin();
  activePaletteSlot_ = -1;
  resetBasicPaletteTracking();
}

void SwitchController::configureInputTiming(
    uint16_t buttonPressMs, uint16_t inputDelayMs, uint16_t homeMs) {
  buttonPressMs_ = buttonPressMs;
  inputDelayMs_ = inputDelayMs;
  homeMs_ = homeMs;
  activePaletteSlot_ = -1;
}

void SwitchController::waitUntilReady() const {
  while (paused_) {
    delay(10);
  }
}

bool SwitchController::moveHome() {
  waitUntilReady();
  if (!transport_.moveDirection(-1, 0, homeMs_, inputDelayMs_)) {
    return false;
  }

  return transport_.moveDirection(0, -1, homeMs_, inputDelayMs_);
}

bool SwitchController::moveCursor(int dx, int dy) {
  waitUntilReady();

  const ControllerButton horizontalButton = dx < 0 ? ControllerButton::DpadLeft : ControllerButton::DpadRight;
  const ControllerButton verticalButton = dy < 0 ? ControllerButton::DpadUp : ControllerButton::DpadDown;

  for (int index = 0; index < abs(dx); index += 1) {
    if (!transport_.pressButton(horizontalButton, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }

  for (int index = 0; index < abs(dy); index += 1) {
    if (!transport_.pressButton(verticalButton, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }

  return true;
}

bool SwitchController::moveStick(int x, int y, uint16_t holdMs) {
  waitUntilReady();
  return transport_.moveDirection(x, y, holdMs, inputDelayMs_);
}

bool SwitchController::drawStroke() {
  waitUntilReady();
  return transport_.pressButton(ControllerButton::A, buttonPressMs_, inputDelayMs_);
}

bool SwitchController::drawLine(int dx, int dy, uint8_t stride) {
  waitUntilReady();

  const bool horizontal = dx != 0;
  const int steps = abs(horizontal ? dx : dy);

  if (steps == 0) {
    return false;
  }

  const ControllerButton directionButton = horizontal
      ? (dx < 0 ? ControllerButton::DpadLeft : ControllerButton::DpadRight)
      : (dy < 0 ? ControllerButton::DpadUp : ControllerButton::DpadDown);
  const uint32_t comboMask =
      controllerButtonMask(ControllerButton::A) | controllerButtonMask(directionButton);

  if (!transport_.pressButton(ControllerButton::A, buttonPressMs_, inputDelayMs_)) {
    return false;
  }

  if (stride > 1 && steps % stride == 0) {
    const int hopCount = steps / stride;

    // Square-brush stride lines still walk the canvas one grid cell at a time.
    // The stride only reduces how often we press A to paint the next tile.
    for (int hop = 0; hop < hopCount; hop += 1) {
      for (uint8_t moveStep = 0; moveStep < stride; moveStep += 1) {
        if (!transport_.pressButton(directionButton, buttonPressMs_, inputDelayMs_)) {
          return false;
        }
      }

      if (!transport_.pressButton(ControllerButton::A, buttonPressMs_, inputDelayMs_)) {
        return false;
      }
    }

    return true;
  }

  for (int step = 0; step < steps; step += 1) {
    if (!transport_.pressButtons(comboMask, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }

  return true;
}

bool SwitchController::pressButton(ControllerButton button) {
  waitUntilReady();
  return transport_.pressButton(button, buttonPressMs_, inputDelayMs_);
}

bool SwitchController::holdButton(ControllerButton button, uint16_t holdMs) {
  waitUntilReady();
  return transport_.pressButton(button, holdMs, inputDelayMs_);
}

bool SwitchController::tapButton(ControllerButton button, uint16_t count) {
  waitUntilReady();

  for (uint16_t step = 0; step < count; step += 1) {
    if (!transport_.pressButton(button, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }

  return true;
}

bool SwitchController::pressButtons(uint32_t buttonsMask) {
  waitUntilReady();
  return transport_.pressButtons(buttonsMask, buttonPressMs_, inputDelayMs_);
}

void SwitchController::resetBasicPaletteTracking() {
  for (uint8_t slot = 0; slot < COLOR_PALETTE_SLOT_COUNT; slot += 1) {
    basicPaletteSlotRows_[slot] = BASIC_COLOR_INITIAL_SLOT_ROWS[slot];
    basicPaletteSlotCols_[slot] = BASIC_COLOR_INITIAL_SLOT_COLS[slot];
  }

  basicPaletteTrackingReady_ = true;
  activePaletteSlot_ = -1;
}

bool SwitchController::navigateToPaletteSlot(int slotIndex) {
  // Open the right-hand palette selector. On Tomodachi Life, pressing Y focuses
  // the currently active palette slot. We perform a full bottom-reset only when
  // the active slot is unknown (first palette action of a job or after reset),
  // then navigate directly by relative delta on subsequent operations to avoid
  // redundant reset-and-retraverse steps.
  if (!pressPaletteMenuButton(transport_, ControllerButton::Y)) {
    return false;
  }
  delay(COLOR_PALETTE_MENU_OPEN_SETTLE_MS);

  if (activePaletteSlot_ < 0) {
    for (int step = 0; step < COLOR_PALETTE_RESET_TO_BOTTOM_STEPS; step += 1) {
      if (!pressPaletteMenuButton(transport_, ControllerButton::DpadDown)) {
        return false;
      }
    }

    for (int step = 0; step < (COLOR_PALETTE_SLOT_COUNT - 1 - slotIndex); step += 1) {
      if (!pressPaletteMenuButton(transport_, ControllerButton::DpadUp)) {
        return false;
      }
    }
    return true;
  }

  if (slotIndex == COLOR_PALETTE_SLOT_COUNT - 1) {
    const int delta = slotIndex - activePaletteSlot_;
    const int downSteps = (delta > 0 ? delta : 0) + COLOR_PALETTE_BOTTOM_CLAMP_GUARD_STEPS;
    for (int step = 0; step < downSteps; step += 1) {
      if (!pressPaletteMenuButton(transport_, ControllerButton::DpadDown)) {
        return false;
      }
    }
    return true;
  }

  const int delta = slotIndex - activePaletteSlot_;
  const ControllerButton direction =
      delta < 0 ? ControllerButton::DpadUp : ControllerButton::DpadDown;
  for (int step = 0; step < abs(delta); step += 1) {
    if (!pressPaletteMenuButton(transport_, direction)) {
      return false;
    }
  }
  return true;
}

bool SwitchController::selectColor(int index) {
  waitUntilReady();
  const int slotIndex = clampPaletteSlotIndex(index);

  if (activePaletteSlot_ == slotIndex) {
    delay(inputDelayMs_);
    return true;
  }

  if (!navigateToPaletteSlot(slotIndex)) {
    return false;
  }

  if (!pressPaletteMenuButton(transport_, ControllerButton::A) ||
      !pressPaletteMenuButton(transport_, ControllerButton::B)) {
    return false;
  }
  activePaletteSlot_ = slotIndex;
  delay(inputDelayMs_);
  return true;
}

bool SwitchController::configurePaletteSlot(int index, uint8_t red, uint8_t green, uint8_t blue) {
  waitUntilReady();

  const int slotIndex = clampPaletteSlotIndex(index);
  const HsvColor hsv = rgbToLinearHsv(red, green, blue);
  const uint8_t valueDropSteps =
      scaleChannelToSteps(1.0f - hsv.value, COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT);
  const uint8_t saturationSteps =
      valueDropSteps >= COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT
          ? 0
          : scaleChannelToSteps(hsv.saturation, COLOR_PALETTE_EDITOR_SATURATION_STEP_COUNT);
  const bool needsHue =
      saturationSteps > 0 && valueDropSteps < COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT;
  uint8_t hueSteps = 0;
  if (needsHue) {
    const float hueRatio = hsv.hue <= 0.0f ? 0.0f : ((360.0f - hsv.hue) / 360.0f);
    const uint16_t rawHueSteps =
        static_cast<uint16_t>(roundf(hueRatio * COLOR_PALETTE_EDITOR_HUE_STEP_COUNT));
    hueSteps = rawHueSteps >= COLOR_PALETTE_EDITOR_HUE_STEP_COUNT
                   ? 0
                   : static_cast<uint8_t>(rawHueSteps);
  }

  if (!navigateToPaletteSlot(slotIndex)) {
    return false;
  }

  // Enter palette editor for the current slot.
  if (!pressPaletteMenuButton(transport_, ControllerButton::Y)) {
    return false;
  }
  delay(COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS);

  // The editor opens on the basic-color tab by default. Switch to the
  // custom-color tab before starting the reset and HSV adjustment flow.
  if (!pressPaletteMenuButton(transport_, ControllerButton::R)) {
    return false;
  }
  delay(BASIC_COLOR_TAB_SETTLE_MS);

  // Reset the 2D picker reticle to top-left (white origin).
  if (!transport_.moveDirection(0, -1, COLOR_PALETTE_EDITOR_RESET_UP_HOLD_MS, inputDelayMs_)) {
    return false;
  }

  if (!transport_.moveDirection(-1, 0, COLOR_PALETTE_EDITOR_RESET_LEFT_HOLD_MS, inputDelayMs_)) {
    return false;
  }

  // Adjust hue only for chromatic colors (white, gray, and black are invariant
  // to hue on the left/bottom edges of the HSV rectangle).
  if (needsHue) {
    if (!transport_.pressButtonReliable(
            ControllerButton::ZL, COLOR_PALETTE_EDITOR_HUE_RESET_HOLD_MS, inputDelayMs_)) {
      return false;
    }
    delay(COLOR_PALETTE_EDITOR_HUE_RESET_SETTLE_MS);

    for (int step = 0; step < hueSteps; step += 1) {
      if (!transport_.pressButtonReliable(ControllerButton::ZR, buttonPressMs_, inputDelayMs_)) {
        return false;
      }
    }
  }

  if (saturationSteps > 0) {
    if (!transport_.moveDirection(
            1, 0, static_cast<uint16_t>(saturationSteps) * COLOR_PALETTE_EDITOR_MOVE_STEP_MS, inputDelayMs_)) {
      return false;
    }
  }

  for (uint16_t step = 0; step < valueDropSteps; step += 1) {
    if (!transport_.pressButtonReliable(ControllerButton::DpadDown, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }

  // Exit editor, apply the slot, then go back to drawing mode.
  if (!pressPaletteMenuButton(transport_, ControllerButton::B) ||
      !pressPaletteMenuButton(transport_, ControllerButton::A) ||
      !pressPaletteMenuButton(transport_, ControllerButton::B)) {
    return false;
  }
  activePaletteSlot_ = slotIndex;
  delay(inputDelayMs_);
  return true;
}

bool SwitchController::configureBasicPaletteSlot(int index, uint8_t row, uint8_t col) {
  waitUntilReady();

  const int slotIndex = clampPaletteSlotIndex(index);
  const uint8_t targetRow = clampBasicColorRow(row);
  const uint8_t targetCol = clampBasicColorCol(col);
  const uint8_t currentRow = basicPaletteTrackingReady_ ? basicPaletteSlotRows_[slotIndex] : BASIC_COLOR_INITIAL_SLOT_ROWS[slotIndex];
  const uint8_t currentCol = basicPaletteTrackingReady_ ? basicPaletteSlotCols_[slotIndex] : BASIC_COLOR_INITIAL_SLOT_COLS[slotIndex];
  const int rowDelta = basicColorDelta(currentRow, targetRow);
  const int colDelta = basicColorDelta(currentCol, targetCol);

  if (!navigateToPaletteSlot(slotIndex)) {
    return false;
  }

  if (!pressPaletteMenuButton(transport_, ControllerButton::Y)) {
    return false;
  }
  delay(COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS);

  // Keep track of each slot's current row/column and move by direct deltas.
  // We intentionally do not treat the basic-color page as a circular grid,
  // because some game states can expose extra swatches outside the regular
  // 7x12 arrangement and wrap-around assumptions become unsafe.
  if (!pressPaletteMenuButton(transport_, ControllerButton::L)) {
    return false;
  }
  delay(BASIC_COLOR_TAB_SETTLE_MS);

  const ControllerButton verticalButton = rowDelta < 0 ? ControllerButton::DpadUp : ControllerButton::DpadDown;
  const ControllerButton horizontalButton = colDelta < 0 ? ControllerButton::DpadLeft : ControllerButton::DpadRight;

  for (int step = 0; step < abs(rowDelta); step += 1) {
    if (!pressPaletteMenuButton(transport_, verticalButton)) {
      return false;
    }
  }

  for (int step = 0; step < abs(colDelta); step += 1) {
    if (!pressPaletteMenuButton(transport_, horizontalButton)) {
      return false;
    }
  }

  // In the basic-color picker, pressing A on the target swatch immediately
  // applies the color and returns to the canvas.
  if (!pressPaletteMenuButton(transport_, ControllerButton::A)) {
    return false;
  }

  basicPaletteSlotRows_[slotIndex] = targetRow;
  basicPaletteSlotCols_[slotIndex] = targetCol;
  basicPaletteTrackingReady_ = true;
  activePaletteSlot_ = slotIndex;
  delay(inputDelayMs_);
  return true;
}

bool SwitchController::resetBluetooth(bool reconnectLastPeer) {
  waitUntilReady();
  return transport_.resetConnection(reconnectLastPeer);
}

bool SwitchController::clearBluetoothPeer() { return transport_.clearStoredPeer(); }

void SwitchController::pause() { paused_ = true; }

void SwitchController::resume() { paused_ = false; }

void SwitchController::end() {
  paused_ = false;
  activePaletteSlot_ = -1;
}

void SwitchController::printTransportStatus(Print &output) const {
  transport_.printStatus(output);
}

const char *SwitchController::transportName() const { return transport_.name(); }
