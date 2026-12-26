import { randomUUID } from 'node:crypto';
import type {
  CallerIdentity,
  ExecuteOperationResponse,
  OperationApprovalTicket,
  OperationAuditRecord,
  OperationDecision,
  OperationDefinition,
  OperationId,
} from '@quest/protocol';
import type { QuestStore } from '../store.js';
import {
  canonicalizeForHash,
  computeOperationFingerprint,
  evaluateOperationPolicy,
  getOperationDefinition,
  redactParamsForAudit,
  sanitizeOperationApprovalTicket,
} from './registry.js';

export class OperationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly auditId?: string,
  ) {
    super(message);
  }
}

export interface OperationExecutionRequest {
  caller: CallerIdentity;
  operationId: OperationId;
  targetId?: string;
  params?: Record<string, unknown>;
  idempotencyKey?: string;
  approvalId?: string;
  secretsToRedact?: string[];
  /** Internal only. Commit the approval and its originating record together. */
  persistApproval?: (insert: () => OperationApprovalTicket) => OperationApprovalTicket;
}

export interface ApprovalBindingResult {
  binding: Record<string, unknown>;
  summary?: Record<string, unknown>;
  mismatchCode?: string;
  mismatchMessage?: string;
}

export type ApprovalBindingResolver = (ctx: {
  caller: CallerIdentity;
  targetId?: string;
  params: Record<string, unknown>;
}) => Promise<ApprovalBindingResult> | ApprovalBindingResult;

export type OperationHandler<T = unknown> = (ctx: {
  caller: CallerIdentity;
  targetId?: string;
  params: Record<string, unknown>;
  idempotencyKey?: string;
  approvedBinding?: Record<string, unknown>;
}) => Promise<T> | T;

const ACTIVE_ENGINE_INSTANCES = new Set<string>();

function isOsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // Only ESRCH proves the process is gone; treat EPERM and any unknown error conservatively as alive.
    return code !== 'ESRCH';
  }
}

export class QuestOperationEngine {
  private readonly instanceId = randomUUID();
  private readonly handlers = new Map<OperationId, OperationHandler>();
  private readonly approvalBindingResolvers = new Map<OperationId, ApprovalBindingResolver>();
  private readonly inFlight = new Map<
    string,
    { fingerprint: string; approvalId?: string; decision: OperationDecision; promise: Promise<unknown> }
  >();
  private readonly inFlightApprovals = new Map<
    string,
    { fingerprint: string; promise: Promise<{ ticket: OperationApprovalTicket }> }
  >();
  private activeExecutions = 0;
  private disposed = false;
  private readonly now: () => number;
  private readonly onApprovalChanged?: (ticket: OperationApprovalTicket) => void;

  constructor(
    private readonly store: QuestStore,
    opts?: {
      recoverOnInit?: boolean;
      now?: () => number;
      onApprovalChanged?: (ticket: OperationApprovalTicket) => void;
    },
  ) {
    this.now = opts?.now ?? (() => Date.now());
    this.onApprovalChanged = opts?.onApprovalChanged;
    ACTIVE_ENGINE_INSTANCES.add(this.instanceId);
    if (opts?.recoverOnInit !== false) {
      this.recoverInterruptedApprovals();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.activeExecutions === 0) {
      ACTIVE_ENGINE_INSTANCES.delete(this.instanceId);
    }
  }

  recoverInterruptedApprovals(): number {
    const recovered = this.store.recoverInterruptedOperationApprovalTickets(({ pid, instanceId }) => {
      if (pid === null) return false;
      if (pid === process.pid) {
        return Boolean(instanceId && ACTIVE_ENGINE_INSTANCES.has(instanceId));
      }
      return isOsProcessAlive(pid);
    });
    for (const ticket of recovered) {
      this.onApprovalChanged?.(ticket);
    }
    return recovered.length;
  }

  expireStaleApprovals(): OperationApprovalTicket[] {
    const expired = this.store.expireStaleOperationApprovals(this.now());
    for (const ticket of expired) {
      this.onApprovalChanged?.(ticket);
    }
    return expired;
  }

  registerHandler<T>(
    operationId: OperationId,
    handler: OperationHandler<T>,
    opts?: { resolveApprovalBinding?: ApprovalBindingResolver },
  ): void {
    this.handlers.set(operationId, handler as OperationHandler);
    if (opts?.resolveApprovalBinding) {
      this.approvalBindingResolvers.set(operationId, opts.resolveApprovalBinding);
    }
  }

  private recordAudit(record: Omit<OperationAuditRecord, 'id' | 'ts'>): OperationAuditRecord {
    const full: OperationAuditRecord = {
      id: `aud-${randomUUID().slice(0, 10)}`,
      ts: this.now(),
      ...record,
    };
    this.store.appendOperationAudit(full);
    return full;
  }

  /**
   * Records a standalone redacted audit entry for operations executed via legacy
   * specialized routes (e.g., M3.2/M3.3 channel message routes or GitLab config).
   */
  auditExternalExecution(input: {
    caller: CallerIdentity;
    operationId: OperationId;
    targetId?: string;
    decision: 'allow' | 'require_approval' | 'deny';
    outcome: OperationAuditRecord['outcome'];
    reasonCode?: string;
    approvalId?: string;
    idempotencyKey?: string;
    params?: Record<string, unknown>;
    secretsToRedact?: string[];
  }): OperationAuditRecord {
    const def = getOperationDefinition(input.operationId);
    const paramsSummary = redactParamsForAudit(
      input.params,
      def?.sensitiveFields ?? [],
      input.secretsToRedact ?? [],
    );
    return this.recordAudit({
      operationId: input.operationId,
      actorKind: input.caller.kind,
      actorId: input.caller.principalId,
      entry: input.caller.entry,
      scopeKind: def?.scopeKind ?? input.caller.scope.kind,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      decision: input.decision,
      outcome: input.outcome,
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(paramsSummary ? { paramsSummary } : {}),
    });
  }

  async execute<T = unknown>(req: OperationExecutionRequest): Promise<ExecuteOperationResponse<T>> {
    const def: OperationDefinition | undefined = getOperationDefinition(req.operationId);
    if (!def) {
      throw new OperationError(404, 'unknown_operation', `unknown_operation: ${String(req.operationId)}`);
    }

    const params = req.params ?? {};
    const targetId = req.targetId?.trim() || undefined;
    const idempotencyKey = req.idempotencyKey?.trim() || undefined;
    const paramsSummary = redactParamsForAudit(
      params,
      def.sensitiveFields ?? [],
      req.secretsToRedact ?? [],
    );

    // 1. Policy decision (identity, scope, explicit grant, isolation boundary)
    const targetProjectId =
      def.scopeKind === 'task' && targetId
        ? this.store.getTask(targetId)?.projectId
        : def.id === 'task.list' && req.caller.scope.kind === 'task' && req.caller.scope.taskId
          ? this.store.getTask(req.caller.scope.taskId)?.projectId
          : undefined;
    const requestedProjectId =
      (def.id === 'task.assign_project' || def.id === 'task.list' || def.id === 'task.create') &&
      typeof params.projectId === 'string' &&
      params.projectId.trim()
        ? params.projectId.trim()
        : def.id === 'task.list' && params.projectId === null
          ? '__unassigned__'
          : undefined;
    const policy = evaluateOperationPolicy({
      caller: req.caller,
      definition: def,
      targetId,
      targetProjectId,
      requestedProjectId,
    });

    if (policy.decision === 'deny') {
      const audit = this.recordAudit({
        operationId: def.id,
        actorKind: req.caller.kind,
        actorId: req.caller.principalId,
        entry: req.caller.entry,
        scopeKind: def.scopeKind,
        ...(targetId ? { targetId } : {}),
        decision: 'deny',
        outcome: 'denied',
        reasonCode: policy.reasonCode ?? 'permission_denied',
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(paramsSummary ? { paramsSummary } : {}),
      });
      throw new OperationError(
        403,
        policy.reasonCode ?? 'permission_denied',
        `${policy.reasonCode ?? 'permission_denied'}: 无权执行操作 ${def.id}`,
        audit.id,
      );
    }

    // 2. Idempotency requirement & fingerprint computation
    if (def.requiresIdempotency && !idempotencyKey) {
      const audit = this.recordAudit({
        operationId: def.id,
        actorKind: req.caller.kind,
        actorId: req.caller.principalId,
        entry: req.caller.entry,
        scopeKind: def.scopeKind,
        ...(targetId ? { targetId } : {}),
        decision: policy.decision,
        outcome: 'failed',
        reasonCode: 'idempotency_key_required',
        ...(paramsSummary ? { paramsSummary } : {}),
      });
      throw new OperationError(
        400,
        'idempotency_key_required',
        `idempotency_key_required: 有副作用操作 ${def.id} 必须提供 idempotencyKey`,
        audit.id,
      );
    }

    const fingerprint = computeOperationFingerprint({
      actorId: req.caller.principalId,
      operationId: def.id,
      targetId,
      params,
    });

    const scopedIdemKey = idempotencyKey
      ? `op:${req.caller.principalId}:${def.id}:${targetId ?? '_'}:${idempotencyKey}`
      : undefined;

    if (scopedIdemKey) {
      const presentedApprovalId = req.approvalId?.trim() || undefined;
      const cached = this.store.getIdempotentEntry<T>(scopedIdemKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          const audit = this.recordAudit({
            operationId: def.id,
            actorKind: req.caller.kind,
            actorId: req.caller.principalId,
            entry: req.caller.entry,
            scopeKind: def.scopeKind,
            ...(targetId ? { targetId } : {}),
            decision: 'deny',
            outcome: 'denied',
            reasonCode: 'idempotency_conflict',
            idempotencyKey,
            ...(paramsSummary ? { paramsSummary } : {}),
          });
          throw new OperationError(
            409,
            'idempotency_conflict',
            'idempotency_conflict: 相同 idempotencyKey 已被不同目标或参数的请求占用',
            audit.id,
          );
        }
        const boundTicket = this.store.getOperationApprovalByIdempotencyKey(scopedIdemKey);
        if (presentedApprovalId) {
          if (
            (boundTicket && presentedApprovalId !== boundTicket.id) ||
            (!boundTicket && policy.decision === 'require_approval')
          ) {
            const audit = this.recordAudit({
              operationId: def.id,
              actorKind: req.caller.kind,
              actorId: req.caller.principalId,
              entry: req.caller.entry,
              scopeKind: def.scopeKind,
              ...(targetId ? { targetId } : {}),
              decision: 'deny',
              outcome: 'denied',
              reasonCode: 'idempotency_conflict',
              approvalId: presentedApprovalId,
              idempotencyKey,
              ...(paramsSummary ? { paramsSummary } : {}),
            });
            throw new OperationError(
              409,
              'idempotency_conflict',
              'idempotency_conflict: 相同 idempotencyKey 已绑定其他审批票据',
              audit.id,
            );
          }
        }
        const verifiedApprovalId = boundTicket?.id;
        const effectiveDecision: OperationDecision = verifiedApprovalId ? 'allow' : policy.decision;
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: effectiveDecision,
          outcome: 'deduplicated',
          ...(verifiedApprovalId ? { approvalId: verifiedApprovalId } : {}),
          idempotencyKey,
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        return {
          operationId: def.id,
          decision: effectiveDecision,
          outcome: 'deduplicated',
          result: cached.response,
          deduplicated: true,
          auditId: audit.id,
        };
      }

      const active = this.inFlight.get(scopedIdemKey);
      if (active) {
        if (
          active.fingerprint !== fingerprint ||
          (presentedApprovalId &&
            ((active.approvalId && active.approvalId !== presentedApprovalId) ||
              (!active.approvalId && policy.decision === 'require_approval')))
        ) {
          const audit = this.recordAudit({
            operationId: def.id,
            actorKind: req.caller.kind,
            actorId: req.caller.principalId,
            entry: req.caller.entry,
            scopeKind: def.scopeKind,
            ...(targetId ? { targetId } : {}),
            decision: 'deny',
            outcome: 'denied',
            reasonCode: 'idempotency_conflict',
            ...(presentedApprovalId ? { approvalId: presentedApprovalId } : {}),
            idempotencyKey,
            ...(paramsSummary ? { paramsSummary } : {}),
          });
          throw new OperationError(
            409,
            'idempotency_conflict',
            'idempotency_conflict: 相同 idempotencyKey 正在被不同请求使用',
            audit.id,
          );
        }
        const resolved = (await active.promise) as T;
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: active.decision,
          outcome: 'deduplicated',
          ...(active.approvalId ? { approvalId: active.approvalId } : {}),
          idempotencyKey,
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        return {
          operationId: def.id,
          decision: active.decision,
          outcome: 'deduplicated',
          result: resolved,
          deduplicated: true,
          auditId: audit.id,
        };
      }
    }

    // 3. Approval gate handling (ADR 0007 + docs/specs/operation-approval.md)
    let pendingApprovedTicket: OperationApprovalTicket | undefined;
    let persistedBinding: Record<string, unknown> | undefined;
    const bindingResolver = this.approvalBindingResolvers.get(def.id);
    if (policy.decision === 'require_approval') {
      this.expireStaleApprovals();
      const approvalId = req.approvalId?.trim();

      // M2: Persistently bind (actor, operation, target, params, idempotencyKey) from the very first approval request.
      const boundTicket = scopedIdemKey
        ? this.store.getOperationApprovalByIdempotencyKey(scopedIdemKey)
        : undefined;

      if (boundTicket) {
        if (approvalId && approvalId !== boundTicket.id) {
          const audit = this.recordAudit({
            operationId: def.id,
            actorKind: req.caller.kind,
            actorId: req.caller.principalId,
            entry: req.caller.entry,
            scopeKind: def.scopeKind,
            ...(targetId ? { targetId } : {}),
            decision: 'deny',
            outcome: 'denied',
            reasonCode: 'idempotency_conflict',
            approvalId,
            idempotencyKey,
            ...(paramsSummary ? { paramsSummary } : {}),
          });
          throw new OperationError(
            409,
            'idempotency_conflict',
            'idempotency_conflict: 相同 idempotencyKey 已绑定其他审批票据',
            audit.id,
          );
        }
        if (boundTicket.paramsFingerprint !== fingerprint) {
          const isExplicitTicketMismatch = Boolean(approvalId && approvalId === boundTicket.id);
          const reasonCode = isExplicitTicketMismatch
            ? 'approval_params_mismatch'
            : 'idempotency_conflict';
          const audit = this.recordAudit({
            operationId: def.id,
            actorKind: req.caller.kind,
            actorId: req.caller.principalId,
            entry: req.caller.entry,
            scopeKind: def.scopeKind,
            ...(targetId ? { targetId } : {}),
            decision: 'deny',
            outcome: 'denied',
            reasonCode,
            approvalId: boundTicket.id,
            idempotencyKey,
            ...(paramsSummary ? { paramsSummary } : {}),
          });
          throw new OperationError(
            409,
            reasonCode,
            isExplicitTicketMismatch
              ? 'approval_params_mismatch: 操作参数已变更，原批准已失效，请重新申请审批'
              : 'idempotency_conflict: 相同 idempotencyKey 已绑定不同参数的审批申请',
            audit.id,
          );
        }
      }

      if (!approvalId) {
        if (scopedIdemKey) {
          const activeApproval = this.inFlightApprovals.get(scopedIdemKey);
          if (activeApproval) {
            if (activeApproval.fingerprint !== fingerprint) {
              const audit = this.recordAudit({
                operationId: def.id,
                actorKind: req.caller.kind,
                actorId: req.caller.principalId,
                entry: req.caller.entry,
                scopeKind: def.scopeKind,
                ...(targetId ? { targetId } : {}),
                decision: 'deny',
                outcome: 'denied',
                reasonCode: 'idempotency_conflict',
                idempotencyKey,
                ...(paramsSummary ? { paramsSummary } : {}),
              });
              throw new OperationError(
                409,
                'idempotency_conflict',
                'idempotency_conflict: 相同 idempotencyKey 正在被不同参数的审批申请使用',
                audit.id,
              );
            }
            const { ticket: sharedTicket } = await activeApproval.promise;
            const audit = this.recordAudit({
              operationId: def.id,
              actorKind: req.caller.kind,
              actorId: req.caller.principalId,
              entry: req.caller.entry,
              scopeKind: def.scopeKind,
              ...(targetId ? { targetId } : {}),
              decision: 'require_approval',
              outcome: 'pending_approval',
              reasonCode:
                sharedTicket.status === 'approved'
                  ? 'approval_already_approved'
                  : 'approval_still_pending',
              approvalId: sharedTicket.id,
              idempotencyKey,
              ...(sharedTicket.paramsSummary
                ? { paramsSummary: sharedTicket.paramsSummary }
                : paramsSummary
                  ? { paramsSummary }
                  : {}),
            });
            return {
              operationId: def.id,
              decision: 'require_approval',
              outcome: 'pending_approval',
              approval: sanitizeOperationApprovalTicket(sharedTicket, req.secretsToRedact),
              deduplicated: true,
              auditId: audit.id,
            };
          }
        }

        if (boundTicket) {
          if (boundTicket.status === 'pending' || boundTicket.status === 'approved') {
            const audit = this.recordAudit({
              operationId: def.id,
              actorKind: req.caller.kind,
              actorId: req.caller.principalId,
              entry: req.caller.entry,
              scopeKind: def.scopeKind,
              ...(targetId ? { targetId } : {}),
              decision: 'require_approval',
              outcome: 'pending_approval',
              reasonCode:
                boundTicket.status === 'approved'
                  ? 'approval_already_approved'
                  : 'approval_still_pending',
              approvalId: boundTicket.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
              ...(paramsSummary ? { paramsSummary } : {}),
            });
            return {
              operationId: def.id,
              decision: 'require_approval',
              outcome: 'pending_approval',
              approval: sanitizeOperationApprovalTicket(boundTicket, req.secretsToRedact),
              deduplicated: true,
              auditId: audit.id,
            };
          }
          const reasonCode =
            boundTicket.status === 'rejected'
              ? 'approval_rejected'
              : boundTicket.status === 'revoked'
                ? 'approval_revoked'
                : boundTicket.status === 'expired'
                  ? 'approval_expired'
                  : boundTicket.status === 'failed'
                    ? 'approval_execution_failed'
                    : 'approval_outcome_unknown';
          const audit = this.recordAudit({
            operationId: def.id,
            actorKind: req.caller.kind,
            actorId: req.caller.principalId,
            entry: req.caller.entry,
            scopeKind: def.scopeKind,
            ...(targetId ? { targetId } : {}),
            decision: 'deny',
            outcome: 'denied',
            reasonCode,
            approvalId: boundTicket.id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...(paramsSummary ? { paramsSummary } : {}),
          });
          throw new OperationError(
            409,
            reasonCode,
            `${reasonCode}: 原审批请求状态为 ${boundTicket.status}，不会重复创建新审批`,
            audit.id,
          );
        }

        const createOrReuseTicket = async (): Promise<{
          ticket: OperationApprovalTicket;
          ticketSummary?: Record<string, unknown>;
          deduplicated: boolean;
        }> => {
          const existingPending = !scopedIdemKey
            ? this.store.findPendingApprovalByFingerprint(
                req.caller.principalId,
                def.id,
                fingerprint,
              )
            : undefined;
          if (existingPending) {
            return {
              ticket: existingPending,
              ticketSummary: existingPending.paramsSummary ?? paramsSummary,
              deduplicated: true,
            };
          }

          let resolvedBinding: ApprovalBindingResult | undefined;
          let ticketSummary = paramsSummary;
          if (bindingResolver) {
            resolvedBinding = await bindingResolver({
              caller: req.caller,
              targetId,
              params,
            });
            if (resolvedBinding.summary) {
              const redactedSummary = redactParamsForAudit(
                resolvedBinding.summary,
                def.sensitiveFields ?? [],
                req.secretsToRedact ?? [],
              );
              ticketSummary = {
                ...(paramsSummary ?? {}),
                ...(redactedSummary ?? {}),
              };
            }
          }

          // Re-check persisted binding after async resolver before inserting to prevent duplicate rows.
          if (scopedIdemKey) {
            const raced = this.store.getOperationApprovalByIdempotencyKey(scopedIdemKey);
            if (raced) {
              if (raced.paramsFingerprint !== fingerprint) {
                throw new OperationError(
                  409,
                  'idempotency_conflict',
                  'idempotency_conflict: 相同 idempotencyKey 已绑定不同参数的审批申请',
                );
              }
              return {
                ticket: raced,
                ticketSummary: raced.paramsSummary ?? ticketSummary,
                deduplicated: true,
              };
            }
          }

          const insert = () => this.store.createOperationApproval({
            operationId: def.id,
            requesterKind: req.caller.kind,
            requesterId: req.caller.principalId,
            requesterName: req.caller.displayName,
            scopeKind: def.scopeKind,
            ...(targetId ? { targetId } : {}),
            paramsFingerprint: fingerprint,
            ...(ticketSummary ? { paramsSummary: ticketSummary } : {}),
            ...(resolvedBinding ? { binding: resolvedBinding.binding } : {}),
            ...(scopedIdemKey ? { scopedIdempotencyKey: scopedIdemKey } : {}),
          });
          const created = req.persistApproval ? req.persistApproval(insert) : insert();
          this.onApprovalChanged?.(created);
          return { ticket: created, ticketSummary, deduplicated: false };
        };

        let createdResult: {
          ticket: OperationApprovalTicket;
          ticketSummary?: Record<string, unknown>;
          deduplicated: boolean;
        };
        if (scopedIdemKey) {
          const pendingPromise = createOrReuseTicket();
          this.inFlightApprovals.set(scopedIdemKey, {
            fingerprint,
            promise: pendingPromise,
          });
          try {
            createdResult = await pendingPromise;
          } finally {
            this.inFlightApprovals.delete(scopedIdemKey);
          }
        } else {
          createdResult = await createOrReuseTicket();
        }

        const { ticket, ticketSummary, deduplicated } = createdResult;
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'require_approval',
          outcome: 'pending_approval',
          reasonCode: deduplicated ? 'approval_still_pending' : 'human_approval_required',
          approvalId: ticket.id,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(ticketSummary ? { paramsSummary: ticketSummary } : {}),
        });
        return {
          operationId: def.id,
          decision: 'require_approval',
          outcome: 'pending_approval',
          approval: sanitizeOperationApprovalTicket(ticket, req.secretsToRedact),
          ...(deduplicated ? { deduplicated: true } : {}),
          auditId: audit.id,
        };
      }

      if (scopedIdemKey && this.inFlightApprovals.has(scopedIdemKey)) {
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'deny',
          outcome: 'denied',
          reasonCode: 'idempotency_conflict',
          approvalId,
          idempotencyKey,
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        throw new OperationError(
          409,
          'idempotency_conflict',
          'idempotency_conflict: 相同 idempotencyKey 的审批申请正在创建中',
          audit.id,
        );
      }

      const ticket = this.store.getOperationApproval(approvalId);
      if (!ticket) {
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'deny',
          outcome: 'denied',
          reasonCode: 'approval_not_found',
          approvalId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        throw new OperationError(404, 'approval_not_found', 'approval_not_found: 审批记录不存在', audit.id);
      }

      if (
        ticket.requesterId !== req.caller.principalId ||
        ticket.operationId !== def.id ||
        (ticket.targetId ?? undefined) !== targetId
      ) {
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'deny',
          outcome: 'denied',
          reasonCode: 'approval_binding_mismatch',
          approvalId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        throw new OperationError(
          403,
          'approval_binding_mismatch',
          'approval_binding_mismatch: 审批与当前申请身份、操作或目标不匹配',
          audit.id,
        );
      }

      if (ticket.paramsFingerprint !== fingerprint) {
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'deny',
          outcome: 'denied',
          reasonCode: 'approval_params_mismatch',
          approvalId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        throw new OperationError(
          409,
          'approval_params_mismatch',
          'approval_params_mismatch: 操作参数已变更，原批准已失效，请重新申请审批',
          audit.id,
        );
      }

      if (ticket.status === 'pending') {
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'require_approval',
          outcome: 'pending_approval',
          reasonCode: 'approval_still_pending',
          approvalId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        return {
          operationId: def.id,
          decision: 'require_approval',
          outcome: 'pending_approval',
          approval: sanitizeOperationApprovalTicket(ticket, req.secretsToRedact),
          auditId: audit.id,
        };
      }

      if (ticket.status !== 'approved') {
        const reasonCode =
          ticket.status === 'revoked'
            ? 'approval_revoked'
            : ticket.status === 'expired'
              ? 'approval_expired'
              : ticket.status === 'interrupted'
                ? 'approval_execution_interrupted'
                : ticket.status === 'executing' ||
                    ticket.status === 'succeeded' ||
                    ticket.status === 'consumed'
                  ? 'approval_already_consumed'
                  : ticket.status === 'failed'
                    ? 'approval_execution_failed'
                    : 'approval_rejected';
        const errorMessage =
          ticket.status === 'revoked'
            ? 'approval_revoked: 审批已被人类撤销，无法放行，请使用新请求重新申请'
            : ticket.status === 'expired'
              ? 'approval_expired: 审批已超过 24 小时有效期且未开始执行，请使用新请求重新申请'
              : `${reasonCode}: 审批状态为 ${ticket.status}，无法放行`;
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'deny',
          outcome: 'denied',
          reasonCode,
          approvalId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        throw new OperationError(409, reasonCode, errorMessage, audit.id);
      }

      // M2a: Reverse-check persisted scoped_idempotency_key before consuming the approved ticket so
      // submitting an approved ticket with a different/unused idempotencyKey is rejected cleanly
      // without consuming the ticket or breaking retries with the original key.
      const ticketScopedKey = this.store.getOperationApprovalScopedIdempotencyKey(ticket.id);
      if (ticketScopedKey && ticketScopedKey !== scopedIdemKey) {
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: 'deny',
          outcome: 'denied',
          reasonCode: 'idempotency_conflict',
          approvalId: ticket.id,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        throw new OperationError(
          409,
          'idempotency_conflict',
          'idempotency_conflict: 审批票据已绑定原幂等键，必须使用原 idempotencyKey 执行',
          audit.id,
        );
      }

      // All synchronous ticket/param/target/idempotency checks passed.
      // Defer async bindingResolver + consume + handler into the single inFlight execution
      // registered synchronously below so concurrent identical approved retries coalesce
      // instead of racing on consumeOperationApproval.
      pendingApprovedTicket = ticket;
      persistedBinding = this.store.getOperationApprovalBinding(ticket.id);
    }

    // 4. Execute shared business handler (M3: wrap both sync and async throws inside try/catch)
    const handler = this.handlers.get(def.id);
    if (!handler) {
      const audit = this.recordAudit({
        operationId: def.id,
        actorKind: req.caller.kind,
        actorId: req.caller.principalId,
        entry: req.caller.entry,
        scopeKind: def.scopeKind,
        ...(targetId ? { targetId } : {}),
        decision: pendingApprovedTicket ? 'allow' : policy.decision,
        outcome: 'failed',
        reasonCode: 'operation_not_wired',
        ...(pendingApprovedTicket ? { approvalId: pendingApprovedTicket.id } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(paramsSummary ? { paramsSummary } : {}),
      });
      throw new OperationError(
        501,
        'operation_not_wired',
        `operation_not_wired: 操作 ${def.id} 尚未绑定执行器`,
        audit.id,
      );
    }

    let approvedTicket: OperationApprovalTicket | undefined;
    let bindingDeniedAuditRecorded = false;

    const runExecution = async (): Promise<T> => {
      if (pendingApprovedTicket) {
        if (persistedBinding && bindingResolver) {
          let currentBinding: ApprovalBindingResult;
          try {
            currentBinding = await bindingResolver({
              caller: req.caller,
              targetId,
              params,
            });
          } catch (err) {
            const reasonCode =
              err instanceof OperationError ? err.code : 'approval_target_changed';
            const audit = this.recordAudit({
              operationId: def.id,
              actorKind: req.caller.kind,
              actorId: req.caller.principalId,
              entry: req.caller.entry,
              scopeKind: def.scopeKind,
              ...(targetId ? { targetId } : {}),
              decision: 'deny',
              outcome: 'denied',
              reasonCode,
              approvalId: pendingApprovedTicket.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
              ...(paramsSummary ? { paramsSummary } : {}),
            });
            bindingDeniedAuditRecorded = true;
            if (err instanceof OperationError) {
              throw new OperationError(err.status, err.code, err.message, audit.id);
            }
            throw err;
          }
          if (canonicalizeForHash(currentBinding.binding) !== canonicalizeForHash(persistedBinding)) {
            const reasonCode = currentBinding.mismatchCode ?? 'approval_target_changed';
            const message =
              currentBinding.mismatchMessage ??
              'approval_target_changed: 操作目标或实例已发生变化，原批准已失效，请重新申请审批';
            const audit = this.recordAudit({
              operationId: def.id,
              actorKind: req.caller.kind,
              actorId: req.caller.principalId,
              entry: req.caller.entry,
              scopeKind: def.scopeKind,
              ...(targetId ? { targetId } : {}),
              decision: 'deny',
              outcome: 'denied',
              reasonCode,
              approvalId: pendingApprovedTicket.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
              ...(paramsSummary ? { paramsSummary } : {}),
            });
            bindingDeniedAuditRecorded = true;
            throw new OperationError(409, reasonCode, message, audit.id);
          }
        }

        // Atomically claim the approved ticket with this executor's OS PID, instance ID, and current clock
        // so concurrent revocations, expirations, and retries are strictly mutually exclusive.
        const claimed = this.store.claimOperationApproval(
          pendingApprovedTicket.id,
          {
            pid: process.pid,
            instanceId: this.instanceId,
          },
          this.now(),
        );
        if (!claimed.ok) {
          if (claimed.newlyExpired && claimed.ticket) {
            this.onApprovalChanged?.(claimed.ticket);
          }
          const reasonCode =
            claimed.reason === 'expired'
              ? 'approval_expired'
              : claimed.reason === 'revoked'
                ? 'approval_revoked'
                : claimed.reason === 'interrupted'
                  ? 'approval_execution_interrupted'
                  : claimed.reason === 'failed'
                    ? 'approval_execution_failed'
                    : claimed.reason === 'rejected'
                      ? 'approval_rejected'
                      : 'approval_already_consumed';
          const message =
            claimed.reason === 'expired'
              ? 'approval_expired: 审批已超过 24 小时有效期且未开始执行，请使用新请求重新申请'
              : claimed.reason === 'revoked'
                ? 'approval_revoked: 审批已被人类撤销，无法放行，请使用新请求重新申请'
                : 'approval_already_consumed: 该批准已被执行';
          const audit = this.recordAudit({
            operationId: def.id,
            actorKind: req.caller.kind,
            actorId: req.caller.principalId,
            entry: req.caller.entry,
            scopeKind: def.scopeKind,
            ...(targetId ? { targetId } : {}),
            decision: 'deny',
            outcome: 'denied',
            reasonCode,
            approvalId: pendingApprovedTicket.id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...(paramsSummary ? { paramsSummary } : {}),
          });
          bindingDeniedAuditRecorded = true;
          throw new OperationError(409, reasonCode, message, audit.id);
        }
        approvedTicket = claimed.ticket;
        this.onApprovalChanged?.(claimed.ticket);
      }

      return (await handler({
        caller: req.caller,
        targetId,
        params,
        idempotencyKey,
        ...(persistedBinding ? { approvedBinding: persistedBinding } : {}),
      })) as T;
    };

    const execPromise = runExecution();

    if (scopedIdemKey) {
      this.inFlight.set(scopedIdemKey, {
        fingerprint,
        ...(pendingApprovedTicket ? { approvalId: pendingApprovedTicket.id } : {}),
        decision: pendingApprovedTicket ? 'allow' : policy.decision,
        promise: execPromise,
      });
    }

    this.activeExecutions += 1;
    try {
      const result = await execPromise;
      if (approvedTicket) {
        const succeeded = this.store.markOperationApprovalSucceeded(approvedTicket.id);
        if (succeeded) {
          approvedTicket = succeeded;
          this.onApprovalChanged?.(succeeded);
        }
      }
      if (scopedIdemKey) {
        this.store.saveIdempotent(scopedIdemKey, result, fingerprint);
      }
      const audit = this.recordAudit({
        operationId: def.id,
        actorKind: req.caller.kind,
        actorId: req.caller.principalId,
        entry: req.caller.entry,
        scopeKind: def.scopeKind,
        ...(targetId ? { targetId } : {}),
        decision: approvedTicket ? 'allow' : policy.decision,
        outcome: 'succeeded',
        ...(approvedTicket ? { approvalId: approvedTicket.id } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(paramsSummary ? { paramsSummary } : {}),
      });
      return {
        operationId: def.id,
        decision: approvedTicket ? 'allow' : policy.decision,
        outcome: 'succeeded',
        result,
        ...(approvedTicket
          ? { approval: sanitizeOperationApprovalTicket(approvedTicket, req.secretsToRedact) }
          : {}),
        auditId: audit.id,
      };
    } catch (err) {
      if (!bindingDeniedAuditRecorded) {
        const reasonCode =
          err instanceof OperationError ? err.code : 'execution_failed';
        if (approvedTicket) {
          const failed = this.store.markOperationApprovalFailed(approvedTicket.id, reasonCode);
          if (failed) {
            this.onApprovalChanged?.(failed);
          }
        }
        const audit = this.recordAudit({
          operationId: def.id,
          actorKind: req.caller.kind,
          actorId: req.caller.principalId,
          entry: req.caller.entry,
          scopeKind: def.scopeKind,
          ...(targetId ? { targetId } : {}),
          decision: approvedTicket ? 'allow' : policy.decision,
          outcome: 'failed',
          reasonCode,
          ...(approvedTicket ? { approvalId: approvedTicket.id } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(paramsSummary ? { paramsSummary } : {}),
        });
        if (err instanceof OperationError && !err.auditId) {
          throw new OperationError(err.status, err.code, err.message, audit.id);
        }
      }
      throw err;
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      if (this.disposed && this.activeExecutions === 0) {
        ACTIVE_ENGINE_INSTANCES.delete(this.instanceId);
      }
      if (scopedIdemKey) {
        this.inFlight.delete(scopedIdemKey);
      }
    }
  }
}
