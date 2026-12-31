import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import type {
  ChangeProviderRequest,
  ChangeProviderTransport,
  GitHubHttpRequest,
  GitHubHttpResponse,
  GitHubHttpTransport,
  GitHubMergeMethod,
  GitHubRepositoryAccess,
  GitHubUserIdentity,
} from './types.js';
import { GitHubUserCredentialError } from './types.js';

export const GITHUB_WEB_ORIGIN = 'https://github.com';
export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const GITHUB_DEVICE_CODE_URL = `${GITHUB_WEB_ORIGIN}/login/device/code`;
export const GITHUB_ACCESS_TOKEN_URL = `${GITHUB_WEB_ORIGIN}/login/oauth/access_token`;
export const GITHUB_DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
export const GITHUB_API_VERSION = '2022-11-28';

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_POLL_INTERVAL_SECONDS = 5;

export interface DeviceCodeGrantResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresInSeconds: number;
  readonly intervalSeconds: number;
}

export type DeviceTokenPollResponse =
  | {
    readonly kind: 'token';
    readonly accessToken: string;
    readonly tokenType: string;
    readonly scope: string;
    readonly expiresInSeconds?: number;
    readonly refreshToken?: string;
    readonly refreshTokenExpiresInSeconds?: number;
  }
  | {
    readonly kind: 'pending';
  }
  | {
    readonly kind: 'slow_down';
    readonly intervalSeconds?: number;
  }
  | {
    readonly kind: 'denied';
  }
  | {
    readonly kind: 'expired';
  }
  | {
    readonly kind: 'error';
    readonly errorCode: string;
  };

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GitHubUserCredentialError('invalid_platform_response', 'GitHub 返回了无效响应');
  }
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown, code = 'invalid_platform_response'): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new GitHubUserCredentialError(code, 'GitHub 返回了不完整的字段');
  }
  return value.trim();
}

function asPositiveInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubUserCredentialError('invalid_platform_response', 'GitHub 返回了无效的数值字段');
  }
  return value;
}

export function validateGitHubRepositoryName(repository: string): { owner: string; name: string; canonical: string } {
  const trimmed = repository.trim();
  const parts = trimmed.split('/');
  if (
    parts.length !== 2 ||
    !parts.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
  ) {
    throw new GitHubUserCredentialError('invalid_repository', '无效的 GitHub 仓库名称');
  }
  return { owner: parts[0], name: parts[1], canonical: `${parts[0]}/${parts[1]}` };
}

export function validateVerificationUri(uri: string): string {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new GitHubUserCredentialError('invalid_verification_uri', 'GitHub 设备验证地址无效');
  }
  if (parsed.origin !== GITHUB_WEB_ORIGIN || !parsed.pathname.startsWith('/login/device')) {
    throw new GitHubUserCredentialError('invalid_verification_uri', 'GitHub 设备验证地址不在官方域名下');
  }
  return parsed.toString();
}

function isAllowedGitHubUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === GITHUB_WEB_ORIGIN || parsed.origin === GITHUB_API_ORIGIN;
  } catch {
    return false;
  }
}

export function createFetchGitHubHttpTransport(): GitHubHttpTransport {
  return async (request: GitHubHttpRequest): Promise<GitHubHttpResponse> => {
    if (!isAllowedGitHubUrl(request.url)) {
      throw new GitHubUserCredentialError('forbidden_url', '禁止访问非 GitHub 官方地址');
    }
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: 'error',
      cache: 'no-store',
      signal: request.signal,
    });
    return {
      status: response.status,
      redirected: response.redirected,
      json: () => response.json(),
    };
  };
}

export interface GitHubUserTransportClient {
  requestDeviceCode(clientId: string): Promise<DeviceCodeGrantResponse>;
  pollDeviceToken(clientId: string, deviceCode: string): Promise<DeviceTokenPollResponse>;
  fetchAuthenticatedUser(accessToken: string): Promise<GitHubUserIdentity>;
  fetchRepositoryAccess(accessToken: string, repository: string): Promise<GitHubRepositoryAccess>;
  createScopedReadTransport(options: {
    repository: string;
    pullNumber: number;
    getAccessToken: () => string;
    onAuthRejected?: (status: number) => void;
  }): ChangeProviderTransport;
  createScopedApproveTransport(options: {
    repository: string;
    pullNumber: number;
    expectedHeadSha: string;
    getReadToken: () => string;
    consumeApproveToken: () => string;
    onAuthRejected?: (status: number) => void;
  }): ChangeProviderTransport;
  createScopedUserMergeTransport(options: {
    repository: string;
    pullNumber: number;
    expectedHeadSha: string;
    expectedMergeMethod: GitHubMergeMethod;
    getReadToken: () => string;
    consumeMergeToken: () => string;
    assertSessionLive?: () => void;
    verifyBeforeSend?: () => Promise<void>;
    onAuthRejected?: (status: number) => void;
  }): ChangeProviderTransport;
}

export function createGitHubUserTransportClient(
  httpTransport: GitHubHttpTransport,
  options?: { timeoutMs?: number },
): GitHubUserTransportClient {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function sendGitHubJson(
    url: string,
    method: 'GET' | 'POST' | 'PUT',
    headers: Record<string, string>,
    body?: string,
    signal?: AbortSignal,
  ): Promise<GitHubHttpResponse> {
    if (!isAllowedGitHubUrl(url)) {
      throw new GitHubUserCredentialError('forbidden_url', '禁止向非 GitHub 官方地址发起请求');
    }
    const response = await httpTransport({
      url,
      method,
      headers: Object.freeze({ ...headers }),
      redirect: 'error',
      cache: 'no-store',
      signal: signal ?? AbortSignal.timeout(timeoutMs),
      body,
    });
    if (response.redirected) {
      throw new GitHubUserCredentialError('redirect_forbidden', 'GitHub 请求不允许重定向');
    }
    return response;
  }

  function apiHeaders(accessToken: string, hasJsonBody = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${accessToken}`,
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': 'Quest-Credential-Broker/1.0',
    };
    if (hasJsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  return {
    async requestDeviceCode(clientId: string): Promise<DeviceCodeGrantResponse> {
      const trimmedClientId = asNonEmptyString(clientId, 'invalid_client_id');
      const form = new URLSearchParams({ client_id: trimmedClientId });
      const response = await sendGitHubJson(
        GITHUB_DEVICE_CODE_URL,
        'POST',
        {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'Quest-Credential-Broker/1.0',
        },
        form.toString(),
      );
      if (response.status !== 200) {
        throw new GitHubUserCredentialError(
          'device_code_request_failed',
          '无法从 GitHub 获取设备授权码，请稍后重试',
        );
      }
      const payload = asRecord(await response.json());
      if (typeof payload.error === 'string') {
        throw new GitHubUserCredentialError(
          payload.error,
          'GitHub App 设备授权未启用或配置无效',
        );
      }
      const deviceCode = asNonEmptyString(payload.device_code);
      const userCode = asNonEmptyString(payload.user_code);
      const verificationUri = validateVerificationUri(asNonEmptyString(payload.verification_uri));
      const expiresInSeconds = asPositiveInteger(payload.expires_in);
      const rawInterval = payload.interval === undefined ? MIN_POLL_INTERVAL_SECONDS : asPositiveInteger(payload.interval);
      return {
        deviceCode,
        userCode,
        verificationUri,
        expiresInSeconds,
        intervalSeconds: Math.max(MIN_POLL_INTERVAL_SECONDS, rawInterval),
      };
    },

    async pollDeviceToken(clientId: string, deviceCode: string): Promise<DeviceTokenPollResponse> {
      const form = new URLSearchParams({
        client_id: asNonEmptyString(clientId, 'invalid_client_id'),
        device_code: asNonEmptyString(deviceCode, 'invalid_device_code'),
        grant_type: GITHUB_DEVICE_GRANT_TYPE,
      });
      const response = await sendGitHubJson(
        GITHUB_ACCESS_TOKEN_URL,
        'POST',
        {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'Quest-Credential-Broker/1.0',
        },
        form.toString(),
      );
      if (response.status !== 200) {
        throw new GitHubUserCredentialError(
          'device_token_poll_failed',
          '轮询 GitHub 设备授权状态失败，请稍后重试',
        );
      }
      const payload = asRecord(await response.json());
      if (typeof payload.error === 'string') {
        switch (payload.error) {
          case 'authorization_pending':
            return { kind: 'pending' };
          case 'slow_down': {
            const intervalSeconds = typeof payload.interval === 'number' && Number.isSafeInteger(payload.interval) && payload.interval > 0
              ? payload.interval
              : undefined;
            return { kind: 'slow_down', intervalSeconds };
          }
          case 'access_denied':
            return { kind: 'denied' };
          case 'expired_token':
            return { kind: 'expired' };
          default:
            return { kind: 'error', errorCode: payload.error };
        }
      }
      const accessToken = asNonEmptyString(payload.access_token);
      const tokenType = typeof payload.token_type === 'string' && payload.token_type.trim()
        ? payload.token_type.trim()
        : 'bearer';
      const scope = typeof payload.scope === 'string' ? payload.scope : '';
      const expiresInSeconds = typeof payload.expires_in === 'number' && Number.isSafeInteger(payload.expires_in) && payload.expires_in > 0
        ? payload.expires_in
        : undefined;
      const refreshToken = typeof payload.refresh_token === 'string' && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : undefined;
      const refreshTokenExpiresInSeconds = typeof payload.refresh_token_expires_in === 'number'
        && Number.isSafeInteger(payload.refresh_token_expires_in)
        && payload.refresh_token_expires_in > 0
        ? payload.refresh_token_expires_in
        : undefined;
      return {
        kind: 'token',
        accessToken,
        tokenType,
        scope,
        expiresInSeconds,
        refreshToken,
        refreshTokenExpiresInSeconds,
      };
    },

    async fetchAuthenticatedUser(accessToken: string): Promise<GitHubUserIdentity> {
      const response = await sendGitHubJson(
        `${GITHUB_API_ORIGIN}/user`,
        'GET',
        apiHeaders(accessToken),
      );
      if (response.status === 401 || response.status === 403) {
        throw new GitHubUserCredentialError('reauth_required', 'GitHub 用户令牌已失效或权限不足，需要重新认证');
      }
      if (response.status !== 200) {
        throw new GitHubUserCredentialError('identity_verification_failed', '无法核验 GitHub 本人身份');
      }
      const payload = asRecord(await response.json());
      const humanId = asNonEmptyString(payload.node_id, 'identity_verification_failed');
      const login = asNonEmptyString(payload.login, 'identity_verification_failed');
      if (payload.type !== 'User') {
        throw new GitHubUserCredentialError('non_human_account', '仅允许绑定 GitHub 个人用户账号');
      }
      return { humanId, login, type: 'User' };
    },

    async fetchRepositoryAccess(accessToken: string, repository: string): Promise<GitHubRepositoryAccess> {
      const { owner, name, canonical } = validateGitHubRepositoryName(repository);
      const response = await sendGitHubJson(
        `${GITHUB_API_ORIGIN}/repos/${owner}/${name}`,
        'GET',
        apiHeaders(accessToken),
      );
      if (response.status === 401) {
        throw new GitHubUserCredentialError('reauth_required', 'GitHub 用户令牌已失效，需要重新认证');
      }
      if (response.status === 403 || response.status === 404) {
        throw new GitHubUserCredentialError('repository_access_denied', '当前 GitHub 账号无权访问目标仓库');
      }
      if (response.status !== 200) {
        throw new GitHubUserCredentialError('repository_verification_failed', '无法核验目标仓库权限');
      }
      const payload = asRecord(await response.json());
      const repositoryId = asNonEmptyString(payload.node_id, 'repository_verification_failed');
      const fullName = asNonEmptyString(payload.full_name, 'repository_verification_failed');
      if (fullName.toLowerCase() !== canonical.toLowerCase()) {
        throw new GitHubUserCredentialError('repository_mismatch', '返回的仓库名称与目标仓库不一致');
      }
      const perms = asRecord(payload.permissions);
      const permissions = {
        admin: perms.admin === true,
        maintain: perms.maintain === true,
        push: perms.push === true,
        triage: perms.triage === true,
        pull: perms.pull === true,
      };
      const archived = payload.archived === true;
      const disabled = payload.disabled === true;
      // Quest's GitHub adapter queries latestOpinionatedReviews(writersOnly: true),
      // so effective PR approval requires write/maintain/admin access on an active repository.
      const canApprove = !archived && !disabled && (permissions.admin || permissions.maintain || permissions.push);
      return {
        repository: fullName,
        repositoryId,
        canApprove,
        permissions,
        archived,
        disabled,
      };
    },

    createScopedReadTransport({ repository, pullNumber, getAccessToken, onAuthRejected }): ChangeProviderTransport {
      const { owner, name } = validateGitHubRepositoryName(repository);
      if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) {
        throw new GitHubUserCredentialError('invalid_pull_number', '无效的 PR 编号');
      }
      const allowedRepoUrl = `${GITHUB_API_ORIGIN}/repos/${owner}/${name}`;
      const allowedGraphqlUrl = `${GITHUB_API_ORIGIN}/graphql`;
      const allowedUserUrl = `${GITHUB_API_ORIGIN}/user`;

      return async (request: ChangeProviderRequest) => {
        if (request.redirect !== 'error' || request.cache !== 'no-store') {
          throw new GitHubUserCredentialError('invalid_request_policy', '只读传输要求禁用重定向与缓存');
        }
        const isGraphqlRead = request.method === 'POST' && request.url === allowedGraphqlUrl;
        const isAllowedGet = request.method === 'GET' && (request.url === allowedRepoUrl || request.url === allowedUserUrl);
        if (!isGraphqlRead && !isAllowedGet) {
          throw new GitHubUserCredentialError('forbidden_read_endpoint', '禁止通过受限只读通道访问未授权端点');
        }
        let rebuiltBody: string | undefined;
        if (isGraphqlRead) {
          const body = request.body;
          const bodyKeys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
          if (
            !body ||
            bodyKeys.length !== 2 ||
            body.query !== QUEST_PULL_QUERY ||
            !body.variables ||
            typeof body.variables !== 'object' ||
            Array.isArray(body.variables)
          ) {
            throw new GitHubUserCredentialError('forbidden_graphql_query', '只读通道仅允许固定 QuestPull 查询');
          }
          const variables = body.variables as Record<string, unknown>;
          const variableKeys = Object.keys(variables);
          if (
            variableKeys.length !== 3 ||
            variables.owner !== owner ||
            variables.name !== name ||
            variables.number !== pullNumber
          ) {
            throw new GitHubUserCredentialError('forbidden_graphql_variables', '只读通道查询目标与授权仓库或 PR 不一致');
          }
          // Rebuild payload strictly from fixed query and bound target; never forward arbitrary documents or extra fields.
          rebuiltBody = JSON.stringify({
            query: QUEST_PULL_QUERY,
            variables: { owner, name, number: pullNumber },
          });
        }
        const accessToken = getAccessToken();
        const method: 'GET' | 'POST' = isGraphqlRead ? 'POST' : 'GET';
        const response = await sendGitHubJson(
          request.url,
          method,
          apiHeaders(accessToken, isGraphqlRead),
          rebuiltBody,
          request.signal,
        );
        if (response.status === 401 || response.status === 403) {
          onAuthRejected?.(response.status);
        }
        return response;
      };
    },

    createScopedApproveTransport({
      repository,
      pullNumber,
      expectedHeadSha,
      getReadToken,
      consumeApproveToken,
      onAuthRejected,
    }): ChangeProviderTransport {
      const { owner, name } = validateGitHubRepositoryName(repository);
      if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) {
        throw new GitHubUserCredentialError('invalid_pull_number', '无效的 PR 编号');
      }
      if (!/^[0-9a-f]{40}$/.test(expectedHeadSha) || /^0+$/.test(expectedHeadSha)) {
        throw new GitHubUserCredentialError('invalid_commit_sha', '无效的 PR 提交哈希');
      }
      const allowedUserUrl = `${GITHUB_API_ORIGIN}/user`;
      const allowedReviewUrl = `${GITHUB_API_ORIGIN}/repos/${owner}/${name}/pulls/${pullNumber}/reviews`;
      let reviewConsumed = false;

      return async (request: ChangeProviderRequest) => {
        if (request.redirect !== 'error' || request.cache !== 'no-store') {
          throw new ChangeWriteRejected('写入请求策略无效');
        }
        // Strictly forbid merge or any non-approve endpoint.
        if (request.method === 'PUT' || request.url.endsWith('/merge')) {
          throw new ChangeWriteRejected('用户凭据禁止代替执行者合入 PR');
        }
        if (request.method === 'GET' && request.url === allowedUserUrl) {
          let token: string;
          try {
            token = getReadToken();
          } catch {
            throw new ChangeWriteRejected('用户授权已失效，请重新认证');
          }
          const response = await sendGitHubJson(
            allowedUserUrl,
            'GET',
            apiHeaders(token),
            undefined,
            request.signal,
          );
          if (response.status === 401 || response.status === 403) {
            onAuthRejected?.(response.status);
          }
          return response;
        }
        if (request.method !== 'POST' || request.url !== allowedReviewUrl) {
          throw new ChangeWriteRejected('超出受限 PR 批准能力范围');
        }
        if (reviewConsumed) {
          throw new ChangeWriteRejected('一次性 PR 批准授权已被消费');
        }
        const body = request.body;
        const bodyKeys = body ? Object.keys(body) : [];
        if (
          !body ||
          bodyKeys.length !== 2 ||
          body.event !== 'APPROVE' ||
          body.commit_id !== expectedHeadSha
        ) {
          throw new ChangeWriteRejected('PR 批准载荷与已核准版本不一致');
        }
        // Atomically check & consume before sending the network write.
        let token: string;
        try {
          token = consumeApproveToken();
        } catch (error) {
          if (error instanceof ChangeWriteRejected) throw error;
          throw new ChangeWriteRejected('PR 批准授权已失效，请重新认证');
        }
        reviewConsumed = true;
        const response = await sendGitHubJson(
          allowedReviewUrl,
          'POST',
          apiHeaders(token, true),
          JSON.stringify({ event: 'APPROVE', commit_id: expectedHeadSha }),
          request.signal,
        );
        if (response.status === 401 || response.status === 403) {
          onAuthRejected?.(response.status);
        }
        return response;
      };
    },

    createScopedUserMergeTransport({
      repository,
      pullNumber,
      expectedHeadSha,
      expectedMergeMethod,
      getReadToken,
      consumeMergeToken,
      assertSessionLive,
      verifyBeforeSend,
      onAuthRejected,
    }): ChangeProviderTransport {
      const { owner, name } = validateGitHubRepositoryName(repository);
      if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) {
        throw new GitHubUserCredentialError('invalid_pull_number', '无效的 PR 编号');
      }
      if (!/^[0-9a-f]{40}$/.test(expectedHeadSha) || /^0+$/.test(expectedHeadSha)) {
        throw new GitHubUserCredentialError('invalid_commit_sha', '无效的 PR 提交哈希');
      }
      if (!['squash', 'merge', 'rebase'].includes(expectedMergeMethod)) {
        throw new GitHubUserCredentialError('invalid_merge_method', '无效的 GitHub 合入方式');
      }
      const allowedUserUrl = `${GITHUB_API_ORIGIN}/user`;
      const allowedMergeUrl = `${GITHUB_API_ORIGIN}/repos/${owner}/${name}/pulls/${pullNumber}/merge`;
      let mergeConsumed = false;

      return async (request: ChangeProviderRequest) => {
        if (request.redirect !== 'error' || request.cache !== 'no-store') {
          throw new ChangeWriteRejected('写入请求策略无效');
        }
        if (request.method === 'GET' && request.url === allowedUserUrl) {
          if (request.body !== undefined) {
            throw new ChangeWriteRejected('身份核对请求不允许请求体');
          }
          let token: string;
          try {
            token = getReadToken();
          } catch {
            throw new ChangeWriteRejected('用户授权已失效，请重新认证');
          }
          const response = await sendGitHubJson(
            allowedUserUrl,
            'GET',
            apiHeaders(token),
            undefined,
            request.signal,
          );
          if (response.status === 401 || response.status === 403) {
            onAuthRejected?.(response.status);
          }
          return response;
        }
        if (request.method !== 'PUT' || request.url !== allowedMergeUrl) {
          throw new ChangeWriteRejected('超出受限本人 PR 合入能力范围');
        }
        if (mergeConsumed) {
          throw new ChangeWriteRejected('一次性本人合入授权已被消费');
        }
        const body = request.body;
        const bodyKeys = body ? Object.keys(body) : [];
        if (
          !body
          || bodyKeys.length !== 2
          || body.sha !== expectedHeadSha
          || body.merge_method !== expectedMergeMethod
        ) {
          throw new ChangeWriteRejected('PR 合入载荷与已核准版本或合入方式不一致');
        }
        if (request.signal.aborted) {
          throw new ChangeWriteRejected('合入准备超时，已取消发送');
        }
        if (verifyBeforeSend) {
          try {
            await verifyBeforeSend();
          } catch (error) {
            if (error instanceof ChangeWriteRejected) throw error;
            throw new ChangeWriteRejected('合入前平台复验未通过，已阻止合入');
          }
        }
        if (request.signal.aborted) {
          throw new ChangeWriteRejected('合入准备超时，已取消发送');
        }
        if (assertSessionLive) {
          try {
            assertSessionLive();
          } catch (error) {
            if (error instanceof ChangeWriteRejected) throw error;
            throw new ChangeWriteRejected('实时会话、策略或授权已失效，已阻止合入');
          }
        }
        // Atomically check & consume before sending PUT /merge.
        let token: string;
        try {
          token = consumeMergeToken();
        } catch (error) {
          if (error instanceof ChangeWriteRejected) throw error;
          throw new ChangeWriteRejected('本人合入授权已失效，请重新认证');
        }
        mergeConsumed = true;
        const response = await sendGitHubJson(
          allowedMergeUrl,
          'PUT',
          apiHeaders(token, true),
          JSON.stringify({ sha: expectedHeadSha, merge_method: expectedMergeMethod }),
          request.signal,
        );
        if (response.status === 401 || response.status === 403) {
          onAuthRejected?.(response.status);
        }
        return response;
      };
    },
  };
}
