import type { AgentModelOption, AgentRole, AgentSessionStatus, ApprovalRequest, Task } from '@quest/protocol';

export interface AgentModelConfig {
  model?: string;
  reasoningEffort?: string;
}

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
  setModelConfig?(config: AgentModelConfig): Promise<void>;
  isAlive?(): boolean;
  stop(): void;
}

export interface AgentRuntime {
  readonly kind: AgentRole['runtimeKind'];
  start(
    task: Task,
    role: AgentRole,
    callbacks: AgentCallbacks,
    threadId?: string,
    modelConfig?: AgentModelConfig,
  ): Promise<LiveAgentHandle>;
  listModels?(role: AgentRole, cwd?: string): Promise<AgentModelOption[]>;
}
