export interface GuidedWorkflowStep {
  id: string;
  title: string;
  complete: boolean;
  active: boolean;
}

export interface GuidedWorkflowState {
  steps: GuidedWorkflowStep[];
  activeStep: string;
  activeIndex: number;
}

export function deriveWorkflowState(input?: {
  ready?: boolean;
  startConfirmed?: boolean;
  imageLoaded?: boolean;
  planReady?: boolean;
  executionStatus?: string;
}): GuidedWorkflowState;
