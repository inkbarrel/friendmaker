export function buildCanvasCalibrationCommands({ canvasSize, brushSize, brushShape = "square" }) {
  if (canvasSize !== 256 || brushShape !== "square") {
    throw new Error("仅支持 256×256 画布和方形笔刷");
  }
  if (![1, 3, 7, 13, 19, 27].includes(brushSize)) {
    throw new Error("当前笔刷大小不支持自动校准");
  }

  const gridCells = Math.floor(canvasSize / brushSize);
  const center = Math.floor(gridCells / 2);
  const columns = { 1: 0, 3: 1, 7: 2, 13: 3, 19: 4, 27: 5 };
  const targetColumn = columns[brushSize];
  const targetRow = brushShape === "square" ? 1 : 0;
  const brushSelectionMove = `M ${targetColumn - 2} ${targetRow}`;
  // The supported canvas contains at most 256 cursor cells per axis. Moving
  // 256 cells in bounded batches reaches the upper-left edge if the game clamps.
  const commands = ["X", "W 150", "X", "W 150"];
  if (targetColumn !== 2 || targetRow !== 0) {
    commands.push(brushSelectionMove, "W 150");
  }
  commands.push("A", "W 150", "A", "W 150", "A", "W 3000");
  commands.push(
    ...Array.from({ length: 16 }, () => "M -16 -16"),
    `M ${center} ${center}`,
  );
  return commands;
}
