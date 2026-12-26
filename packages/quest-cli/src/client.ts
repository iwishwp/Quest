import { QuestClient } from '@quest/client';
import type {
  ExecuteOperationInput,
  ExecuteOperationResponse,
  OperationDefinition,
  OperationId,
} from '@quest/protocol';
import { scrubSecrets } from './config.js';
import { CliError, EXIT_CODES, type ExitCode } from './types.js';

interface CapturedHttpError {
  status: number;
  code?: string;
  message: string;
  auditId?: string;
}

export interface QuestCliClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export interface GenericExecuteInput {
  operationId: string;
  targetId?: string;
  params?: Record<string, unknown>;
  idempotencyKey?: string;
  approvalId?: string;
}

function mapHttpError(
  captured: CapturedHttpError,
  operationId: string | undefined,
  secrets: readonly string[],
): CliError {
  const code = captured.code ?? defaultCodeForStatus(captured.status);
  const cleanMessage = scrubSecrets(captured.message, secrets);

  let exitCode: ExitCode = EXIT_CODES.ERROR;
  let hint: string | undefined;

  if (captured.status === 400) {
    exitCode = EXIT_CODES.USAGE;
    if (code === 'idempotency_key_required') {
      hint = 'Pass a stable --idempotency-key <key> for mutating operations.';
    }
  } else if (captured.status === 401) {
    exitCode = EXIT_CODES.AUTH;
    hint = 'Verify QUEST_AGENT_TOKEN is active and has not been revoked or expired.';
  } else if (captured.status === 403) {
    exitCode = EXIT_CODES.FORBIDDEN;
    if (code === 'human_only_operation' || code === 'management_requires_isolated_boundary') {
      hint = 'This operation is strictly human-only and cannot be executed by an Agent.';
    } else if (
      code === 'cross_task_scope_denied' ||
      code === 'cross_project_scope_denied' ||
      code === 'scope_denied_quest_required' ||
      code === 'scope_denied_project_required' ||
      code === 'operation_not_granted'
    ) {
      hint = 'Request a human operator to grant the required scope and operation.';
    }
  } else if (captured.status === 404 || captured.status === 501) {
    exitCode = EXIT_CODES.NOT_FOUND;
    if (code === 'unknown_operation' || code === 'operation_not_wired') {
      hint = operationId
        ? `Operation "${operationId}" is not supported by this Quest Daemon yet. Run "quest ops" to inspect currently available operations.`
        : 'Run "quest ops" to inspect currently available operations.';
    }
  } else if (captured.status === 409) {
    exitCode = EXIT_CODES.CONFLICT;
    if (code === 'approval_params_mismatch') {
      hint = 'Parameters changed after approval. Reuse the exact original parameters, or submit a new request with a new --idempotency-key.';
    } else if (code === 'idempotency_conflict') {
      hint = 'This --idempotency-key is bound to a different request or approval ticket. Reuse the original parameters/ticket or choose a new key for a distinct action.';
    } else if (code === 'approval_rejected') {
      hint = 'The human operator rejected this approval request. Do not blindly retry.';
    } else if (code === 'approval_revoked') {
      hint = 'The human operator revoked this approval before execution. Submit a new request with a new --idempotency-key if still needed.';
    } else if (code === 'approval_expired') {
      hint = 'This approval expired (valid for 24 hours after approval). Submit a new request with a new --idempotency-key to request approval again.';
    } else if (code === 'approval_execution_interrupted') {
      hint = 'Execution was interrupted after daemon restart and outcome is unknown. Verify target state before submitting a new request.';
    } else if (code === 'approval_execution_failed') {
      hint = 'Previous execution with this approval failed. Inspect the cause and submit a new request with a new --idempotency-key.';
    } else if (code === 'approval_already_consumed') {
      hint = 'This approval ticket was already consumed. Verify the current state before taking further action.';
    }
  }

  return new CliError({
    exitCode,
    code,
    message: cleanMessage,
    httpStatus: captured.status,
    auditId: captured.auditId,
    hint,
  });
}

function defaultCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 501:
      return 'not_implemented';
    default:
      return `http_${status}`;
  }
}

export class QuestCliClient {
  private readonly baseUrl: string;
  private readonly expectedOrigin: string;
  private readonly secrets: string[];
  private readonly client: QuestClient;
  private lastHttpError: CapturedHttpError | null = null;

  constructor(opts: QuestCliClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.expectedOrigin = new URL(this.baseUrl).origin;
    this.secrets = [opts.token];

    const baseFetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const guardedFetch: typeof fetch = async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'invalid_request_url',
          message: 'Blocked malformed request URL.',
        });
      }
      if (parsed.origin !== this.expectedOrigin) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'untrusted_redirect_or_origin',
          message: `Blocked request to unexpected origin "${parsed.origin}".`,
        });
      }

      this.lastHttpError = null;
      const res = await baseFetch(input, {
        ...init,
        redirect: 'manual',
      });

      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'redirect_blocked',
          message: `Blocked HTTP ${res.status} redirect while contacting Quest Daemon.`,
          hint: 'Quest CLI never follows HTTP redirects with Agent credentials.',
        });
      }

      if (!res.ok) {
        const cloned = res.clone();
        const rawText = await cloned.text().catch(() => res.statusText);
        let parsedBody: Record<string, unknown> | undefined;
        try {
          const json = JSON.parse(rawText);
          if (json && typeof json === 'object' && !Array.isArray(json)) {
            parsedBody = json as Record<string, unknown>;
          }
        } catch {
          // non-JSON error body
        }
        this.lastHttpError = {
          status: res.status,
          code: typeof parsedBody?.code === 'string' ? parsedBody.code : undefined,
          message:
            typeof parsedBody?.error === 'string'
              ? parsedBody.error
              : rawText || res.statusText || `HTTP ${res.status}`,
          auditId: typeof parsedBody?.auditId === 'string' ? parsedBody.auditId : undefined,
        };
      }
      return res;
    };

    this.client = new QuestClient({
      baseUrl: this.baseUrl,
      token: opts.token,
      fetchImpl: guardedFetch,
    });
  }

  async listOperations(): Promise<OperationDefinition[]> {
    try {
      return await this.client.listOperations();
    } catch (err) {
      throw this.normalizeError(err, undefined);
    }
  }

  async executeOperation<T = unknown>(
    input: GenericExecuteInput,
  ): Promise<ExecuteOperationResponse<T>> {
    try {
      return await this.client.executeOperation<T>(input as unknown as ExecuteOperationInput);
    } catch (err) {
      throw this.normalizeError(err, input.operationId);
    }
  }

  private normalizeError(err: unknown, operationId: string | undefined): CliError {
    if (err instanceof CliError) {
      return err;
    }
    if (this.lastHttpError) {
      const captured = this.lastHttpError;
      this.lastHttpError = null;
      return mapHttpError(captured, operationId, this.secrets);
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const causeMsg =
      err instanceof Error && err.cause
        ? err.cause instanceof Error
          ? err.cause.message
          : String(err.cause)
        : '';
    const combinedMsg = causeMsg ? `${rawMsg} (${causeMsg})` : rawMsg;
    const cleanMsg = scrubSecrets(combinedMsg, this.secrets);
    const isRedirect = /redirect/i.test(cleanMsg);
    return new CliError({
      exitCode: isRedirect ? EXIT_CODES.USAGE : EXIT_CODES.ERROR,
      code: isRedirect ? 'redirect_blocked' : 'network_error',
      message: isRedirect
        ? `Blocked HTTP redirect while contacting Quest Daemon: ${cleanMsg}`
        : `Failed to reach Quest Daemon at ${this.baseUrl}: ${cleanMsg}`,
      hint: isRedirect
        ? 'Quest CLI never follows HTTP redirects with Agent credentials.'
        : 'Check that the Quest Daemon is running and --url / QUEST_URL points to it.',
    });
  }
}

export type { OperationId };
