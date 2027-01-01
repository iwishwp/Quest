import { GITHUB_API_ORIGIN } from './github-api.js';
import { validatePermissionsForRole } from './policy.js';
import { INDEPENDENT_REVIEW_CHECK_NAME } from './service.js';
import {
  GitHubAppSecurityError,
  type GitHubHttpClient,
  type GitHubHttpRequest,
  type GitHubHttpResponse,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_REQUEST_BYTES = 32 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

const OWNER_SEGMENT = '[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}';
const REPO_SEGMENT = '[A-Za-z0-9._-]{1,100}';
const SHA_SEGMENT = '[0-9a-f]{40}';

const INSTALLATION_PATH_PATTERN = /^\/app\/installations\/([1-9]\d{0,15})$/;
const INSTALLATION_TOKENS_PATH_PATTERN = /^\/app\/installations\/([1-9]\d{0,15})\/access_tokens$/;
const BOT_USER_PATH_PATTERN = /^\/users\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:%5Bbot%5D|\[bot\])$/i;
const REPO_PATH_PATTERN = new RegExp(`^/repos/${OWNER_SEGMENT}/${REPO_SEGMENT}$`);
const PR_MERGE_PATH_PATTERN = new RegExp(
  `^/repos/${OWNER_SEGMENT}/${REPO_SEGMENT}/pulls/([1-9]\\d{0,10})/merge$`,
);
const COMMIT_CHECK_RUNS_PATH_PATTERN = new RegExp(
  `^/repos/${OWNER_SEGMENT}/${REPO_SEGMENT}/commits/${SHA_SEGMENT}/check-runs$`,
);
const CREATE_CHECK_RUN_PATH_PATTERN = new RegExp(
  `^/repos/${OWNER_SEGMENT}/${REPO_SEGMENT}/check-runs$`,
);

const ALLOWED_HEADER_NAMES = new Set([
  'accept',
  'authorization',
  'content-type',
  'x-github-api-version',
  'user-agent',
]);

const VALID_MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);
const VALID_CHECK_CONCLUSIONS = new Set(['success', 'failure']);
const REVIEW_EXTERNAL_ID_PATTERN = /^quest-review-v1:[0-9a-f]{16}:[0-9a-f]{64}$/;
const ALLOWED_CHECK_RUN_OUTPUT_KEYS = new Set(['title', 'summary', 'text']);

export interface GitHubAppsFetchResponseLike {
  readonly status: number;
  readonly redirected: boolean;
  readonly headers?: { get(name: string): string | null };
  readonly body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type GitHubAppsFetchLike = (
  input: string,
  init: {
    readonly method: 'GET' | 'POST' | 'PUT';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: 'error';
    readonly cache: 'no-store';
    readonly signal: AbortSignal;
  },
) => Promise<GitHubAppsFetchResponseLike>;

export interface RestrictedGitHubHttpClientOptions {
  /**
   * Must be explicitly `true` to allow outbound requests to `https://api.github.com`.
   * Fail-closed when `false`.
   */
  readonly enabled: boolean;
  /**
   * Upper-bound request timeout in milliseconds (default 15,000 ms, max 60,000 ms).
   */
  readonly timeoutMs?: number;
  /**
   * Maximum serialized request body size in UTF-8 bytes (default 32 KiB).
   */
  readonly maxRequestBytes?: number;
  /**
   * Maximum response body size in UTF-8 bytes (default 256 KiB).
   */
  readonly maxResponseBytes?: number;
  /**
   * Injectable fetch implementation for unit/regression testing.
   * Defaults to global `fetch`.
   */
  readonly fetchImpl?: GitHubAppsFetchLike;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObjectBody(body: string | undefined, maxRequestBytes: number): Record<string, unknown> {
  if (typeof body !== 'string' || body.length === 0) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '该 GitHub API 端点必须提供 JSON 请求体');
  }
  if (Buffer.byteLength(body, 'utf8') > maxRequestBytes) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'GitHub API 请求体超出允许大小上限');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'GitHub API 请求体不是有效的 JSON 对象');
  }
  if (!isPlainRecord(parsed)) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'GitHub API 请求体必须为 JSON 对象');
  }
  return parsed;
}

function isAllowedBotRolePermissions(permissions: Record<string, unknown>): boolean {
  try {
    validatePermissionsForRole('executor', permissions);
    return true;
  } catch {
    // Fall through and check reviewer minimal permissions.
  }
  try {
    validatePermissionsForRole('reviewer', permissions, { requireCheckWrite: false });
    return true;
  } catch {
    return false;
  }
}

function validateAccessTokenBody(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  if (keys.length !== 2 || !('permissions' in body)) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '安装令牌请求体字段不符合最小权限约束');
  }
  if (!isPlainRecord(body.permissions) || Object.keys(body.permissions).length === 0) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '安装令牌请求必须显式限定 permissions');
  }
  if (!isAllowedBotRolePermissions(body.permissions)) {
    throw new GitHubAppSecurityError(
      'REQUEST_FORBIDDEN',
      '安装令牌权限组合不符合公输或明鉴最小权限边界',
    );
  }
  const hasIds = Array.isArray(body.repository_ids)
    && body.repository_ids.length > 0
    && body.repository_ids.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
  const hasNames = Array.isArray(body.repositories)
    && body.repositories.length > 0
    && body.repositories.every((name) => typeof name === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(name));
  if (!hasIds && !hasNames) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '安装令牌请求必须显式限定目标仓库');
  }
}

function validateMergeBody(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  if (
    keys.length !== 2
    || typeof body.sha !== 'string'
    || !/^[0-9a-f]{40}$/.test(body.sha)
    || /^0+$/.test(body.sha)
    || typeof body.merge_method !== 'string'
    || !VALID_MERGE_METHODS.has(body.merge_method)
  ) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'PR 合入请求体仅允许有效的 sha 与 merge_method');
  }
}

function validateCreateCheckRunBody(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  const allowedKeys = new Set(['name', 'head_sha', 'external_id', 'status', 'conclusion', 'output']);
  if (keys.length !== allowedKeys.size || !keys.every((k) => allowedKeys.has(k))) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '独立审查检查请求体字段不符合约束');
  }
  if (
    body.name !== INDEPENDENT_REVIEW_CHECK_NAME
    || typeof body.head_sha !== 'string'
    || !/^[0-9a-f]{40}$/.test(body.head_sha)
    || /^0+$/.test(body.head_sha)
    || typeof body.external_id !== 'string'
    || !REVIEW_EXTERNAL_ID_PATTERN.test(body.external_id)
    || body.status !== 'completed'
    || typeof body.conclusion !== 'string'
    || !VALID_CHECK_CONCLUSIONS.has(body.conclusion)
    || !isPlainRecord(body.output)
  ) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '独立审查检查请求体参数无效');
  }
  const outputKeys = Object.keys(body.output);
  if (
    outputKeys.length !== ALLOWED_CHECK_RUN_OUTPUT_KEYS.size
    || !outputKeys.every((k) => ALLOWED_CHECK_RUN_OUTPUT_KEYS.has(k))
    || body.output.title !== INDEPENDENT_REVIEW_CHECK_NAME
    || typeof body.output.summary !== 'string'
    || !body.output.summary.trim()
    || typeof body.output.text !== 'string'
    || !body.output.text.trim()
  ) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '独立审查检查 output 字段不符合约束');
  }
}

function validateHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  if (!isPlainRecord(headers)) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '请求头无效');
  }
  const normalized: Record<string, string> = {};
  const seenLower = new Set<string>();
  let hasAuth = false;
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '禁止发送重复请求头');
    }
    seenLower.add(lower);
    if (!ALLOWED_HEADER_NAMES.has(lower)) {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '禁止发送非白名单请求头');
    }
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '请求头包含非法控制字符');
    }
    if (lower === 'authorization') {
      if (!/^Bearer\s+[^\s]+$/.test(value)) {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'Authorization 请求头格式无效');
      }
      hasAuth = true;
    }
    normalized[key] = value;
  }
  if (!hasAuth) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '缺少必需的 Authorization 请求头');
  }
  return normalized;
}

function validateCheckRunsQuery(searchParams: URLSearchParams): void {
  const keys = Array.from(searchParams.keys());
  if (keys.length === 0 || keys.length > 2) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'check-runs 查询参数不符合白名单约束');
  }
  if (new Set(keys).size !== keys.length) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'check-runs 禁止重复查询参数');
  }
  for (const key of keys) {
    if (key !== 'check_name' && key !== 'per_page') {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'check-runs 包含未授权查询参数');
    }
  }
  const checkName = searchParams.get('check_name');
  if (checkName !== INDEPENDENT_REVIEW_CHECK_NAME) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'check_name 查询参数必须为固定独立审查检查名');
  }
  const perPageRaw = searchParams.get('per_page');
  if (perPageRaw !== null) {
    if (!/^\d{1,3}$/.test(perPageRaw)) {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'per_page 查询参数无效');
    }
    const perPage = Number.parseInt(perPageRaw, 10);
    if (perPage < 1 || perPage > 100) {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'per_page 超出 1..100 范围');
    }
  }
}

/**
 * Validates whether a request matches the strict GitHub Apps API allowlist
 * (fixed `https://api.github.com` origin, allowlisted method/path/query/body).
 */
export function assertAllowedGitHubAppsApiRequest(
  request: Pick<GitHubHttpRequest, 'url' | 'method' | 'body' | 'redirect' | 'cache'>,
  maxRequestBytes = DEFAULT_MAX_REQUEST_BYTES,
): URL {
  if (request.redirect !== 'error' || request.cache !== 'no-store') {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '受限传输要求禁用重定向与缓存');
  }
  if (typeof request.url !== 'string' || !request.url || /[\s\r\n\0\\]/.test(request.url)) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'GitHub API 请求地址格式无效');
  }
  if (/%5c/i.test(request.url) || /%2e/i.test(request.url) || request.url.includes('..')) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '禁止路径穿越或反斜杠编码请求');
  }

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '无法解析 GitHub API 请求地址');
  }

  if (
    parsed.protocol !== 'https:'
    || parsed.origin !== GITHUB_API_ORIGIN
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅允许访问官方 https://api.github.com 端点');
  }

  const pathname = parsed.pathname;

  if (request.method === 'GET') {
    if (request.body !== undefined) {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'GET 请求不允许携带请求体');
    }
    if (COMMIT_CHECK_RUNS_PATH_PATTERN.test(pathname)) {
      validateCheckRunsQuery(parsed.searchParams);
      return parsed;
    }
    if (parsed.search !== '') {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '该端点不允许携带查询参数');
    }
    if (
      pathname === '/app'
      || pathname === '/app/installations'
      || INSTALLATION_PATH_PATTERN.test(pathname)
      || BOT_USER_PATH_PATTERN.test(pathname)
      || REPO_PATH_PATTERN.test(pathname)
    ) {
      return parsed;
    }
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '禁止访问非白名单 GitHub App GET 端点');
  }

  if (request.method === 'POST') {
    if (parsed.search !== '') {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'POST 端点不允许携带查询参数');
    }
    if (INSTALLATION_TOKENS_PATH_PATTERN.test(pathname)) {
      const body = parseJsonObjectBody(request.body, maxRequestBytes);
      validateAccessTokenBody(body);
      return parsed;
    }
    if (CREATE_CHECK_RUN_PATH_PATTERN.test(pathname)) {
      const body = parseJsonObjectBody(request.body, maxRequestBytes);
      validateCreateCheckRunBody(body);
      return parsed;
    }
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '禁止访问非白名单 GitHub App POST 端点');
  }

  if (request.method === 'PUT') {
    if (parsed.search !== '') {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'PUT 端点不允许携带查询参数');
    }
    if (PR_MERGE_PATH_PATTERN.test(pathname)) {
      const body = parseJsonObjectBody(request.body, maxRequestBytes);
      validateMergeBody(body);
      return parsed;
    }
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '禁止访问非白名单 GitHub App PUT 端点');
  }

  throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '不支持的 HTTP 方法');
}

async function readResponseTextBounded(
  response: GitHubAppsFetchResponseLike,
  maxResponseBytes: number,
  timeoutController: AbortController,
  combinedSignal: AbortSignal,
): Promise<string> {
  const contentLengthRaw = response.headers?.get('content-length');
  if (contentLengthRaw && /^\d+$/.test(contentLengthRaw.trim())) {
    const declaredBytes = Number.parseInt(contentLengthRaw.trim(), 10);
    if (declaredBytes > maxResponseBytes) {
      timeoutController.abort();
      if (response.body) {
        try {
          await response.body.cancel();
        } catch {
          // ignore
        }
      }
      throw new GitHubAppSecurityError('UPSTREAM_ERROR', 'GitHub API 响应超出安全大小上限');
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxResponseBytes) {
            chunks.length = 0;
            timeoutController.abort();
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            throw new GitHubAppSecurityError('UPSTREAM_ERROR', 'GitHub API 响应超出安全大小上限');
          }
          chunks.push(value);
        }
      }
      return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
    } catch (error) {
      if (error instanceof GitHubAppSecurityError) throw error;
      if (isAbortError(error, combinedSignal)) {
        throw new GitHubAppSecurityError('UPSTREAM_ERROR', '读取 GitHub API 响应超时，请稍后重试');
      }
      throw new GitHubAppSecurityError('UPSTREAM_ERROR', '读取 GitHub API 响应失败，请稍后重试');
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch (error) {
    if (isAbortError(error, combinedSignal)) {
      throw new GitHubAppSecurityError('UPSTREAM_ERROR', '读取 GitHub API 响应超时，请稍后重试');
    }
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', '读取 GitHub API 响应失败，请稍后重试');
  }
  if (Buffer.byteLength(bodyText, 'utf8') > maxResponseBytes) {
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', 'GitHub API 响应超出安全大小上限');
  }
  return bodyText;
}

function isAbortError(error: unknown, combinedSignal: AbortSignal): boolean {
  if (combinedSignal.aborted) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return false;
}

/**
 * Factory creating a restricted real `GitHubHttpClient` for `GitHubAppsCredentialService`
 * and `GitHubBotSetupService`, ready for composition by Track A.
 *
 * Security invariants:
 * - Fail-closed unless `enabled: true`.
 * - Fixed official origin (`https://api.github.com`), zero redirects (`redirect: 'error'` +
 *   explicit 3xx / `response.redirected` rejection), `cache: 'no-store'`.
 * - Strict method, path, query, header, and JSON body allowlist + request/response byte limits.
 * - Bounded timeout combining caller `AbortSignal` and internal timeout; all transport/timeout
 *   errors are strictly sanitized so JWTs, installation tokens, or PEMs never leak.
 */
export function createRestrictedGitHubHttpClient(
  options: RestrictedGitHubHttpClientOptions,
): GitHubHttpClient {
  const enabled = options.enabled === true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '受限传输超时配置超出允许范围 (1..60000ms)');
  }
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 64) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '请求体大小上限配置无效');
  }
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 64) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '响应体大小上限配置无效');
  }

  const fetchImpl: GitHubAppsFetchLike =
    options.fetchImpl ?? ((url, init) => fetch(url, init));

  return async (request: GitHubHttpRequest): Promise<GitHubHttpResponse> => {
    if (!enabled) {
      throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '真实 GitHub App 受限传输未启用');
    }

    const parsedUrl = assertAllowedGitHubAppsApiRequest(request, maxRequestBytes);
    const safeHeaders = validateHeaders(request.headers);

    if (request.signal && request.signal.aborted) {
      throw new GitHubAppSecurityError('UPSTREAM_ERROR', '连接 GitHub API 超时或已取消，请稍后重试');
    }

    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(() => {
      timeoutController.abort();
    }, timeoutMs);
    const combinedSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutController.signal])
      : timeoutController.signal;

    let response: GitHubAppsFetchResponseLike;
    let bodyText: string;
    try {
      try {
        response = await fetchImpl(parsedUrl.toString(), {
          method: request.method,
          headers: safeHeaders,
          body: request.body,
          redirect: 'error',
          cache: 'no-store',
          signal: combinedSignal,
        });
      } catch (error) {
        if (isAbortError(error, combinedSignal)) {
          throw new GitHubAppSecurityError('UPSTREAM_ERROR', '连接 GitHub API 超时，请稍后重试');
        }
        throw new GitHubAppSecurityError('UPSTREAM_ERROR', '连接 GitHub API 失败，请稍后重试');
      }

      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        timeoutController.abort();
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            // ignore
          }
        }
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'GitHub API 返回了不允许的重定向');
      }

      bodyText = await readResponseTextBounded(
        response,
        maxResponseBytes,
        timeoutController,
        combinedSignal,
      );
    } finally {
      clearTimeout(timeoutHandle);
    }

    return {
      status: response.status,
      redirected: false,
      async json(): Promise<unknown> {
        try {
          return JSON.parse(bodyText);
        } catch {
          throw new GitHubAppSecurityError('UPSTREAM_ERROR', '无法解析 GitHub API JSON 响应');
        }
      },
    };
  };
}
