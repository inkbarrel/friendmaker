import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const webStaticRoot = path.resolve("apps/desktop/src/web/static");

test("design layout promotes the canvas and removes the desktop sidebar", async () => {
  const html = await readFile(path.join(webStaticRoot, "index.html"), "utf8");
  const css = await readFile(path.join(webStaticRoot, "flowGraph.css"), "utf8");
  assert.match(html, /data-page="studio-design"/u);
  assert.match(html, /data-page="studio-execute"/u);
  assert.match(html, /class="design-workbench"/u);
  assert.match(css, /grid-template-columns: minmax\(0, 1.7fr\) minmax\(300px, 1fr\)/u);
  assert.match(css, /\.flow-workbench-app \.sidebar \{ display: none/u);
  assert.match(css, /\.design-workbench \.preview-canvas \{ max-width: 640px/u);
  assert.match(css, /@media \(max-width: 760px\)/u);
});

test("page switches reset the shared preview column scroll state", async () => {
  const appSource = await readFile(path.join(webStaticRoot, "app.js"), "utf8");

  assert.match(appSource, /workspaceContent:\s*document\.querySelector\("\.workspace-content"\)/u);
  assert.match(appSource, /workspaceContent\?\.scrollTo\?\.\(\{\s*left:\s*0,\s*top:\s*0,\s*behavior:\s*"smooth"\s*\}\)/u);
  assert.match(appSource, /workspaceContent\s*&&\s*\(els\.workspaceContent\.scrollLeft = 0\)/u);
  assert.match(appSource, /querySelectorAll\("\.panel, \.preview-column"\)/u);
});

test("studio recenter optimization toggle is wired into generation stats", async () => {
  const [indexSource, stylesSource, appSource] = await Promise.all([
    readFile(path.join(webStaticRoot, "index.html"), "utf8"),
    readFile(path.join(webStaticRoot, "styles.css"), "utf8"),
    readFile(path.join(webStaticRoot, "app.js"), "utf8"),
  ]);

  assert.match(indexSource, /class="checkbox-card recenter-card hidden"[\s\S]*id="recenter-strategy-checkbox"/u);
  assert.match(indexSource, /回中优化（实验）/u);
  assert.match(stylesSource, /\.recenter-card\s*\{/u);
  assert.match(appSource, /recenterStrategy:\s*"off"/u);
  assert.match(appSource, /recenterStrategyCheckbox:\s*document\.getElementById\("recenter-strategy-checkbox"\)/u);
  assert.match(appSource, /els\.recenterStrategyCheckbox\.addEventListener\("change"/u);
  assert.match(appSource, /recenterStrategy:\s*normalizeRecenterStrategy\(state\.studio\.recenterStrategy\)/u);
  assert.match(appSource, /formatRecenterStats\(payload\.stats\.pathStats\)/u);
});
