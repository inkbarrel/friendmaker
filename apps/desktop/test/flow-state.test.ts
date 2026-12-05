import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { deriveFlowState, FLOW_NODE_IDS, normalizeFlowPage } from "../src/web/static/flowState.js";

const node = (model: ReturnType<typeof deriveFlowState>, id: string) => model.nodes.find((item) => item.id === id)!;

test("all five routes are navigable, with legacy studio bookmarks mapped to design", () => {
  for (const id of FLOW_NODE_IDS) assert.equal(normalizeFlowPage(id), id);
  assert.equal(normalizeFlowPage("studio"), "studio-design");
  assert.equal(normalizeFlowPage("not-a-page"), "studio-design");
});

test("serial open alone never unlocks the controller or drawing edge", () => {
  const model = deriveFlowState({ selectedPortPath: "COM7", serialSession: { connected: true } });
  assert.equal(model.ready, false);
  assert.equal(node(model, "controller").status, "blocked");
  assert.equal(node(model, "studio-execute").status, "blocked");
  assert.equal(model.edges.find((edge) => edge.from === "controller" && edge.to === "studio-execute")?.active, false);
});

test("image design is available offline while execution still needs both prerequisites", () => {
  const model = deriveFlowState({ imageDataUrl: "data:image/png;base64,AA", commands: ["P"], activePage: "studio" }, { planCurrent: true });
  assert.equal(node(model, "studio-design").status, "ready");
  assert.equal(model.validPlan, true);
  assert.equal(model.ready, false);
  assert.equal(node(model, "studio-execute").status, "blocked");
  assert.equal(model.edges.find((edge) => edge.from === "studio-design")?.active, true);
});

test("stale image commands cannot satisfy execution prerequisites", () => {
  const input = { selectedPortPath: "COM7", controller: { status: { readyValue: true } }, imageDataUrl: "image", commands: ["P"] };
  const stale = deriveFlowState(input, { planCurrent: false });
  assert.equal(stale.ready, true);
  assert.equal(stale.validPlan, false);
  assert.equal(node(stale, "studio-execute").status, "blocked");
  assert.equal(node(deriveFlowState(input, { planCurrent: true }), "studio-execute").status, "ready");
  assert.equal(deriveFlowState({ ...input, missingSelectedPortPath: "COM7" }, { planCurrent: true }).ready, false);
});

test("firmware skip and timing are independent optional paths", () => {
  const model = deriveFlowState({}, { firmwareSkipped: true, timingVisited: true });
  assert.equal(node(model, "firmware").skipped, true);
  assert.equal(model.edges[0]?.active, true);
  assert.equal(node(model, "timing").status, "optional");
  assert.equal(model.edges.find((edge) => edge.to === "timing")?.active, true);
  const flashing = deriveFlowState({ firmware: { flash: { status: "running" } } });
  assert.equal(node(flashing, "firmware").status, "working");
  assert.equal(flashing.edges[0]?.streaming, true);
});

test("progress, failure and recovery branch reflect execution data", () => {
  const model = deriveFlowState({ studio: { execution: { status: "running", completedCommands: 25, totalCommands: 100 }, recoverySessions: [{ status: "recoverable" }, { status: "completed" }] } });
  assert.equal(node(model, "studio-execute").progress, 25);
  assert.equal(model.recoveryCount, 1);
  assert.equal(node(model, "studio-execute").hasRecovery, true);
  assert.equal(node(deriveFlowState({ studio: { execution: { status: "failed" } } }), "studio-execute").status, "error");
  assert.equal(node(deriveFlowState({ studio: { execution: { status: "running", completedCommands: 120, totalCommands: 100 } } }), "studio-execute").progress, 100);
  assert.equal(node(deriveFlowState({ studio: { execution: { status: "running", totalCommands: 100 } } }), "studio-execute").progress, 0);
});

test("new routing keeps old element bindings unique and the console accessible", async () => {
  const html = await readFile(new URL("../src/web/static/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../src/web/static/app.js", import.meta.url), "utf8");
  const ids = [...html.matchAll(/\bid="([^"]+)"/gu)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, "Every ID must be unique after moving controls");
  for (const match of app.matchAll(/document\.getElementById\("([^"]+)"\)/gu)) {
    assert.ok(ids.includes(match[1]), `Missing bound control ${match[1]}`);
  }
  for (const id of ["commands-output", "copy-button", "download-button", "log-output", "firmware-log-output", "controller-log-output", "timing-log-output", "image-input", "studio-port-select", "execution-emergency-panel", "recovery-session-list"]) assert.ok(ids.includes(id));
  assert.match(html, /role="tablist"/u);
  assert.equal([...html.matchAll(/role="tabpanel"/gu)].length, 5);
  assert.ok(html.includes('src="/flowGraph.js"'));
  assert.ok(html.includes('href="/flowGraph.css"'));
});
