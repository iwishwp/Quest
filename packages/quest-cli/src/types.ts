import type {
  OperationApprovalTicket,
  OperationAuditOutcome,
  OperationDecision,
} from '@quest/protocol';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  FORBIDDEN: 4,
  NOT_FOUND: 5,
  CONFLICT: 6,
  PENDING_APPROVAL: 10,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export class CliError extends Error {
  readonly exitCode: ExitCode;
  readonly code: string;
  readonly httpStatus?: number;
  readonly auditId?: string;
  readonly hint?: string;

  constructor(opts: {
    exitCode: ExitCode;
    code: string;
    message: string;
    httpStatus?: number;
    auditId?: string;
    hint?: string;
  }) {
    super(opts.message);
    this.name = 'CliError';
    this.exitCode = opts.exitCode;
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.auditId = opts.auditId;
    this.hint = opts.hint;
  }
}

export interface CliSuccessOutput<T = unknown> {
  ok: true;
  status: 'ok' | 'succeeded' | 'deduplicated';
  exitCode: 0;
  command: string;
  operationId?: string;
  decision?: OperationDecision;
  outcome?: OperationAuditOutcome;
  deduplicated?: boolean;
  auditId?: string;
  idempotencyKey?: string;
  approval?: OperationApprovalTicket;
  data: T;
}

export interface CliResumeInfo {
  operationId: string;
  targetId?: string;
  params: Record<string, unknown>;
  idempotencyKey?: string;
  approvalId: string;
  savedRequestPath?: string;
  saveRequestError?: string;
  hint: string;
}

export interface CliPendingApprovalOutput {
  ok: false;
  status: 'pending_approval';
  exitCode: 10;
  command: string;
  operationId: string;
  decision: 'require_approval';
  outcome: 'pending_approval';
  deduplicated?: boolean;
  auditId: string;
  idempotencyKey?: string;
  approval: OperationApprovalTicket;
  resume: CliResumeInfo;
}

export interface CliErrorOutput {
  ok: false;
  status: 'error';
  exitCode: ExitCode;
  command: string;
  operationId?: string;
  code: string;
  message: string;
  httpStatus?: number;
  auditId?: string;
  hint?: string;
}

export type CliOutput<T = unknown> =
  | CliSuccessOutput<T>
  | CliPendingApprovalOutput
  | CliErrorOutput;

export interface PendingRequestReceipt {
  kind?: 'quest-cli-pending-receipt';
  version: 1;
  operationId: string;
  targetId?: string;
  params: Record<string, unknown>;
  idempotencyKey?: string;
  approvalId?: string;
  createdAt: string;
}

export interface CliRuntimeIO {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin: NodeJS.ReadableStream;
  stdout: { write: (chunk: string) => unknown };
  stderr: { write: (chunk: string) => unknown };
  fetchImpl?: typeof fetch;
}
