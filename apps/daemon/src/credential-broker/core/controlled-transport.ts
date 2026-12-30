import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import type {
  BrokerOperation,
  ChangeRef,
  GitHubMergeIdentityMode,
  GitHubMergeMethod,
  Request,
} from './types.js';

export interface AllowlistContext {
  readonly provider: ChangeRef['provider'];
  readonly origin: string;
  readonly repository: string;
  readonly number: number;
  readonly operation: BrokerOperation;
  readonly headSha?: string;
  readonly githubMergeMethod?: GitHubMergeMethod;
  readonly mergeIdentityMode?: GitHubMergeIdentityMode;
}

export interface ClassifiedRequest {
  readonly isWriteDispatch: boolean;
  readonly normalizedUrl: string;
}

function assertValidRequestEnvelope(request: Request, isWriteContext: boolean): URL {
  const reject = (reason: string): never => {
    if (isWriteContext) throw new ChangeWriteRejected(reason);
    throw new Error(reason);
  };

  if (!request || typeof request.url !== 'string' || !request.url) {
    reject('请求地址无效');
  }
  if (request.redirect !== 'error' || request.cache !== 'no-store') {
    reject('请求安全选项不符合最小权限要求');
  }
  if (!(request.signal instanceof AbortSignal)) {
    reject('缺少请求超时信号');
  }

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    reject('请求地址格式无效');
  }
  if (parsed!.protocol !== 'https:') {
    reject('仅允许 HTTPS 受信平台接口');
  }
  if (parsed!.username || parsed!.password) {
    reject('禁止在请求地址中携带凭据');
  }
  if (parsed!.pathname.includes('..') || parsed!.pathname.includes('%2e') || parsed!.pathname.includes('%2E')) {
    reject('禁止路径穿越请求');
  }
  return parsed!;
}

function validateGitHubRequest(
  parsed: URL,
  request: Request,
  ctx: AllowlistContext,
): ClassifiedRequest {
  const reject = (reason: string): never => {
    if (ctx.operation !== 'read') throw new ChangeWriteRejected(reason);
    throw new Error(reason);
  };

  if (parsed.origin !== 'https://api.github.com') {
    reject('禁止访问非受信 GitHub API 域');
  }
  if (parsed.search) {
    reject('禁止未授权查询参数');
  }

  const pullBase = `/repos/${ctx.repository}/pulls/${ctx.number}`;
  const [owner, name] = ctx.repository.split('/');

  if (ctx.operation === 'read') {
    if (request.method === 'POST' && parsed.pathname === '/graphql') {
      const body = request.body;
      const bodyKeys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      if (
        !body
        || bodyKeys.length !== 2
        || body.query !== QUEST_PULL_QUERY
        || !body.variables
        || typeof body.variables !== 'object'
        || Array.isArray(body.variables)
      ) {
        reject('只读通道仅允许固定 QuestPull 查询文档');
      }
      const variables = body!.variables as Record<string, unknown>;
      const variableKeys = Object.keys(variables);
      if (
        variableKeys.length !== 3
        || variables.owner !== owner
        || variables.name !== name
        || variables.number !== ctx.number
      ) {
        reject('只读通道查询参数与绑定仓库或 PR 不一致');
      }
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    reject('只读通道禁止访问该 GitHub 接口');
  }

  if (ctx.operation === 'approve') {
    if (request.method === 'GET' && parsed.pathname === '/user') {
      if (request.body !== undefined) reject('身份核对请求不允许请求体');
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (request.method === 'POST' && parsed.pathname === `${pullBase}/reviews`) {
      const body = request.body;
      const bodyKeys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      if (!body || bodyKeys.length !== 2 || body.event !== 'APPROVE' || body.commit_id !== ctx.headSha) {
        reject('审批写入参数与绑定提交不匹配');
      }
      return { isWriteDispatch: true, normalizedUrl: parsed.toString() };
    }
    reject('审批通道禁止访问该 GitHub 接口');
  }

  if (ctx.operation === 'merge') {
    if (ctx.mergeIdentityMode === 'human' && request.method === 'GET' && parsed.pathname === '/user') {
      if (request.body !== undefined) reject('身份核对请求不允许请求体');
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (request.method === 'PUT' && parsed.pathname === `${pullBase}/merge`) {
      const expectedMethod = ctx.githubMergeMethod ?? 'squash';
      const body = request.body;
      const bodyKeys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      if (
        !body
        || bodyKeys.length !== 2
        || body.sha !== ctx.headSha
        || body.merge_method !== expectedMethod
      ) {
        reject('合入写入参数与绑定提交或合入方式不匹配');
      }
      return { isWriteDispatch: true, normalizedUrl: parsed.toString() };
    }
    reject('合入通道禁止访问该 GitHub 接口');
  }

  return reject('不支持的 GitHub 操作');
}

function validateGitLabRequest(
  parsed: URL,
  request: Request,
  ctx: AllowlistContext,
): ClassifiedRequest {
  const reject = (reason: string): never => {
    if (ctx.operation !== 'read') throw new ChangeWriteRejected(reason);
    throw new Error(reason);
  };

  if (ctx.origin !== 'https://gitlab.com' || parsed.origin !== ctx.origin) {
    reject('禁止访问非受信 GitLab 源站');
  }

  const encodedRepo = encodeURIComponent(ctx.repository);
  const projectPrefix = `/api/v4/projects/${encodedRepo}`;
  const mrPrefix = `${projectPrefix}/merge_requests/${ctx.number}`;

  if (ctx.operation === 'read') {
    if (request.method !== 'GET' || request.body !== undefined) {
      reject('只读通道仅允许无请求体的 GET');
    }
    if (parsed.pathname === mrPrefix && parsed.search === '') {
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (parsed.pathname === `${projectPrefix}/merge_request_approval_setting` && parsed.search === '') {
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (parsed.pathname === `${mrPrefix}/versions` && parsed.search === '?per_page=1') {
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (parsed.pathname === `${mrPrefix}/approvals` && parsed.search === '') {
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (
      parsed.pathname.startsWith(`${projectPrefix}/repository/branches/`)
      && parsed.pathname.length > `${projectPrefix}/repository/branches/`.length
      && parsed.search === ''
    ) {
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (
      parsed.pathname === '/api/v4/users'
      && parsed.searchParams.get('humans') === 'true'
      && typeof parsed.searchParams.get('username') === 'string'
      && parsed.searchParams.get('username')!.length > 0
      && Array.from(parsed.searchParams.keys()).length === 2
    ) {
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    reject('只读通道禁止访问该 GitLab 接口');
  }

  if (ctx.operation === 'approve') {
    if (request.method === 'GET' && request.body === undefined) {
      if (parsed.pathname === '/api/v4/user' && parsed.search === '') {
        return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
      }
      if (
        parsed.pathname === '/api/v4/users'
        && parsed.searchParams.get('humans') === 'true'
        && typeof parsed.searchParams.get('username') === 'string'
        && parsed.searchParams.get('username')!.length > 0
        && Array.from(parsed.searchParams.keys()).length === 2
      ) {
        return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
      }
    }
    if (request.method === 'POST' && parsed.pathname === `${mrPrefix}/approve` && parsed.search === '') {
      if (!request.body || request.body.sha !== ctx.headSha) {
        reject('审批写入参数与绑定提交不匹配');
      }
      return { isWriteDispatch: true, normalizedUrl: parsed.toString() };
    }
    reject('审批通道禁止访问该 GitLab 接口');
  }

  if (ctx.operation === 'merge') {
    if (request.method === 'GET' && parsed.pathname === '/api/v4/user' && parsed.search === '' && request.body === undefined) {
      return { isWriteDispatch: false, normalizedUrl: parsed.toString() };
    }
    if (request.method === 'PUT' && parsed.pathname === `${mrPrefix}/merge` && parsed.search === '') {
      if (!request.body || request.body.sha !== ctx.headSha) {
        reject('合入写入参数与绑定提交不匹配');
      }
      return { isWriteDispatch: true, normalizedUrl: parsed.toString() };
    }
    reject('合入通道禁止访问该 GitLab 接口');
  }

  return reject('不支持的 GitLab 操作');
}

/**
 * Enforces strict least-privilege allowlisting for every platform request.
 * Blocks arbitrary URLs, generic forwarding, unexpected HTTP methods, and
 * mismatched commit SHAs before any credential is touched.
 */
export function classifyAndValidateRequest(
  request: Request,
  ctx: AllowlistContext,
): ClassifiedRequest {
  const parsed = assertValidRequestEnvelope(request, ctx.operation !== 'read');
  if (ctx.provider === 'github') {
    return validateGitHubRequest(parsed, request, ctx);
  }
  return validateGitLabRequest(parsed, request, ctx);
}
