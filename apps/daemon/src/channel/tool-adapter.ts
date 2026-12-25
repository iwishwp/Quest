import type {
  ChannelToolContextResponse,
  ChannelToolReadMessagesResponse,
  ChannelToolSendMessageInput,
  ChannelToolSendMessageResponse,
  ChannelToolStepOwnerInfo,
  Task,
  TaskStatus,
} from '@quest/protocol';

export interface ReadTaskMessagesOptions {
  query?: string;
  messageIds?: string[];
  limit?: number;
  before?: number;
  after?: number;
  includeProcess?: boolean;
}

export interface GetStepOwnersOptions {
  stepId?: string;
  query?: string;
}

export interface ChannelToolAdapterOptions {
  daemonBaseUrl: string;
  toolToken: string;
  fetchImpl?: typeof fetch;
}

export interface ChannelToolClient {
  getTaskContext(): Promise<ChannelToolContextResponse>;
  getStepOwners(opts?: GetStepOwnersOptions): Promise<{
    taskId: string;
    steps: ChannelToolStepOwnerInfo[];
    hasUnassigned: boolean;
    guidance?: string;
  }>;
  readMessages(opts?: ReadTaskMessagesOptions): Promise<ChannelToolReadMessagesResponse>;
  sendMessage(input: ChannelToolSendMessageInput): Promise<ChannelToolSendMessageResponse>;
  updateTaskStatus?(status: TaskStatus, idempotencyKey?: string): Promise<Task>;
}

/**
 * Redacts tokens, absolute filesystem paths, and unexpected internal details
 * from channel tool errors returned to agent runtimes.
 */
export function redactChannelToolError(err: unknown, secrets: string[] = []): string {
  const raw = err instanceof Error ? err.message : String(err);
  let sanitized = raw;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  sanitized = sanitized.replace(/[A-Za-z]:\\[^\s"'`]+/g, '[PATH_REDACTED]');
  sanitized = sanitized.replace(/(?:^|[\s(])\/(?:home|Users|tmp|var|etc|opt|srv|root)\/[^\s"'`)]+/g, ' [PATH_REDACTED]');
  return sanitized.trim();
}

/**
 * Controlled adapter for runtimes that cannot speak MCP directly (ADR 0005).
 * Calls the exact same Daemon `/api/agent-tools/*` endpoints authenticated by
 * the session-scoped tool token.
 */
export class ControlledChannelToolAdapter implements ChannelToolClient {
  private readonly baseUrl: string;
  private readonly toolToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ChannelToolAdapterOptions) {
    this.baseUrl = opts.daemonBaseUrl.replace(/\/+$/, '');
    this.toolToken = opts.toolToken;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async getTaskContext(): Promise<ChannelToolContextResponse> {
    return this.request<ChannelToolContextResponse>('GET', '/api/agent-tools/context');
  }

  async getStepOwners(opts?: GetStepOwnersOptions): Promise<{
    taskId: string;
    steps: ChannelToolStepOwnerInfo[];
    hasUnassigned: boolean;
    guidance?: string;
  }> {
    const params = new URLSearchParams();
    if (opts?.stepId?.trim()) params.set('stepId', opts.stepId.trim());
    if (opts?.query?.trim()) params.set('query', opts.query.trim());
    const qs = params.toString();
    return this.request('GET', `/api/agent-tools/steps${qs ? `?${qs}` : ''}`);
  }

  async readMessages(opts?: ReadTaskMessagesOptions): Promise<ChannelToolReadMessagesResponse> {
    const params = new URLSearchParams();
    if (opts?.query?.trim()) params.set('query', opts.query.trim());
    if (Array.isArray(opts?.messageIds) && opts.messageIds.length > 0) {
      params.set('messageIds', opts.messageIds.join(','));
    }
    if (typeof opts?.limit === 'number' && Number.isFinite(opts.limit)) {
      params.set('limit', String(Math.trunc(opts.limit)));
    }
    if (typeof opts?.before === 'number' && Number.isFinite(opts.before)) {
      params.set('before', String(Math.trunc(opts.before)));
    }
    if (typeof opts?.after === 'number' && Number.isFinite(opts.after)) {
      params.set('after', String(Math.trunc(opts.after)));
    }
    if (opts?.includeProcess) {
      params.set('includeProcess', '1');
    }
    const qs = params.toString();
    return this.request<ChannelToolReadMessagesResponse>(
      'GET',
      `/api/agent-tools/messages${qs ? `?${qs}` : ''}`,
    );
  }

  async sendMessage(input: ChannelToolSendMessageInput): Promise<ChannelToolSendMessageResponse> {
    return this.request<ChannelToolSendMessageResponse>('POST', '/api/agent-tools/messages', input);
  }

  async updateTaskStatus(status: TaskStatus, idempotencyKey?: string): Promise<Task> {
    return this.request<Task>('PATCH', '/api/agent-tools/status', {
      status,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.toolToken}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error('CHANNEL_TOOL_UNAVAILABLE: 无法连接到本地 Quest Daemon');
    }

    if (!res.ok) {
      let safeErr = `CHANNEL_TOOL_HTTP_${res.status}`;
      try {
        const parsed = (await res.json()) as { error?: string };
        if (typeof parsed.error === 'string' && parsed.error.trim()) {
          safeErr = redactChannelToolError(parsed.error, [this.toolToken]);
        }
      } catch {
        // Keep generic HTTP error code
      }
      throw new Error(safeErr);
    }

    return (await res.json()) as T;
  }
}
