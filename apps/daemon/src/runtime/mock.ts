import type { AgentRole, Task } from '@quest/protocol';
import type {
  AgentCallbacks,
  AgentChannelToolContext,
  AgentModelConfig,
  AgentRuntime,
  AgentRuntimeStartOptions,
  LiveAgentHandle,
} from './types.js';

export class MockAgentRuntime implements AgentRuntime {
  readonly kind = 'mock' as const;

  async start(
    _task: Task,
    role: AgentRole,
    callbacks: AgentCallbacks,
    _threadId?: string,
    _modelConfig?: AgentModelConfig,
    _channelTools?: AgentChannelToolContext,
    options?: AgentRuntimeStartOptions,
  ): Promise<LiveAgentHandle> {
    if (options?.executionPolicy === 'assistant_restricted') {
      throw new Error(
        'ASSISTANT_RESTRICTION_UNSUPPORTED: Mock 运行时不支持个人助理受限执行策略',
      );
    }
    callbacks.onStatus('idle', `${role.name} 就绪`);
    return {
      channelToolsMode: 'none',
      async sendTurn(prompt: string): Promise<string> {
        callbacks.onStatus('working', '正在分析指令…');
        callbacks.onProcess('读取任务上下文并检查工作区状态');
        const reply = `收到你的指令：「${prompt}」。\n\n已记录到当前 Task 频道并同步任务进度。如果你需要连接真实编码 Agent，可在新建任务或输入框中选择 **Antigravity** 或 **Codex**。`;
        const chunkSize = Math.max(12, Math.ceil(reply.length / 8));
        for (let i = 0; i < reply.length; i += chunkSize) {
          await new Promise((r) => setTimeout(r, 10));
          callbacks.onDelta(reply.slice(i, i + chunkSize));
        }
        callbacks.onStatus('idle');
        return reply;
      },
      stop(): void {
        callbacks.onStatus('done');
      },
    };
  }
}
