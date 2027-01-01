import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import {
  GITHUB_API_ORIGIN,
  GitHubUserCredentialError,
  type GitHubHttpRequest,
  type GitHubHttpResponse,
  type GitHubHttpTransport,
} from '../github-user/index.js';
import {
  createControlledGitHubDeviceTransport,
  isAllowedGitHubDeviceFlowRequest,
  type ControlledGitHubDeviceTransportOptions,
} from './github-device-transport.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_REQUEST_BYTES = 16 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

const OWNER_SEGMENT = '[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}';
const REPO_SEGMENT = '[A-Za-z0-9._-]{1,100}';
const OWNER_PATTERN = new RegExp(`^${OWNER_SEGMENT}$`);
const REPO_PATTERN = new RegExp(`^${REPO_SEGMENT}$`);
const SHA_PATTERN = /^[0-9a-f]{40}$/;

const PR_REVIEWS_PATH_PATTERN = new RegExp(
  `^/repos/${OWNER_SEGMENT}/${REPO_SEGMENT}/pulls/([1-9]\\d{0,10})/reviews$`,
);
const PR_MERGE_PATH_PATTERN = new RegExp(
  `^/repos/${OWNER_SEGMENT}/${REPO_SEGMENT}/pulls/([1-9]\\d{0,10})/merge$`,
);

const VALID_MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);
const ALLOWED_CHANGE_HEADER_NAMES = new Set([
  'accept',
  'authorization',
  'content-type',
  'x-github-api-version',
  'user-agent',
]);

export interface GitHubChangeFetchResponseLike {
  readonly status: number;
  readonly redirected: boolean;
  readonly headers?: { get(name: string): string | null };
  readonly body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type GitHubChangeFetchLike = (
  input: string,
  init: {
    readonly method: 'GET' | 'POST' | 'PUT';
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: 'error';
    readonly cache: 'no-store';
    readonly signal: AbortSignal;
  },
) => Promise<GitHubChangeFetchResponseLike>;

export interface ControlledGitHubChangeTransportOptions {
  /**
   * Existing controlled Device Flow / `/user` / `/repos/:owner/:repo` transport to reuse.
   * Mutually exclusive with `deviceTransportOptions`.
   */
  readonly deviceTransport?: GitHubHttpTransport;
  /**
   * Options used to construct the reused `createControlledGitHubDeviceTransport`.
   * Mutually exclusive with `deviceTransport`.
   */
  readonly deviceTransportOptions?: ControlledGitHubDeviceTransportOptions;
  /**
   * Independent explicit opt-in for PR change endpoints:
   * - `POST https://api.github.com/graphql` (fixed `QUEST_PULL_QUERY` only)
   * - `POST https://api.github.com/repos/<owner>/<repo>/pulls/<number>/reviews` (`APPROVE` + `commit_id`)
   * - `PUT https://api.github.com/repos/<owner>/<repo>/pulls/<number>/merge` (`sha` + `merge_method`)
   * Defaults to `false` (fail-closed) even when `deviceTransport` is enabled.
   */
  readonly enableChangeTransport?: boolean;
  /**
   * Upper-bound timeout in ms for change requests (default 15,000 ms, max 60,000 ms).
   */
  readonly timeoutMs?: number;
  /**
   * Maximum serialized request body size in UTF-8 bytes for change requests (default 16 KiB).
   */
  readonly maxRequestBytes?: number;
  /**
   * Maximum response body size in UTF-8 bytes for change requests (default 256 KiB, enforced streamingly).
   */
  readonly maxResponseBytes?: number;
  /**
   * Injectable fetch implementation for change endpoints (defaults to global `fetch`).
   */
  readonly fetchImpl?: GitHubChangeFetchLike;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_PATTERN.test(value) && !/^0+$/.test(value);
}

function parseJsonObjectBody(body: string | undefined, maxRequestBytes: number): Record<string, unknown> {
  if (typeof body !== 'string' || body.length === 0) {
    throw new GitHubUserCredentialError('forbidden_change_payload', '受控变更请求必须提供 JSON 请求体');
  }
  if (Buffer.byteLength(body, 'utf8') > maxRequestBytes) {
    throw new GitHubUserCredentialError('forbidden_change_payload', '受控变更请求体超出安全大小上限');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new GitHubUserCredentialError('forbidden_change_payload', '受控变更请求体不是有效的 JSON 对象');
  }
  if (!isPlainRecord(parsed)) {
    throw new GitHubUserCredentialError('forbidden_change_payload', '受控变更请求体必须为 JSON 对象');
  }
  return parsed;
}

function validateQuestPullGraphqlBody(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  if (keys.length !== 2 || body.query !== QUEST_PULL_QUERY || !isPlainRecord(body.variables)) {
    throw new GitHubUserCredentialError('forbidden_change_payload', '受控只读通道仅允许固定 QuestPull 查询文档');
  }
  const variables = body.variables;
  const varKeys = Object.keys(variables);
  if (varKeys.length !== 3) {
    throw new GitHubUserCredentialError('forbidden_change_payload', 'QuestPull 查询变量字段不符合白名单约束');
  }
  const owner = variables.owner;
  const name = variables.name;
  const pullNumber = variables.number;
  if (
    typeof owner !== 'string'
    || !OWNER_PATTERN.test(owner)
    || typeof name !== 'string'
    || !REPO_PATTERN.test(name)
    || name === '.'
    || name === '..'
    || typeof pullNumber !== 'number'
    || !Number.isSafeInteger(pullNumber)
    || pullNumber <= 0
  ) {
    throw new GitHubUserCredentialError('forbidden_change_payload', 'QuestPull 查询变量参数无效');
  }
}

function validateApproveReviewBody(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  if (keys.length !== 2 || body.event !== 'APPROVE' || !isValidSha(body.commit_id)) {
    throw new GitHubUserCredentialError('forbidden_change_payload', 'PR 批准请求体仅允许 event=APPROVE 与有效 commit_id');
  }
}

function validateMergeBody(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  if (
    keys.length !== 2
    || !isValidSha(body.sha)
    || typeof body.merge_method !== 'string'
    || !VALID_MERGE_METHODS.has(body.merge_method)
  ) {
    throw new GitHubUserCredentialError('forbidden_change_payload', 'PR 合入请求体仅允许有效 sha 与 merge_method');
  }
}

function validateChangeHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  if (!isPlainRecord(headers)) {
    throw new GitHubUserCredentialError('invalid_request_policy', '受控变更请求头无效');
  }
  const normalized: Record<string, string> = {};
  const seenLower = new Set<string>();
  let hasAuth = false;
  let hasJsonContentType = false;

  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      throw new GitHubUserCredentialError('invalid_request_policy', '禁止发送重复请求头');
    }
    seenLower.add(lower);
    if (!ALLOWED_CHANGE_HEADER_NAMES.has(lower)) {
      throw new GitHubUserCredentialError('invalid_request_policy', '禁止发送非白名单请求头');
    }
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw new GitHubUserCredentialError('invalid_request_policy', '请求头包含非法控制字符');
    }
    if (lower === 'authorization') {
      if (!/^Bearer\s+[^\s]+$/.test(value)) {
        throw new GitHubUserCredentialError('invalid_request_policy', 'Authorization 请求头格式无效');
      }
      hasAuth = true;
    }
    if (lower === 'content-type' && value.toLowerCase().startsWith('application/json')) {
      hasJsonContentType = true;
    }
    normalized[key] = value;
  }

  if (!hasAuth || !hasJsonContentType) {
    throw new GitHubUserCredentialError('invalid_request_policy', '缺少必需的认证或 JSON 请求头');
  }
  return normalized;
}

/**
 * Validates that a request matches one of the 3 strictly allowlisted GitHub PR change
 * endpoints required by `github-user/transport.ts` and `change-providers/github.ts`:
 * - `POST https://api.github.com/graphql` (fixed `QUEST_PULL_QUERY` + `{ owner, name, number }`)
 * - `POST https://api.github.com/repos/<owner>/<repo>/pulls/<number>/reviews` (`{ event: 'APPROVE', commit_id }`)
 * - `PUT https://api.github.com/repos/<owner>/<repo>/pulls/<number>/merge` (`{ sha, merge_method }`)
 */
export function assertAllowedGitHubChangeRequest(
  request: Pick<GitHubHttpRequest, 'method' | 'url' | 'body' | 'redirect' | 'cache'>,
  maxRequestBytes = DEFAULT_MAX_REQUEST_BYTES,
): URL {
  if (request.redirect !== 'error' || request.cache !== 'no-store') {
    throw new GitHubUserCredentialError('invalid_request_policy', '受控变更传输要求禁用重定向与缓存');
  }
  if (typeof request.url !== 'string' || !request.url || /[\s\r\n\0\\]/.test(request.url)) {
    throw new GitHubUserCredentialError('forbidden_url', '受控变更请求地址格式无效');
  }
  if (/%5c/i.test(request.url) || /%2e/i.test(request.url) || request.url.includes('..')) {
    throw new GitHubUserCredentialError('forbidden_url', '禁止路径穿越或反斜杠编码请求');
  }

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    throw new GitHubUserCredentialError('forbidden_url', '无法解析 GitHub 变更请求地址');
  }

  if (
    parsed.protocol !== 'https:'
    || parsed.origin !== GITHUB_API_ORIGIN
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw new GitHubUserCredentialError('forbidden_url', '仅允许访问官方 https://api.github.com 变更白名单端点');
  }

  const pathname = parsed.pathname;
  if (request.method === 'POST' && pathname === '/graphql') {
    const body = parseJsonObjectBody(request.body, maxRequestBytes);
    validateQuestPullGraphqlBody(body);
    return parsed;
  }
  if (request.method === 'POST' && PR_REVIEWS_PATH_PATTERN.test(pathname)) {
    const body = parseJsonObjectBody(request.body, maxRequestBytes);
    validateApproveReviewBody(body);
    return parsed;
  }
  if (request.method === 'PUT' && PR_MERGE_PATH_PATTERN.test(pathname)) {
    const body = parseJsonObjectBody(request.body, maxRequestBytes);
    validateMergeBody(body);
    return parsed;
  }

  throw new GitHubUserCredentialError('forbidden_url', '禁止通过受控变更传输访问非白名单端点或方法');
}

export function isAllowedGitHubChangeRequest(
  request: Pick<GitHubHttpRequest, 'method' | 'url' | 'body' | 'redirect' | 'cache'>,
  maxRequestBytes = DEFAULT_MAX_REQUEST_BYTES,
): boolean {
  try {
    assertAllowedGitHubChangeRequest(request, maxRequestBytes);
    return true;
  } catch {
    return false;
  }
}

function isAbortError(error: unknown, combinedSignal: AbortSignal): boolean {
  if (combinedSignal.aborted) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return false;
}

async function readResponseTextBounded(
  response: GitHubChangeFetchResponseLike,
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
      throw new GitHubUserCredentialError('response_too_large', 'GitHub 响应超出安全大小上限');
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
            throw new GitHubUserCredentialError('response_too_large', 'GitHub 响应超出安全大小上限');
          }
          chunks.push(value);
        }
      }
      return Buffer.concat(
        chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
      ).toString('utf8');
    } catch (error) {
      if (error instanceof GitHubUserCredentialError) throw error;
      if (isAbortError(error, combinedSignal)) {
        throw new GitHubUserCredentialError('upstream_timeout', '读取 GitHub 官方接口响应超时');
      }
      throw new GitHubUserCredentialError('upstream_network_error', '读取 GitHub 官方接口响应失败');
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
      throw new GitHubUserCredentialError('upstream_timeout', '读取 GitHub 官方接口响应超时');
    }
    throw new GitHubUserCredentialError('upstream_network_error', '读取 GitHub 官方接口响应失败');
  }
  if (Buffer.byteLength(bodyText, 'utf8') > maxResponseBytes) {
    throw new GitHubUserCredentialError('response_too_large', 'GitHub 响应超出安全大小上限');
  }
  return bodyText;
}

/**
 * Composable controlled `GitHubHttpTransport` factory for Track A that:
 * 1. Reuses `createControlledGitHubDeviceTransport` for Device Flow, `GET /user`, and `GET /repos/<owner>/<repo>`.
 * 2. Adds an independently gated (default-disabled) PR change channel strictly limited to:
 *    - `POST https://api.github.com/graphql` (fixed `QUEST_PULL_QUERY` only)
 *    - `POST https://api.github.com/repos/<owner>/<repo>/pulls/<number>/reviews` (`APPROVE` + `commit_id`)
 *    - `PUT https://api.github.com/repos/<owner>/<repo>/pulls/<number>/merge` (`sha` + `merge_method`)
 * 3. Enforces no redirects, bounded timeout, streaming response byte cap, and zero secret echo.
 * 4. Preserves post-dispatch uncertain result semantics: all transport errors throw
 *    `GitHubUserCredentialError` (never `ChangeWriteRejected`), so `change-providers/common.ts`
 *    treats any post-dispatch network/timeout/stream failure as uncertain and requires readback.
 */
export function createControlledGitHubChangeTransport(
  options: ControlledGitHubChangeTransportOptions,
): GitHubHttpTransport {
  const hasDeviceTransport = options.deviceTransport !== undefined;
  const hasDeviceOptions = options.deviceTransportOptions !== undefined;
  if (hasDeviceTransport === hasDeviceOptions) {
    throw new GitHubUserCredentialError(
      'invalid_transport_config',
      '必须且仅可提供 deviceTransport 或 deviceTransportOptions 之一',
    );
  }

  const deviceTransport: GitHubHttpTransport = hasDeviceTransport
    ? options.deviceTransport!
    : createControlledGitHubDeviceTransport(options.deviceTransportOptions!);

  const changeEnabled = options.enableChangeTransport === true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new GitHubUserCredentialError('invalid_transport_config', '受控变更传输超时配置超出允许范围 (1..60000ms)');
  }
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 64) {
    throw new GitHubUserCredentialError('invalid_transport_config', '请求体大小上限配置无效');
  }
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 64) {
    throw new GitHubUserCredentialError('invalid_transport_config', '响应体大小上限配置无效');
  }

  const fetchImpl: GitHubChangeFetchLike =
    options.fetchImpl ?? ((url, init) => fetch(url, init));

  return async (request: GitHubHttpRequest): Promise<GitHubHttpResponse> => {
    // 1. Reuse existing Device Flow / `/user` / `/repos/:owner/:repo` scope unchanged.
    if (isAllowedGitHubDeviceFlowRequest(request.method, request.url)) {
      if (request.method === 'GET' && request.body !== undefined) {
        throw new GitHubUserCredentialError('invalid_request_policy', 'GET 请求不允许携带请求体');
      }
      return deviceTransport(request);
    }

    // 2. Independently gated PR change channel (fail-closed by default).
    if (!changeEnabled) {
      throw new GitHubUserCredentialError(
        'upstream_github_change_transport_disabled',
        '真实 GitHub PR 变更受控传输未启用',
      );
    }

    const parsedUrl = assertAllowedGitHubChangeRequest(request, maxRequestBytes);
    const safeHeaders = validateChangeHeaders(request.headers);

    if (request.signal && request.signal.aborted) {
      throw new GitHubUserCredentialError('upstream_timeout', '连接 GitHub 官方接口超时或已取消');
    }

    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(() => {
      timeoutController.abort();
    }, timeoutMs);
    const combinedSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutController.signal])
      : timeoutController.signal;

    let response: GitHubChangeFetchResponseLike;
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
          throw new GitHubUserCredentialError('upstream_timeout', '连接 GitHub 官方接口超时');
        }
        throw new GitHubUserCredentialError('upstream_network_error', '连接 GitHub 官方接口失败');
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
        throw new GitHubUserCredentialError('redirect_forbidden', 'GitHub 受控传输禁止重定向');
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
          throw new GitHubUserCredentialError('invalid_platform_response', 'GitHub 返回了非 JSON 响应');
        }
      },
    };
  };
}
