/* Native flowchart renderer: no framework, build step, or device commands. */
(function () {
  const NS = "http://www.w3.org/2000/svg";
  let root, callbacks, canvas, svg, layer, model;
  let queued = false;
  const cards = new Map();
  const paths = new Map();
  const icons = {
    firmware: '<rect x="6" y="6" width="12" height="12" rx="3"/><path d="M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m12 0h4M2 15h4m12 0h4"/>',
    controller: '<path d="M7 8h10c4 0 6 9 3 10-2 1-4-3-5-3H9c-1 0-3 4-5 3C1 17 3 8 7 8Z"/><path d="M7 10v5m-2-3h5m6-1h.01m2 3h.01"/>',
    timing: '<circle cx="12" cy="13" r="8"/><path d="M9 2h6m-3 6v5l3 2"/>',
    "studio-design": '<path d="m5 15 10-10 4 4L9 19H5Zm8-8 4 4M4 22h16"/>',
    "studio-execute": '<rect x="3" y="4" width="18" height="16" rx="4"/><path d="m10 8 6 4-6 4Z"/>',
  };

  function scheduleEdges() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; drawEdges(); });
  }

  function drawEdges() {
    if (!model || root.classList.contains("is-compact")) return;
    const bounds = canvas.getBoundingClientRect();
    svg.setAttribute("viewBox", `0 0 ${bounds.width} ${bounds.height}`);
    model.edges.forEach((edge, i) => {
      const from = cards.get(edge.from)?.getBoundingClientRect();
      const to = cards.get(edge.to)?.getBoundingClientRect();
      if (!from || !to) return;
      let d;
      if (to.left > from.right + 10) {
        const x1 = from.right - bounds.left, x2 = to.left - bounds.left;
        const y1 = from.top + from.height / 2 - bounds.top;
        const y2 = to.top + to.height / 2 - bounds.top;
        if (edge.from === "controller" && edge.to === "studio-execute") {
          const arch = Math.max(8, Math.min(y1, y2) - 65);
          d = `M ${x1} ${y1} C ${x1 + 22} ${arch}, ${x2 - 22} ${arch}, ${x2} ${y2}`;
        } else {
          const bend = Math.max(20, (x2 - x1) / 2);
          d = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
        }
      } else {
        const x1 = from.left + from.width / 2 - bounds.left;
        const x2 = to.left + to.width / 2 - bounds.left;
        const y1 = from.bottom - bounds.top, y2 = to.top - bounds.top;
        const bend = Math.max(15, (y2 - y1) / 2);
        d = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
      }
      const path = paths.get(i);
      path.setAttribute("d", d);
      path.setAttribute("class", `flow-edge-path${edge.active ? " is-active" : ""}${edge.streaming ? " is-streaming" : ""}${edge.variant === "bypass" ? " is-bypass" : ""}`);
    });
  }

  function init(options) {
    root = options.containerEl;
    callbacks = options;
    canvas = document.createElement("div");
    canvas.className = "flow-topology";
    svg = document.createElementNS(NS, "svg");
    svg.classList.add("flow-svg-layer");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = '<defs><marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="context-stroke"/></marker></defs>';
    layer = document.createElement("nav");
    layer.className = "flow-node-layer";
    layer.setAttribute("aria-label", "绘图工作流");
    canvas.append(svg, layer);
    root.replaceChildren(canvas);
    root.addEventListener("click", (event) => {
      const skip = event.target.closest("[data-flow-skip]");
      if (skip) { callbacks.onToggleSkipFirmware?.(); return; }
      const node = event.target.closest("[data-flow-node]");
      if (node) callbacks.onSelectNode?.(node.dataset.flowNode);
    });
    new ResizeObserver(scheduleEdges).observe(root);
    document.fonts?.ready.then(scheduleEdges);
  }

  function render(next) {
    if (!root) return;
    model = next;
    root.classList.toggle("is-compact", next.compact);
    next.nodes.forEach((node, i) => {
      let card = cards.get(node.id);
      if (!card) {
        card = document.createElement("article");
        card.className = "flow-node-card";
        card.dataset.nodeId = node.id;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "flow-node-select";
        button.dataset.flowNode = node.id;
        button.innerHTML = `<span class="flow-node-top"><span class="flow-node-icon"><svg viewBox="0 0 24 24" aria-hidden="true">${icons[node.id]}</svg></span><span class="flow-node-number">0${i + 1}</span><span class="flow-node-badge"></span></span><strong class="flow-node-title"></strong><span class="flow-node-summary"></span><span class="flow-node-progress" hidden><span></span></span><span class="flow-recovery-badge" hidden></span>`;
        card.append(button);
        if (node.skippable) {
          const skip = document.createElement("button");
          skip.type = "button";
          skip.className = "flow-skip-button";
          skip.dataset.flowSkip = "true";
          card.append(skip);
        }
        cards.set(node.id, card);
        layer.append(card);
      }
      card.dataset.status = node.status;
      card.classList.toggle("is-selected", next.activeNodeId === node.id);
      const button = card.querySelector(".flow-node-select");
      button.setAttribute("aria-current", next.activeNodeId === node.id ? "step" : "false");
      card.querySelector(".flow-node-title").textContent = node.title;
      card.querySelector(".flow-node-badge").textContent = node.badgeText;
      card.querySelector(".flow-node-summary").textContent = node.summaryText;
      card.querySelector(".flow-node-select").title = [node.badgeText, node.summaryText].filter(Boolean).join(" · ");
      card.querySelector(".flow-node-summary").title = node.summaryText;
      const icon = card.querySelector(".flow-node-icon");
      let thumbnail = card.querySelector(".flow-node-thumb");
      if (node.previewUrl) {
        if (!thumbnail) {
          thumbnail = document.createElement("img");
          thumbnail.className = "flow-node-thumb";
          thumbnail.alt = "";
          card.querySelector(".flow-node-top").prepend(thumbnail);
        }
        if (thumbnail.getAttribute("src") !== node.previewUrl) thumbnail.src = node.previewUrl;
      }
      if (thumbnail) thumbnail.hidden = !node.previewUrl;
      icon.hidden = Boolean(node.previewUrl);
      const progress = card.querySelector(".flow-node-progress");
      progress.hidden = !Number.isFinite(node.progress);
      if (!progress.hidden) progress.firstElementChild.style.width = `${Math.max(0, Math.min(100, node.progress))}%`;
      const recovery = card.querySelector(".flow-recovery-badge");
      recovery.hidden = !node.hasRecovery;
      recovery.textContent = node.recoveryText || "";
      const skip = card.querySelector("[data-flow-skip]");
      if (skip) {
        skip.textContent = node.skipText;
        skip.setAttribute("aria-pressed", String(Boolean(node.skipped)));
        skip.disabled = node.status === "working";
      }
    });
    next.edges.forEach((edge, i) => {
      if (paths.has(i)) return;
      const path = document.createElementNS(NS, "path");
      path.setAttribute("marker-end", "url(#flow-arrow)");
      paths.set(i, path);
      svg.append(path);
    });
    scheduleEdges();
  }

  window.FriendMakerFlowGraph = {
    init, render,
    setCompact(compact) {
      if (model) render({ ...model, compact: Boolean(compact) });
      callbacks?.onToggleCompact?.(Boolean(compact));
    },
  };
})();
