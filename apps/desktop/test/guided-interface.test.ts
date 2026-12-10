import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import { deriveWorkflowState } from "../src/web/static/guidedWorkflow.js";
import { CHARACTER_FACES, CHARACTER_HAIR, renderCharacterPreview } from "../src/web/static/characterComposer.js";

const webStaticRoot = path.resolve("apps/desktop/src/web/static");

test("guided workflow waits for each prerequisite in order", () => {
  const states = [
    [{}, "connect"],
    [{ ready: true }, "position"],
    [{ ready: true, startConfirmed: true }, "image"],
    [{ ready: true, startConfirmed: true, imageLoaded: true }, "preview"],
    [{ ready: true, startConfirmed: true, imageLoaded: true, planReady: true }, "draw"],
    [{ ready: true, startConfirmed: true, imageLoaded: true, planReady: true, executionStatus: "completed" }, "draw"],
  ] as const;

  for (const [input, expected] of states) {
    const state = deriveWorkflowState(input);
    assert.equal(state.activeStep, expected);
    assert.equal(state.steps.length, 5);
    assert.equal(state.steps.filter((step) => step.active).length, 1);
  }

  assert.equal(deriveWorkflowState({ ready: true, imageLoaded: true, planReady: true }).activeStep, "position");
  const completed = deriveWorkflowState({ ready: true, startConfirmed: true, imageLoaded: true, planReady: true, executionStatus: "completed" });
  assert.ok(completed.steps.every((step) => step.complete));
  assert.equal(deriveWorkflowState({ ready: true, startConfirmed: true, imageLoaded: true, planReady: false, executionStatus: "completed" }).activeStep, "preview");
});

test("character prototype renders selectable face and hair presets without touching drawing commands", () => {
  assert.deepEqual(Object.keys(CHARACTER_FACES), ["round", "oval", "angular"]);
  assert.deepEqual(Object.keys(CHARACTER_HAIR), ["fringe", "side", "curls", "short"]);

  const preview = renderCharacterPreview("oval", "curls", "#2468ac");
  assert.match(preview, /aria-label="预制角色预览"/u);
  assert.match(preview, /#2468ac/u);
  assert.ok(preview.includes(CHARACTER_FACES.oval!.path));
  assert.ok(preview.includes(CHARACTER_HAIR.curls!.path));
  assert.doesNotMatch(renderCharacterPreview("round", "fringe", "url(javascript:alert(1))"), /javascript:/iu);
});

test("desktop shell exposes five guided actions and marks character preview as experimental", async () => {
  const html = await readFile(path.join(webStaticRoot, "index.html"), "utf8");
  const app = await readFile(path.join(webStaticRoot, "app.js"), "utf8");

  for (const id of ["connect", "position", "image", "preview", "draw"]) {
    assert.match(html, new RegExp(`data-workflow-progress="${id}"`, "u"));
  }
  assert.match(html, /id="workflow-step-action"/u);
  assert.match(html, /id="character-preview"/u);
  assert.match(html, /不会进入绘图脚本/u);
  assert.match(html, /光标会自动位于画布中心，无需手动定位/u);
  assert.doesNotMatch(html, /execute-calibration/u);
  assert.doesNotMatch(app, /runCanvasCalibration|buildCanvasCalibrationCommands/u);
  assert.match(app, /workflowState\.face = button\.dataset\.characterFace/u);
  assert.match(app, /workflowState\.hair = button\.dataset\.characterHair/u);
  assert.match(app, /workflowState\.startConfirmed[\s\S]*unsupportedSelectedBrush/u);
  assert.match(app, /state\.studio\.generatedImageRevision\s*=\s*state\.studio\.imageRevision/u);
  assert.match(app, /sessionStorage\.setItem\(WORKFLOW_START_CONFIRMED_KEY, String\(workflowState\.startConfirmed\)\)/u);
});

test("mobile layout removes desktop minimum width and adds safe-area navigation", async () => {
  const css = await readFile(path.join(webStaticRoot, "styles.css"), "utf8");

  assert.match(css, /@media \(max-width:\s*1100px\)[\s\S]*\.grid,[\s\S]*\.firmware-grid,[\s\S]*\.controller-grid,[\s\S]*overflow:\s*visible/u);
  const mobileLayout = /@media \(max-width:\s*760px\)\s*\{([\s\S]*?)(?=\n@media|\s*$)/u.exec(css)?.[1] ?? "";
  assert.ok(mobileLayout.length > 0, "Missing phone layout media query");
  assert.match(mobileLayout, /height:\s*100dvh/u);
  assert.match(mobileLayout, /min-width:\s*0/u);
  assert.match(mobileLayout, /position:\s*fixed;[\s\S]*bottom:\s*max\(8px,\s*env\(safe-area-inset-bottom\)\)/u);
  assert.match(mobileLayout, /grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/u);
  assert.match(mobileLayout, /overflow-y:\s*auto/u);
});
