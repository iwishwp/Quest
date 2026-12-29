import { ChangeWriteRejected } from '../change-flow/contracts.js';
import type { Binding, ChangeFacts, Request, Transport, Version } from './types.js';

export class ProviderError extends Error {}

export function requireFact(value: unknown, reason = '平台信息不完整，请刷新核实'): asserts value {
  if (!value) throw new ProviderError(reason);
}

export function record(value: unknown): Record<string, unknown> {
  requireFact(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function string(value: unknown): string {
  requireFact(typeof value === 'string' && value.trim());
  return value;
}

export function sha(value: unknown): string {
  const result = string(value);
  requireFact(/^[0-9a-f]{40}$/.test(result) && !/^0+$/.test(result));
  return result;
}

export function timestamp(value: unknown): number {
  const date = string(value);
  requireFact(/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(date) && Date.parse(date) > 0);
  return Date.parse(date);
}

export function sameVersion(a: Version, b: Version): boolean {
  return a.provider === b.provider && a.repository === b.repository && a.number === b.number
    && a.baseRef === b.baseRef && a.baseSha === b.baseSha && a.headSha === b.headSha;
}

export async function request(send: Transport, url: string, method: Request['method'] = 'GET',
  body?: Request['body'], write = false): Promise<unknown> {
  let response;
  try {
    response = await send({ url, method, body, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    if (write && error instanceof ChangeWriteRejected) throw new ChangeWriteRejected('写入授权已失效');
    throw new ProviderError('平台结果未确认，请先刷新核实');
  }
  let status;
  try {
    if (response.redirected === false && (response.status === 200 || response.status === 201)) {
      return await response.json();
    }
    status = response.status;
  } catch {
    // Neither transport errors nor platform error bodies are safe for display.
  }
  if (status === 401 || status === 403) throw new ProviderError('请在受信凭据服务重新认证并核对仓库权限');
  if (status === 409) throw new ProviderError('变更版本冲突，请刷新并重新审查');
  throw new ProviderError('平台结果未确认，请先刷新核实');
}

export function writeRequest(send: Transport, url: string, method: 'POST' | 'PUT', body: Record<string, unknown>) {
  return request(send, url, method, body, true);
}

export type Snapshot = Omit<ChangeFacts, 'review' | 'impact' | 'independentReview'> & { mergedById?: string };
export interface Adapter {
  inspect(): Promise<Snapshot>;
  identify(send: Transport, operation: 'approve' | 'merge'): Promise<void>;
  approve(send: Transport, version: Version): Promise<void>;
  merge(send: Transport, version: Version): Promise<void>;
}

export function reference({ provider, repository, number }: Binding) {
  return { provider, repository, number };
}
