const WORKFLOW_STEPS = [
  { id: "connect", title: "连接手柄" },
  { id: "position", title: "确认起点" },
  { id: "image", title: "选择图片" },
  { id: "preview", title: "检查预览" },
  { id: "draw", title: "开始绘制" },
];

export function deriveWorkflowState({ ready = false, startConfirmed = false, imageLoaded = false, planReady = false, executionStatus = "idle" } = {}) {
  const complete = [
    Boolean(ready),
    Boolean(ready && startConfirmed),
    Boolean(ready && startConfirmed && imageLoaded),
    Boolean(ready && startConfirmed && imageLoaded && planReady),
    Boolean(ready && startConfirmed && imageLoaded && planReady && executionStatus === "completed"),
  ];
  const activeIndex = complete.findIndex((stepComplete) => !stepComplete);
  const index = activeIndex === -1 ? complete.length - 1 : activeIndex;

  return {
    steps: WORKFLOW_STEPS.map((step, stepIndex) => ({
      ...step,
      complete: complete[stepIndex],
      active: stepIndex === index,
    })),
    activeStep: WORKFLOW_STEPS[index]?.id ?? "draw",
    activeIndex: index,
  };
}
