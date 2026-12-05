export const FLOW_NODE_IDS: string[];
export function normalizeFlowPage(page: string): string;
export interface WorkflowNodeState {
  id: string; title: string; status: string; badgeText: string; summaryText: string;
  skippable?: boolean; skipped?: boolean; skipText?: string;
  progress?: number; hasRecovery?: boolean; recoveryCount?: number;
}
export interface FlowInput {
  activePage?: string; selectedPortPath?: string; missingSelectedPortPath?: string | null; imageDataUrl?: string | null;
  imageSourceLabel?: string;
  controller?: { busy?: boolean; status?: { readyValue?: boolean; connectedValue?: boolean; discoverableValue?: boolean; authValue?: boolean; unstableValue?: boolean; tone?: string } };
  studio?: { busy?: boolean; canvasSize?: number; execution?: { status?: string; completedCommands?: number; totalCommands?: number }; recoverySessions?: { status: string }[] };
  commands?: string[];
  firmware?: { environmentId?: string; flash?: { status: string } };
  timingLab?: { busy?: boolean; benchmark?: { status: string } };
  sharedTiming?: { inputDelay: number; buttonPressDuration: number };
  serialSession?: { connected?: boolean };
}
export function deriveFlowState(state: FlowInput, options?: {
  firmwareSkipped?: boolean; timingVisited?: boolean; planCurrent?: boolean; compact?: boolean; runtimeLabel?: string;
}): {
  activeNodeId: string; compact: boolean; nodes: WorkflowNodeState[];
  edges: { from: string; to: string; active: boolean; streaming?: boolean; variant: string }[];
  ready: boolean; validPlan: boolean; active: boolean; recoveryCount: number;
};
