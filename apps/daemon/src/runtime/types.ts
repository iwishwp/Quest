import type { AgentRole, AgentSessionStatus, ApprovalRequest, Task } from '@quest/protocol';

export interface AgentCallbacks {
  onStatus(status: AgentSessionStatus, detail?: string, turnId?: string): void;
  onDelta(text: string): void;
  onProcess(summary: string): void;
  onApprovalRequest(req: Omit<ApprovalRequest, 'status'>): Promise<boolean>;
  onExternalSessionId(externalSessionId: string): void;
}

export interface LiveAgentHandle {
  sendTurn(prompt: string): Promise<string>;
  interrupt?(turnId: string): Promise<void>;
  steer?(turnId: string, prompt: string): Promise<void>;
  isAlive?(): boolean;
  stop(): void;
}

export interface AgentRuntime {
  readonly kind: AgentRole['runtimeKind'];
  start(task: Task, role: AgentRole, callbacks: AgentCallbacks, threadId?: string): Promise<LiveAgentHandle>;
}
