import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ControlledChannelToolAdapter,
  redactChannelToolError,
  type ChannelToolClient,
} from './tool-adapter.js';

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const QUEST_CHANNEL_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'quest_get_task_context',
    description:
      '获取当前 Task 的目标、成员与分工、步骤负责人、产物列表及自动协作状态（仅限当前 Task，只读，不唤醒任何成员）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'quest_get_step_owners',
    description:
      '查询当前 Task 实际步骤负责人与协作者。交接前应先查询本工具；若步骤没有负责人，会明确提示交由人工处理。',
    inputSchema: {
      type: 'object',
      properties: {
        stepId: { type: 'string', description: '可选：按步骤 ID 精确查询' },
        query: { type: 'string', description: '可选：按步骤标题关键字查询' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'quest_read_messages',
    description:
      '按需读取当前 Task 频道内的历史消息（支持关键词检索、按消息 ID 查询和分页）。严格限于当前 Task，不会唤醒任何成员。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选：按正文关键词过滤' },
        messageIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：按指定消息 ID 列表读取',
        },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '可选：返回条数上限（默认 20）' },
        before: { type: 'integer', description: '可选：仅返回 createdAt 小于该时间戳的消息' },
        after: { type: 'integer', description: '可选：仅返回 createdAt 大于该时间戳的消息' },
        includeProcess: { type: 'boolean', description: '可选：是否包含过程日志消息（默认 false）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'quest_send_message',
    description:
      '向当前 Task 频道发送消息。通过 targetRoleIds 指定结构化接收成员（即 @），通过 quoteMessageIds 引用同任务消息，并提供 idempotencyKey 防止重复投递。仅当任务开启自动协作且未暂停/未超额时才会唤醒空闲或排队中的接收成员；发送工具立即返回，不等待接收者完成。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '消息正文' },
        reportKind: {
          type: 'string', enum: ['progress', 'decision', 'acceptance'],
          description: '向个人助理回报进度、请求用户决策或验收。不得同时指定接收人，不能请求或执行审批。',
        },
        targetRoleIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：结构化接收成员 roleId 列表；留空则仅留记录',
        },
        quoteMessageIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：引用的同任务消息 ID 列表',
        },
        idempotencyKey: {
          type: 'string',
          description: '必填：幂等键，重试同一交接时复用相同键以避免重复唤醒',
        },
      },
      required: ['content', 'idempotencyKey'],
      additionalProperties: false,
    },
  },
  {
    name: 'quest_update_task_status',
    description:
      '更新当前 Task 的状态（todo / in_progress / waiting_human / done）。需要明确授予 task.update_status 权限；工具可见本身不授予权限。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['todo', 'in_progress', 'waiting_human', 'done'],
          description: '目标任务状态',
        },
        idempotencyKey: {
          type: 'string',
          description: '可选：幂等键，用于去重重试',
        },
      },
      required: ['status'],
      additionalProperties: false,
    },
  },
];

export interface McpServerCommandSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Resolves a portable cross-platform command (Windows / Linux / macOS) to launch
 * the local Quest Channel MCP stdio server without shell wrappers.
 */
export function resolveMcpServerCommand(opts: {
  daemonBaseUrl: string;
  toolToken: string;
}): McpServerCommandSpec {
  const currentFile = fileURLToPath(import.meta.url);
  const ext = path.extname(currentFile);
  const entryPath = path.join(path.dirname(currentFile), `mcp-entry${ext}`);
  let args: string[];
  if (ext === '.ts') {
    const req = createRequire(import.meta.url);
    const tsxLoaderUrl = pathToFileURL(req.resolve('tsx')).href;
    args = ['--import', tsxLoaderUrl, entryPath];
  } else {
    args = [entryPath];
  }
  return {
    name: 'quest_channel',
    command: process.execPath,
    args,
    env: {
      QUEST_DAEMON_URL: opts.daemonBaseUrl,
      QUEST_TOOL_TOKEN: opts.toolToken,
    },
  };
}

export class QuestChannelMcpServer {
  private readonly secrets: string[];

  constructor(
    private readonly client: ChannelToolClient,
    secrets: string[] = [],
  ) {
    this.secrets = secrets;
  }

  async handleMessage(msg: JsonRpcMessage): Promise<Record<string, unknown> | null> {
    if (!msg || typeof msg !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const id = msg.id;
    const isNotification = id === undefined;

    switch (msg.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'quest-channel', version: '0.1.0' },
          },
        };
      case 'notifications/initialized':
      case 'initialized':
        return null;
      case 'ping':
        return { jsonrpc: '2.0', id: id ?? null, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          result: { tools: QUEST_CHANNEL_MCP_TOOLS },
        };
      case 'tools/call': {
        const params = msg.params ?? {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        try {
          const data = await this.dispatchToolCall(name, args);
          return {
            jsonrpc: '2.0',
            id: id ?? null,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data) }],
              structuredContent: data,
              isError: false,
            },
          };
        } catch (err) {
          const safeMessage = redactChannelToolError(err, this.secrets);
          return {
            jsonrpc: '2.0',
            id: id ?? null,
            result: {
              content: [{ type: 'text', text: safeMessage }],
              isError: true,
            },
          };
        }
      }
      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32601, message: `Method not found: ${String(msg.method ?? '')}` },
        };
    }
  }

  private async dispatchToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (name) {
      case 'quest_get_task_context':
        return this.client.getTaskContext();
      case 'quest_get_step_owners':
        return this.client.getStepOwners({
          stepId: typeof args.stepId === 'string' ? args.stepId : undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
        });
      case 'quest_read_messages':
        return this.client.readMessages({
          query: typeof args.query === 'string' ? args.query : undefined,
          messageIds: Array.isArray(args.messageIds)
            ? args.messageIds.filter((x): x is string => typeof x === 'string')
            : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          before: typeof args.before === 'number' ? args.before : undefined,
          after: typeof args.after === 'number' ? args.after : undefined,
          includeProcess: typeof args.includeProcess === 'boolean' ? args.includeProcess : undefined,
        });
      case 'quest_send_message': {
        const content = typeof args.content === 'string' ? args.content : '';
        const idempotencyKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '';
        if (!content.trim() || !idempotencyKey.trim()) {
          throw new Error('invalid_arguments: content 和 idempotencyKey 为必填项');
        }
        const reportKind = args.reportKind;
        if (reportKind !== undefined && reportKind !== 'progress' &&
            reportKind !== 'decision' && reportKind !== 'acceptance') {
          throw new Error('invalid_report_kind');
        }
        return this.client.sendMessage({
          ...(reportKind ? { reportKind } : {}),
          content,
          idempotencyKey,
          targetRoleIds: Array.isArray(args.targetRoleIds)
            ? args.targetRoleIds.filter((x): x is string => typeof x === 'string')
            : undefined,
          quoteMessageIds: Array.isArray(args.quoteMessageIds)
            ? args.quoteMessageIds.filter((x): x is string => typeof x === 'string')
            : undefined,
        });
      }
      case 'quest_update_task_status': {
        if (!this.client.updateTaskStatus) {
          throw new Error('operation_not_supported: 当前适配器不支持更新任务状态');
        }
        const status = typeof args.status === 'string' ? args.status : '';
        if (!['todo', 'in_progress', 'waiting_human', 'done'].includes(status)) {
          throw new Error('invalid_arguments: status 必须为 todo / in_progress / waiting_human / done');
        }
        return this.client.updateTaskStatus(
          status as 'todo' | 'in_progress' | 'waiting_human' | 'done',
          typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined,
        );
      }
      default:
        throw new Error(`unknown_tool: ${name}`);
    }
  }
}

export function runMcpStdioLoop(opts: {
  input: Readable;
  output: Writable;
  daemonBaseUrl: string;
  toolToken: string;
  fetchImpl?: typeof fetch;
}): void {
  const adapter = new ControlledChannelToolAdapter({
    daemonBaseUrl: opts.daemonBaseUrl,
    toolToken: opts.toolToken,
    fetchImpl: opts.fetchImpl,
  });
  const server = new QuestChannelMcpServer(adapter, [opts.toolToken]);
  const rl = readline.createInterface({ input: opts.input });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      let parsed: JsonRpcMessage;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        opts.output.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }) + '\n',
        );
        return;
      }
      const response = await server.handleMessage(parsed);
      if (response) {
        opts.output.write(JSON.stringify(response) + '\n');
      }
    })();
  });
}
