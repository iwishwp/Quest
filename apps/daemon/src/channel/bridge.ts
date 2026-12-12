import type { ChannelBridgeInfo, ChannelMessage, Task } from '@quest/protocol';

/**
 * Pluggable ChannelBridge interface connecting Quest Channels to
 * agent runtimes (ACP/RPC) or external IM platforms (Feishu / Slack).
 */
export interface ChannelBridge {
  readonly info: ChannelBridgeInfo;
  publishMessage(task: Task, message: ChannelMessage): Promise<void>;
  publishApproval?(task: Task, message: ChannelMessage): Promise<void>;
}

export class RuntimeChannelBridge implements ChannelBridge {
  readonly info: ChannelBridgeInfo = {
    id: 'bridge-runtime',
    name: 'ACP / Pi-RPC 运行时桥接',
    kind: 'runtime',
    enabled: true,
    status: 'connected',
    detail: '通过结构化协议直接唤醒与路由多角色 Bot',
  };

  async publishMessage(_task: Task, _message: ChannelMessage): Promise<void> {
    // Dispatched directly via Daemon's active runtime handles
  }
}

export class ExternalImBridgeStub implements ChannelBridge {
  readonly info: ChannelBridgeInfo;

  constructor(opts: { id: string; name: string; kind: 'feishu' | 'slack'; detail: string }) {
    this.info = {
      id: opts.id,
      name: opts.name,
      kind: opts.kind,
      enabled: false,
      status: 'unconfigured',
      detail: opts.detail,
    };
  }

  async publishMessage(_task: Task, _message: ChannelMessage): Promise<void> {
    // No-op until configured in M4
  }
}

export class ChannelBridgeRegistry {
  private readonly bridges: ChannelBridge[] = [];

  constructor() {
    this.bridges.push(
      new RuntimeChannelBridge(),
      new ExternalImBridgeStub({
        id: 'bridge-feishu',
        name: '飞书 ChannelBridge',
        kind: 'feishu',
        detail: '预留：双向同步审批卡片与任务进度到飞书群',
      }),
      new ExternalImBridgeStub({
        id: 'bridge-slack',
        name: 'Slack ChannelBridge',
        kind: 'slack',
        detail: '预留：双向同步审批卡片与任务进度到 Slack',
      }),
    );
  }

  listInfo(): ChannelBridgeInfo[] {
    return this.bridges.map((b) => b.info);
  }

  async broadcastMessage(task: Task, message: ChannelMessage): Promise<void> {
    for (const b of this.bridges) {
      if (!b.info.enabled) continue;
      await b.publishMessage(task, message);
      if (message.kind === 'approval' && b.publishApproval) {
        await b.publishApproval(task, message);
      }
    }
  }
}
