import {
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_API_ORIGIN,
  GITHUB_DEVICE_CODE_URL,
  GitHubUserCredentialError,
  type GitHubHttpRequest,
  type GitHubHttpResponse,
  type GitHubHttpTransport,
} from '../github-user/index.js';

const REPO_PATH_PATTERN = /^\/repos\/[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}$/;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const PLACEHOLDER_CLIENT_IDS = new Set([
  '',
  'quest-unconfigured-client',
  'changeme',
  'placeholder',
]);

export type FetchLike = (
  input: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: 'error';
    readonly cache: 'no-store';
    readonly signal: AbortSignal;
  },
) => Promise<{
  readonly status: number;
  readonly redirected: boolean;
  text(): Promise<string>;
}>;

export interface ControlledGitHubDeviceTransportOptions {
  /**
   * Must be explicitly `true` alongside a non-placeholder `appClientId` to allow
   * outbound GitHub Device Flow requests. Defaults to `false` (fail-closed).
   */
  readonly enabled: boolean;
  readonly appClientId?: string;
  readonly maxResponseBytes?: number;
  readonly fetchImpl?: FetchLike;
}

export function isAllowedGitHubDeviceFlowRequest(
  method: string,
  rawUrl: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  if (parsed.pathname.includes('..') || /%2e/i.test(parsed.pathname)) {
    return false;
  }
  if (method === 'POST') {
    return rawUrl === GITHUB_DEVICE_CODE_URL || rawUrl === GITHUB_ACCESS_TOKEN_URL;
  }
  if (method === 'GET' && parsed.origin === GITHUB_API_ORIGIN) {
    if (parsed.pathname === '/user') return true;
    return REPO_PATH_PATTERN.test(parsed.pathname);
  }
  return false;
}

/**
 * Controlled GitHub Device Flow HTTP transport for the isolated Linux broker host.
 *
 * Security invariants:
 * - Fail-closed unless `enabled: true` AND a valid non-placeholder `appClientId` is configured.
 * - Strictly allowlists ONLY:
 *   - `POST https://github.com/login/device/code`
 *   - `POST https://github.com/login/oauth/access_token`
 *   - `GET https://api.github.com/user`
 *   - `GET https://api.github.com/repos/<owner>/<name>`
 * - Rejects redirects (`redirect: 'error'`), cache (`cache: 'no-store'`), query strings,
 *   URL credentials, path traversal, and oversized responses.
 * - Sanitizes all transport failures so tokens/device codes never leak in error messages.
 */
export function createControlledGitHubDeviceTransport(
  options: ControlledGitHubDeviceTransportOptions,
): GitHubHttpTransport {
  const clientId = options.appClientId?.trim() ?? '';
  const configured = options.enabled === true
    && clientId.length >= 6
    && !PLACEHOLDER_CLIENT_IDS.has(clientId.toLowerCase());
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));

  return async (request: GitHubHttpRequest): Promise<GitHubHttpResponse> => {
    if (!configured) {
      throw new GitHubUserCredentialError(
        'upstream_github_transport_disabled',
        '真实 GitHub Device Flow 受控传输未启用',
      );
    }
    if (request.redirect !== 'error' || request.cache !== 'no-store') {
      throw new GitHubUserCredentialError(
        'invalid_request_policy',
        '受控传输要求禁用重定向与缓存',
      );
    }
    if (
      (request.method !== 'GET' && request.method !== 'POST')
      || !isAllowedGitHubDeviceFlowRequest(request.method, request.url)
    ) {
      throw new GitHubUserCredentialError(
        'forbidden_url',
        '禁止通过 Device Flow 受控传输访问非白名单端点',
      );
    }

    let response: { readonly status: number; readonly redirected: boolean; text(): Promise<string> };
    try {
      response = await fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: 'error',
        cache: 'no-store',
        signal: request.signal,
      });
    } catch {
      throw new GitHubUserCredentialError(
        'upstream_network_error',
        '连接 GitHub 官方接口失败',
      );
    }

    if (response.redirected) {
      throw new GitHubUserCredentialError(
        'redirect_forbidden',
        'GitHub 受控传输禁止重定向',
      );
    }

    const bodyText = await response.text();
    if (Buffer.byteLength(bodyText, 'utf8') > maxResponseBytes) {
      throw new GitHubUserCredentialError(
        'response_too_large',
        'GitHub 响应超出安全大小上限',
      );
    }

    return {
      status: response.status,
      redirected: false,
      async json(): Promise<unknown> {
        try {
          return JSON.parse(bodyText);
        } catch {
          throw new GitHubUserCredentialError(
            'invalid_platform_response',
            'GitHub 返回了非 JSON 响应',
          );
        }
      },
    };
  };
}
