import type { AgentModelOption, AgentRole, AgentSessionStatus, ApprovalRequest, Task } from '@quest/protocol';
import type { McpServerCommandSpec } from '../channel/mcp-server.js';
import type { ChannelToolClient } from '../channel/tool-adapter.js';
import type { TaskGitCommitIdentityEnv } from './commit-identity.js';

export interface AgentModelConfig {
  model?: string;
  reasoningEffort?: string;
}

export type ChannelToolsMode = 'mcp' | 'controlled_adapter' | 'none';

export type AgentExecutionPolicy = 'standard' | 'assistant_restricted';

export interface AgentRuntimeStartOptions {
  executionPolicy?: AgentExecutionPolicy;
  /** Task-scoped Git author/committer env resolved exclusively from trusted host Bot bindings. */
  gitCommitIdentityEnv?: TaskGitCommitIdentityEnv;
}

export interface AgentChannelToolContext {
  daemonBaseUrl: string;
  toolToken: string;
  mcpServer: McpServerCommandSpec;
  adapter: ChannelToolClient;
}

/**
 * Thrown by a runtime ONLY when it deterministically proves BEFORE dispatching
 * over the wire that a steer request could not be sent (e.g. turn already ended).
 */
export class SteerNotDispatchedError extends Error {
  readonly code = 'STEER_NOT_DISPATCHED' as const;

  constructor(message = '回合已结束') {
    super(message);
    this.name = 'SteerNotDispatchedError';
  }
}

export interface AgentCallbacks {
  onStatus(status: AgentSessionStatus, detail?: string, turnId?: string): void;
  onDelta(text: string): void;
  onProcess(summary: string): void;
  onApprovalRequest(req: Omit<ApprovalRequest, 'status'>): Promise<boolean>;
  onExternalSessionId(externalSessionId: string): void;
  onExit?(): void;
}

export interface LiveAgentHandle {
  readonly channelToolsMode?: ChannelToolsMode;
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
    channelTools?: AgentChannelToolContext,
    options?: AgentRuntimeStartOptions,
  ): Promise<LiveAgentHandle>;
  listModels?(role: AgentRole, cwd?: string): Promise<AgentModelOption[]>;
}
