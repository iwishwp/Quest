import { createHash } from 'node:crypto';
import type {
  BrokerAuditEvent,
  ChangeFacts,
  ChangeRef,
  GitHubMergeIdentityMode,
  WriteOperation,
} from './types.js';

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
];

export function containsSecretMaterial(text: string): boolean {
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return true;
  }
  return false;
}

export function redactSensitiveText(text: string): string {
  let sanitized = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    sanitized = sanitized.replace(pattern, '[REDACTED]');
  }
  return sanitized;
}

export function sanitizeAuditEvent(event: BrokerAuditEvent): BrokerAuditEvent {
  return Object.freeze({
    ...event,
    reasonCode: redactSensitiveText(event.reasonCode),
    sessionId: event.sessionId ? redactSensitiveText(event.sessionId) : undefined,
    projectId: event.projectId ? redactSensitiveText(event.projectId) : undefined,
    taskId: event.taskId ? redactSensitiveText(event.taskId) : undefined,
    repository: event.repository ? redactSensitiveText(event.repository) : undefined,
    executorProfileId: event.executorProfileId ? redactSensitiveText(event.executorProfileId) : undefined,
    bindingRefId: event.bindingRefId ? redactSensitiveText(event.bindingRefId) : undefined,
    grantId: event.grantId ? redactSensitiveText(event.grantId) : undefined,
  });
}

export function hashReviewedContent(
  input: Pick<ChangeFacts, 'title' | 'review' | 'impact' | 'independentReview'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify([
      input.title,
      input.review,
      input.impact,
      input.independentReview,
    ]))
    .digest('hex');
}

export function buildGrantScopeKey(input: {
  readonly taskId: string;
  readonly provider: ChangeRef['provider'];
  readonly origin: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly operation: WriteOperation;
  readonly mergeIdentityMode?: GitHubMergeIdentityMode;
  readonly mergePolicyRevision?: number;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([
      input.taskId,
      input.provider,
      input.origin,
      input.repositoryId,
      input.number,
      input.baseRef,
      input.baseSha,
      input.headSha,
      input.operation,
      input.mergeIdentityMode ?? 'agent_profile',
      input.mergePolicyRevision ?? 0,
    ]))
    .digest('hex');
}
