import type { AgentRole, AgentSessionStatus, ApprovalRequest, Task } from '@quest/protocol';

export interface AgentCallbacks {
  onStatus(status: AgentSessionStatus, detail?: string): void;
  onDelta(text: string): void;
  onProcess(summary: string): void;
  onApprovalRequest(req: Omit<ApprovalRequest, 'status'>): Promise<boolean>;
  onExternalSessionId(externalSessionId: string): void;
}

export interface LiveAgentHandle {
  sendTurn(prompt: string): Promise<string>;
  stop(): void;
}

export interface AgentRuntime {
  readonly kind: AgentRole['runtimeKind'];
  start(task: Task, role: AgentRole, callbacks: AgentCallbacks): Promise<LiveAgentHandle>;
}
