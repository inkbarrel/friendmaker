import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("automatic preview serializes requests and clears loading on success or failure", async () => {
  const source = await readFile(new URL("../src/web/static/app.js", import.meta.url), "utf8");
  const start = source.indexOf("async function refreshStudioPreview()");
  const end = source.indexOf("async function executeStudioCommands", start);
  const state = { imageDataUrl: "image", studio: { busy: false, brushShape: "square", brushSize: 3 } };
  let loading = false;
  let requests = 0;
  let applied = 0;
  let failures = 0;
  let complete: (value: object) => void = () => {};
  const context = {
    state,
    isStudioExecutionActive: () => false,
    isRoundLargeBrushSelection: () => false,
    startStudioPreviewProgress: () => { loading = true; },
    stopStudioPreviewProgress: () => { loading = false; },
    setStudioBusy: (busy: boolean) => { state.studio.busy = busy; },
    requestStudioGeneration: () => {
      requests += 1;
      return new Promise<object>((resolve) => { complete = resolve; });
    },
    applyGeneratedStudioPayload: () => { applied += 1; },
    syncStudioUi: () => {},
    appendLog: () => { failures += 1; },
    getErrorMessage: (error: Error) => error.message,
    els: { studioLogOutput: {} },
  };
  const refresh = runInNewContext(`${source.slice(start, end)}; refreshStudioPreview`, context) as () => Promise<boolean>;
  const first = refresh();
  assert.equal(loading, true);
  assert.equal(state.studio.busy, true);
  assert.equal(await refresh(), false);
  assert.equal(requests, 1);
  complete({ commands: [] });
  assert.equal(await first, true);
  assert.equal(applied, 1);
  assert.equal(loading, false);
  assert.equal(state.studio.busy, false);
  context.requestStudioGeneration = () => { throw new Error("generation failed"); };
  assert.equal(await refresh(), false);
  assert.equal(failures, 1);
  assert.equal(loading, false);
  assert.equal(state.studio.busy, false);
});
