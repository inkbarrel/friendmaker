export const FLOW_NODE_IDS = ["firmware", "controller", "timing", "studio-design", "studio-execute"];

export function normalizeFlowPage(page) {
  if (page === "studio") return "studio-design";
  return FLOW_NODE_IDS.includes(page) ? page : "studio-design";
}

export function deriveFlowState(state, options = {}) {
  const status = state.controller?.status ?? {};
  const execution = state.studio?.execution ?? {};
  const flash = state.firmware?.flash ?? {};
  const ready = status.readyValue === true && Boolean(state.selectedPortPath) && !state.missingSelectedPortPath;
  const active = ["running", "paused", "stopping"].includes(execution.status);
  const hasImage = Boolean(state.imageDataUrl);
  const validPlan = hasImage && Array.isArray(state.commands) && state.commands.length > 0 && options.planCurrent === true;
  const recoveries = (state.studio?.recoverySessions ?? []).filter((session) => session.status !== "completed");
  const progress = execution.totalCommands > 0
    ? Math.max(0, Math.min(100, Math.round((Number(execution.completedCommands) || 0) / execution.totalCommands * 100))) : 0;
  const flashing = flash.status === "running";
  const firmwareReady = options.firmwareSkipped || flash.status === "completed";
  const firmwareError = ["failed", "error"].includes(flash.status);
  const timingWorking = state.timingLab?.busy === true || state.timingLab?.benchmark?.status === "running";
  const titles = ["固件准备", "手柄连接", "时序测速", "导图与调色", "执行绘图"];
  const controllerError = status.tone === "error" || status.unstableValue === true || Boolean(state.missingSelectedPortPath);
  const nodes = [
    { id: "firmware", status: flashing ? "working" : firmwareError ? "error" : firmwareReady ? "ready" : "optional", badgeText: flashing ? "刷写中" : firmwareError ? "刷写失败" : options.firmwareSkipped ? "已跳过" : firmwareReady ? "已完成" : "首次使用", summaryText: state.firmware?.environmentId || "ESP32", skippable: true, skipped: Boolean(options.firmwareSkipped), skipText: options.firmwareSkipped ? "撤销跳过" : "已刷好固件，跳过" },
    { id: "controller", status: ready ? "ready" : controllerError ? "error" : status.discoverableValue || status.connectedValue || status.authValue || state.controller?.busy ? "working" : "blocked", badgeText: ready ? "已就绪" : controllerError ? "检查连接" : status.discoverableValue || status.connectedValue ? "配对中" : "未连接", summaryText: state.selectedPortPath || "选择串口，连接 Switch" },
    { id: "timing", status: timingWorking ? "working" : "optional", badgeText: timingWorking ? "测速中" : "可选调优", summaryText: `${state.sharedTiming?.inputDelay ?? 45} / ${state.sharedTiming?.buttonPressDuration ?? 65} ms` },
    { id: "studio-design", status: state.studio?.busy ? "working" : validPlan ? "ready" : hasImage ? "working" : "blocked", badgeText: state.studio?.busy ? "生成中" : validPlan ? "预览就绪" : hasImage ? "等待预览" : "自由创作", summaryText: hasImage ? `${state.studio?.canvasSize ?? 256} × ${state.studio?.canvasSize ?? 256} · ${state.imageSourceLabel || "图片"}` : "无需硬件，随时导入" },
    { id: "studio-execute", status: execution.status === "failed" ? "error" : active ? "working" : ready && validPlan ? "ready" : "blocked", badgeText: active ? `${progress}%` : execution.status === "completed" ? "已完成" : ready && validPlan ? "可以绘制" : "等待前置条件", summaryText: active ? `${execution.completedCommands} / ${execution.totalCommands}` : options.runtimeLabel || "连接手柄 + 生成绘图指令", hasRecovery: recoveries.length > 0, recoveryCount: recoveries.length, progress: active || execution.status === "completed" ? progress : undefined },
  ].map((node, i) => ({ ...node, title: titles[i] }));
  const timingVisited = options.timingVisited === true;
  return {
    activeNodeId: normalizeFlowPage(state.activePage), compact: Boolean(options.compact),
    nodes,
    ready, validPlan, active, recoveryCount: recoveries.length,
    edges: [
      { from: "firmware", to: "controller", active: Boolean(firmwareReady), streaming: flashing, variant: "main" },
      { from: "controller", to: "studio-execute", active: ready, streaming: execution.status === "running" && ready, variant: "main" },
      { from: "controller", to: "timing", active: timingVisited, variant: "bypass" },
      { from: "timing", to: "studio-execute", active: timingVisited && ready, streaming: timingWorking, variant: "bypass" },
      { from: "studio-design", to: "studio-execute", active: validPlan, streaming: execution.status === "running" && validPlan, variant: "main" },
    ],
  };
}
