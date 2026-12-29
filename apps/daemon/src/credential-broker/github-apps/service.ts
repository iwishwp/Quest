import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { callGitHubApi, GITHUB_API_ORIGIN, GITHUB_API_VERSION, verifyGitHubAppInstallation } from './github-api.js';
import { importTrustedPem } from './pem-import.js';
import {
  assertIsolationBoundary,
  redactSecrets,
  validateNonEmptyString,
  validatePositiveSafeInt,
  validateRepositoryFullName,
  validateSha,
} from './policy.js';
import { GitHubAppBindingStore } from './store.js';
import { InstallationTokenManager } from './token-manager.js';
import {
  GitHubAppSecurityError,
  type AuditEntry,
  type ExpectedGitHubAppTarget,
  type ExecutorMergeGrant,
  type GitHubAppRole,
  type GitHubHttpClient,
  type IndependentReviewRequest,
  type IndependentReviewResult,
  type PlatformIsolationContext,
  type PublicGitHubAppBinding,
  type ReviewerCheckPublishRequest,
  type ReviewerCheckPublishResult,
  type Transport,
} from './types.js';

export interface GitHubAppsCredentialServiceOptions {
  readonly isolation: PlatformIsolationContext;
  readonly http: GitHubHttpClient;
  readonly now?: () => number;
}

export interface ImportAndBindRequest {
  readonly profileId: string;
  readonly role: GitHubAppRole;
  readonly pemSource: unknown;
  readonly target: ExpectedGitHubAppTarget;
  readonly userConfirmedReplace?: boolean;
}

export interface RotateBindingKeyRequest {
  readonly bindingId: string;
  readonly pemSource: unknown;
  readonly target: ExpectedGitHubAppTarget;
  readonly userConfirmedReplace: boolean;
}

export const INDEPENDENT_REVIEW_CHECK_NAME = 'Quest Independent Review';
const INDEPENDENT_REVIEW_EVIDENCE_SCHEMA = 'quest.independent-review.v1';
const VALID_MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);
const DEFINITIVE_FAILED_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
]);

interface IndependentReviewEvidence {
  readonly schema: typeof INDEPENDENT_REVIEW_EVIDENCE_SCHEMA;
  readonly provider: 'github';
  readonly origin: 'https://github.com';
  readonly repository: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly reviewerProfileId: string;
  readonly reviewerBindingId: string;
  readonly reviewerAppId: number;
  readonly reviewerAppNodeId: string;
  readonly reviewerBotNodeId: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseIndependentReviewEvidence(raw: unknown): IndependentReviewEvidence | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const obj = asRecord(parsed);
  if (!obj || obj.schema !== INDEPENDENT_REVIEW_EVIDENCE_SCHEMA) return undefined;
  if (obj.provider !== 'github' || obj.origin !== 'https://github.com') return undefined;
  if (
    typeof obj.repository !== 'string' ||
    typeof obj.repositoryId !== 'string' ||
    typeof obj.number !== 'number' ||
    !Number.isSafeInteger(obj.number) ||
    obj.number <= 0 ||
    typeof obj.baseRef !== 'string' ||
    !obj.baseRef.trim() ||
    typeof obj.baseSha !== 'string' ||
    typeof obj.headSha !== 'string' ||
    typeof obj.taskId !== 'string' ||
    !obj.taskId.trim() ||
    typeof obj.executorProfileId !== 'string' ||
    !obj.executorProfileId.trim() ||
    typeof obj.reviewerProfileId !== 'string' ||
    !obj.reviewerProfileId.trim() ||
    typeof obj.reviewerBindingId !== 'string' ||
    !obj.reviewerBindingId.trim() ||
    typeof obj.reviewerAppId !== 'number' ||
    !Number.isSafeInteger(obj.reviewerAppId) ||
    obj.reviewerAppId <= 0 ||
    typeof obj.reviewerAppNodeId !== 'string' ||
    !obj.reviewerAppNodeId.trim() ||
    typeof obj.reviewerBotNodeId !== 'string' ||
    !obj.reviewerBotNodeId.trim()
  ) {
    return undefined;
  }
  return obj as unknown as IndependentReviewEvidence;
}

/**
 * Isolated GitHub Apps credential service for Quest M3.6.6 (C-line).
 *
 * Security invariants:
 * - Private keys (PEM / KeyObject), JWTs, and installation tokens never leave this service.
 * - No general-purpose signing, arbitrary URL forwarding, or arbitrary file-path PEM import.
 * - Enforces platform isolation boundary, 1:1 Profile-to-App binding, least-privilege permissions,
 *   immutable GitHub IDs, and strict executor/reviewer identity separation.
 */
export class GitHubAppsCredentialService {
  readonly #isolation: PlatformIsolationContext;
  readonly #http: GitHubHttpClient;
  readonly #now: () => number;
  readonly #store: GitHubAppBindingStore;
  readonly #tokenManager: InstallationTokenManager;
  readonly #audit: AuditEntry[] = [];

  constructor(options: GitHubAppsCredentialServiceOptions) {
    this.#isolation = Object.freeze({ ...options.isolation });
    this.#http = options.http;
    this.#now = options.now ?? (() => Date.now());
    let tokenManager!: InstallationTokenManager;
    this.#store = new GitHubAppBindingStore({
      onInvalidate: (bindingId) => tokenManager.invalidateBinding(bindingId),
    });
    tokenManager = new InstallationTokenManager({
      store: this.#store,
      http: this.#http,
      now: this.#now,
    });
    this.#tokenManager = tokenManager;
  }

  #recordAudit(entry: Omit<AuditEntry, 'timestamp'>): void {
    this.#audit.push(
      Object.freeze({
        ...entry,
        reasonCode: redactSecrets(entry.reasonCode),
        timestamp: new Date(this.#now()).toISOString(),
      }),
    );
  }

  #assertIsolation(action: AuditEntry['action'], meta?: Partial<AuditEntry>): void {
    try {
      assertIsolationBoundary(this.#isolation);
    } catch (error) {
      this.#recordAudit({
        action,
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'ISOLATION_UNAVAILABLE',
        ...meta,
      });
      throw error;
    }
  }

  getIsolationContext(): PlatformIsolationContext {
    return this.#isolation;
  }

  getBinding(bindingId: string): PublicGitHubAppBinding | undefined {
    return this.#store.getBinding(bindingId);
  }

  getActiveBindingByProfile(profileId: string): PublicGitHubAppBinding | undefined {
    return this.#store.getActiveBindingByProfile(profileId);
  }

  listBindings(): readonly PublicGitHubAppBinding[] {
    return this.#store.listBindings();
  }

  getAuditLog(): readonly AuditEntry[] {
    return Object.freeze([...this.#audit]);
  }

  async importAndBind(request: ImportAndBindRequest): Promise<{
    readonly binding: PublicGitHubAppBinding;
    readonly replacedBindingId?: string;
    readonly previousPublicKeyFingerprint?: string;
  }> {
    this.#assertIsolation('import_bind', {
      profileId: request.profileId,
      role: request.role,
    });

    try {
      const imported = await importTrustedPem(request.pemSource);
      const snapshot = await verifyGitHubAppInstallation(this.#http, {
        role: request.role,
        privateKey: imported.privateKey,
        target: request.target,
        nowMs: this.#now(),
      });

      const saved = this.#store.saveBinding({
        profileId: request.profileId,
        role: request.role,
        snapshot,
        privateKey: imported.privateKey,
        publicKeyFingerprint: imported.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: imported.shouldRemindUserToHandleDownload,
        userConfirmedReplace: request.userConfirmedReplace,
        nowIso: new Date(this.#now()).toISOString(),
      });

      this.#recordAudit({
        action: 'import_bind',
        outcome: 'allowed',
        reasonCode: 'OK',
        profileId: saved.binding.profileId,
        role: saved.binding.role,
        bindingId: saved.binding.bindingId,
        repository: saved.binding.repositories.map((r) => r.fullName).join(','),
      });
      return saved;
    } catch (error) {
      this.#recordAudit({
        action: 'import_bind',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'IMPORT_FAILED',
        profileId: request.profileId,
        role: request.role,
      });
      throw error;
    }
  }

  async rotateBindingKey(request: RotateBindingKeyRequest): Promise<{
    readonly binding: PublicGitHubAppBinding;
    readonly previousPublicKeyFingerprint: string;
    readonly gitHubRevocationPrompt: string;
  }> {
    const existing = this.#store.getBinding(request.bindingId);
    this.#assertIsolation('rotate_key', {
      bindingId: request.bindingId,
      profileId: existing?.profileId,
      role: existing?.role,
    });

    try {
      if (!request.userConfirmedReplace) {
        throw new GitHubAppSecurityError('CONFIRMATION_REQUIRED', '轮换私钥需要用户明确确认');
      }
      if (!existing || existing.status !== 'active') {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '仅可轮换活跃绑定的私钥');
      }

      const imported = await importTrustedPem(request.pemSource);
      const snapshot = await verifyGitHubAppInstallation(this.#http, {
        role: existing.role,
        privateKey: imported.privateKey,
        target: {
          ...request.target,
          expectedAppId: existing.appId,
          expectedOwnerNodeId: existing.owner.nodeId,
        },
        nowMs: this.#now(),
      });

      const rotated = this.#store.rotateKey({
        bindingId: request.bindingId,
        snapshot,
        privateKey: imported.privateKey,
        publicKeyFingerprint: imported.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: imported.shouldRemindUserToHandleDownload,
        userConfirmedReplace: request.userConfirmedReplace,
        nowIso: new Date(this.#now()).toISOString(),
      });

      this.#recordAudit({
        action: 'rotate_key',
        outcome: 'allowed',
        reasonCode: 'OK',
        profileId: rotated.binding.profileId,
        role: rotated.binding.role,
        bindingId: rotated.binding.bindingId,
      });
      return rotated;
    } catch (error) {
      this.#recordAudit({
        action: 'rotate_key',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'ROTATE_FAILED',
        profileId: existing?.profileId,
        role: existing?.role,
        bindingId: request.bindingId,
      });
      throw error;
    }
  }

  disableBinding(bindingId: string): PublicGitHubAppBinding {
    const existing = this.#store.getBinding(bindingId);
    this.#assertIsolation('disable_binding', {
      bindingId,
      profileId: existing?.profileId,
      role: existing?.role,
    });
    const binding = this.#store.disableBinding(bindingId, new Date(this.#now()).toISOString());
    this.#recordAudit({
      action: 'disable_binding',
      outcome: 'allowed',
      reasonCode: 'OK',
      profileId: binding.profileId,
      role: binding.role,
      bindingId: binding.bindingId,
    });
    return binding;
  }

  unbindBinding(bindingId: string): {
    readonly binding: PublicGitHubAppBinding;
    readonly gitHubRevocationPrompt: string;
  } {
    const existing = this.#store.getBinding(bindingId);
    this.#assertIsolation('unbind_binding', {
      bindingId,
      profileId: existing?.profileId,
      role: existing?.role,
    });
    const result = this.#store.unbindBinding(bindingId, new Date(this.#now()).toISOString());
    this.#recordAudit({
      action: 'unbind_binding',
      outcome: 'allowed',
      reasonCode: 'OK',
      profileId: result.binding.profileId,
      role: result.binding.role,
      bindingId: result.binding.bindingId,
    });
    return result;
  }

  /**
   * Produces a strictly scoped, single-use merge Transport compatible with change-providers/types.ts.
   * Only allows PUT https://api.github.com/repos/{owner}/{repo}/pulls/{number}/merge with exact
   * { sha, merge_method } body for an active executor binding.
   */
  createExecutorMergeTransport(grant: ExecutorMergeGrant): Transport {
    this.#assertIsolation('authorize_executor_merge', {
      profileId: grant.executorProfileId,
      role: 'executor',
      bindingId: grant.bindingId,
      repository: grant.repository,
      pullNumber: grant.number,
      headSha: grant.headSha,
      sessionId: grant.sessionId,
      taskId: grant.taskId,
    });

    try {
      if (grant.provider !== 'github' || grant.origin !== 'https://github.com') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅支持 github.com 的执行者合入授权');
      }
      const repository = validateRepositoryFullName(grant.repository);
      const pullNumber = validatePositiveSafeInt(grant.number, 'pull number');
      const headSha = validateSha(grant.headSha);
      validateSha(grant.baseSha);
      validateNonEmptyString(grant.baseRef, 'baseRef');
      validateNonEmptyString(grant.title, 'title');
      validateNonEmptyString(grant.review, 'review');
      validateNonEmptyString(grant.impact, 'impact');
      if (grant.independentReview !== 'passed') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '独立审查未通过，拒绝签发合入能力');
      }
      if (!VALID_MERGE_METHODS.has(grant.githubMergeMethod)) {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '不支持的 GitHub 合入方式');
      }
      if (grant.humanId === grant.executorId) {
        throw new GitHubAppSecurityError('SEPARATION_VIOLATION', '批准人与执行者身份不得相同');
      }

      try {
        grant.assertSessionLive();
      } catch {
        throw new GitHubAppSecurityError('SESSION_INVALID', '会话已失效，拒绝签发合入能力');
      }

      const binding = this.#store.getBinding(grant.bindingId);
      if (!binding || binding.status !== 'active') {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '执行者 GitHub App 绑定不存在或已失效');
      }
      if (binding.role !== 'executor') {
        throw new GitHubAppSecurityError('ROLE_VIOLATION', '非执行者角色（如明鉴）禁止获取合入能力');
      }
      if (binding.profileId !== grant.executorProfileId || binding.botNodeId !== grant.executorId) {
        throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '执行者 Profile 或 Bot immutable ID 与绑定不匹配');
      }
      if (grant.bindingVersion !== undefined && binding.version !== grant.bindingVersion) {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '绑定版本已变更，请重新授权');
      }

      const repoBinding = binding.repositories.find(
        (repo) => repo.fullName === repository && repo.nodeId === grant.repositoryId,
      );
      if (!repoBinding) {
        throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '目标仓库不在执行者绑定授权范围内');
      }

      const pinnedVersion = binding.version;
      const pinnedFingerprint = binding.publicKeyFingerprint;
      const [owner, repoName] = repository.split('/');
      const expectedUrl = `${GITHUB_API_ORIGIN}/repos/${owner}/${repoName}/pulls/${pullNumber}/merge`;
      let consumed = false;

      this.#recordAudit({
        action: 'authorize_executor_merge',
        outcome: 'allowed',
        reasonCode: 'OK',
        profileId: binding.profileId,
        role: binding.role,
        bindingId: binding.bindingId,
        repository,
        pullNumber,
        headSha,
        sessionId: grant.sessionId,
        taskId: grant.taskId,
      });

      return async (req) => {
        // Pre-send definitive rejections MUST throw ChangeWriteRejected (no write sent).
        const rejectBeforeSend = (reasonCode: string, message: string): never => {
          this.#recordAudit({
            action: 'execute_executor_merge',
            outcome: 'denied',
            reasonCode,
            profileId: binding.profileId,
            role: binding.role,
            bindingId: binding.bindingId,
            repository,
            pullNumber,
            headSha,
            sessionId: grant.sessionId,
            taskId: grant.taskId,
          });
          throw new ChangeWriteRejected(message);
        };

        const assertLivePreSend = () => {
          try {
            assertIsolationBoundary(this.#isolation);
          } catch {
            rejectBeforeSend('ISOLATION_UNAVAILABLE', '隔离边界不可用，拒绝合入');
          }
          if (req.signal.aborted) {
            rejectBeforeSend('REQUEST_ABORTED', '合入请求在发送前已超时或取消');
          }
          try {
            grant.assertSessionLive();
          } catch {
            rejectBeforeSend('SESSION_INVALID', '会话已失效，阻止发出合入请求');
          }
          const liveBinding = this.#store.getBinding(grant.bindingId);
          const stillAuthorizedRepo = liveBinding?.repositories.some(
            (repo) => repo.fullName === repository && repo.nodeId === grant.repositoryId,
          );
          if (
            !liveBinding ||
            liveBinding.status !== 'active' ||
            liveBinding.role !== 'executor' ||
            liveBinding.profileId !== grant.executorProfileId ||
            liveBinding.botNodeId !== grant.executorId ||
            liveBinding.version !== pinnedVersion ||
            liveBinding.publicKeyFingerprint !== pinnedFingerprint ||
            !stillAuthorizedRepo
          ) {
            rejectBeforeSend('BINDING_NOT_ACTIVE', '执行者绑定已变更、停用或解绑，阻止合入');
          }
        };

        if (consumed) {
          rejectBeforeSend('GRANT_CONSUMED', '一次性合入授权已消费，禁止重放');
        }
        if (
          req.method !== 'PUT' ||
          req.url !== expectedUrl ||
          req.redirect !== 'error' ||
          req.cache !== 'no-store'
        ) {
          rejectBeforeSend('REQUEST_FORBIDDEN', '仅允许向已授权 PR 合入端点发起 PUT 请求');
        }
        if (
          !req.body ||
          typeof req.body !== 'object' ||
          Array.isArray(req.body) ||
          Object.keys(req.body).length !== 2 ||
          req.body.sha !== headSha ||
          req.body.merge_method !== grant.githubMergeMethod
        ) {
          rejectBeforeSend('REQUEST_FORBIDDEN', '合入请求体与已授权版本或合入方式不匹配');
        }

        assertLivePreSend();

        // Exclusive consumption BEFORE the first await prevents concurrent double-merge races.
        consumed = true;
        let dispatched = false;

        let response;
        try {
          response = await this.#tokenManager.withInstallationToken(
            {
              bindingId: grant.bindingId,
              expectedVersion: pinnedVersion,
              expectedFingerprint: pinnedFingerprint,
              repositoryFullName: repository,
              repositoryNodeId: grant.repositoryId,
              permissions: { contents: 'write', pull_requests: 'write' },
            },
            async ({ token }) => {
              // Re-verify isolation, abort signal, session, binding version, and revocation right before dispatch.
              assertLivePreSend();
              dispatched = true;

              return this.#http({
                url: expectedUrl,
                method: 'PUT',
                headers: {
                  Accept: 'application/vnd.github+json',
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
                  'X-GitHub-Api-Version': GITHUB_API_VERSION,
                  'User-Agent': 'Quest-Credential-Broker/1.0',
                },
                body: JSON.stringify({ sha: headSha, merge_method: grant.githubMergeMethod }),
                redirect: 'error',
                cache: 'no-store',
                signal: req.signal,
              });
            },
          );
        } catch (error) {
          if (error instanceof ChangeWriteRejected) throw error;
          if (!dispatched) {
            rejectBeforeSend(
              error instanceof GitHubAppSecurityError ? error.code : 'TOKEN_UNAVAILABLE',
              '无法获取受限安装令牌，未发出合入请求',
            );
          }
          this.#recordAudit({
            action: 'execute_executor_merge',
            outcome: 'failed',
            reasonCode: 'DISPATCH_UNCERTAIN',
            profileId: binding.profileId,
            role: binding.role,
            bindingId: binding.bindingId,
            repository,
            pullNumber,
            headSha,
            sessionId: grant.sessionId,
            taskId: grant.taskId,
          });
          // Once dispatched, do NOT throw ChangeWriteRejected; caller must reconcile via readback.
          throw new Error('合入请求结果未确认，请刷新核实');
        }

        this.#recordAudit({
          action: 'execute_executor_merge',
          outcome: response.status === 200 ? 'allowed' : 'failed',
          reasonCode: `HTTP_${response.status}`,
          profileId: binding.profileId,
          role: binding.role,
          bindingId: binding.bindingId,
          repository,
          pullNumber,
          headSha,
          sessionId: grant.sessionId,
          taskId: grant.taskId,
        });

        return {
          status: response.status,
          redirected: response.redirected,
          json: () => response.json(),
        };
      };
    } catch (error) {
      this.#recordAudit({
        action: 'authorize_executor_merge',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'AUTHORIZE_FAILED',
        profileId: grant.executorProfileId,
        role: 'executor',
        bindingId: grant.bindingId,
        repository: grant.repository,
        pullNumber: grant.number,
        headSha: grant.headSha,
        sessionId: grant.sessionId,
        taskId: grant.taskId,
      });
      throw error;
    }
  }

  /**
   * Verifies that an independent review check-run on GitHub originated from the bound
   * reviewer GitHub App (明鉴), enforcing strict identity separation from the executor (公输)
   * and the human approver.
   */
  async verifyIndependentReview(
    request: IndependentReviewRequest,
  ): Promise<IndependentReviewResult | undefined> {
    this.#assertIsolation('verify_independent_review', {
      profileId: request.reviewerProfileId,
      role: 'reviewer',
      bindingId: request.reviewerBindingId,
      repository: request.version.repository,
      pullNumber: request.version.number,
      headSha: request.version.headSha,
      taskId: request.taskId,
    });

    try {
      const { version } = request;
      if (version.provider !== 'github' || version.origin !== 'https://github.com') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅支持核对 github.com 独立审查来源');
      }
      const repository = validateRepositoryFullName(version.repository);
      const headSha = validateSha(version.headSha);
      const baseSha = validateSha(version.baseSha);
      const baseRef = validateNonEmptyString(version.baseRef, 'baseRef');
      const pullNumber = validatePositiveSafeInt(version.number, 'pull number');
      const taskId = validateNonEmptyString(request.taskId, 'taskId');
      const expectedCheckName = request.checkName ?? INDEPENDENT_REVIEW_CHECK_NAME;
      if (expectedCheckName !== INDEPENDENT_REVIEW_CHECK_NAME) {
        throw new GitHubAppSecurityError(
          'REQUEST_FORBIDDEN',
          `独立审查检查名必须固定为 ${INDEPENDENT_REVIEW_CHECK_NAME}`,
        );
      }

      // Enforce ADR 0006 strict separation between executor and independent reviewer
      if (request.reviewerProfileId === request.executorProfileId) {
        throw new GitHubAppSecurityError(
          'SEPARATION_VIOLATION',
          '实现者与独立审查者不得为同一 AgentProfile（换基座也不允许自审）',
        );
      }

      const reviewerBinding = this.#store.getBinding(request.reviewerBindingId);
      if (!reviewerBinding || reviewerBinding.status !== 'active') {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '独立审查者 GitHub App 绑定未启用');
      }
      if (reviewerBinding.role !== 'reviewer') {
        throw new GitHubAppSecurityError('ROLE_VIOLATION', '独立审查来源必须绑定为 reviewer 角色');
      }
      if (reviewerBinding.profileId !== request.reviewerProfileId) {
        throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '独立审查者 Profile 与绑定不一致');
      }
      if (
        reviewerBinding.botNodeId === request.executorId ||
        reviewerBinding.botNodeId === request.humanId
      ) {
        throw new GitHubAppSecurityError(
          'SEPARATION_VIOLATION',
          '独立审查者 Bot 身份不得与执行者或批准人相同',
        );
      }

      const executorBinding = this.#store.getActiveBindingByProfile(request.executorProfileId);
      if (
        executorBinding &&
        (executorBinding.appId === reviewerBinding.appId ||
          executorBinding.appNodeId === reviewerBinding.appNodeId ||
          executorBinding.botNodeId === reviewerBinding.botNodeId)
      ) {
        throw new GitHubAppSecurityError(
          'SEPARATION_VIOLATION',
          '执行者与独立审查者不得共用同一 GitHub App',
        );
      }

      const [owner, repoName] = repository.split('/');
      const raw = await this.#tokenManager.withInstallationToken(
        {
          bindingId: reviewerBinding.bindingId,
          expectedVersion: reviewerBinding.version,
          expectedFingerprint: reviewerBinding.publicKeyFingerprint,
          repositoryFullName: repository,
          repositoryNodeId: version.repositoryId,
          permissions: { checks: 'read', pull_requests: 'read' },
          requireCheckWrite: false,
        },
        async ({ token }) =>
          callGitHubApi(this.#http, {
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(expectedCheckName)}&per_page=100`,
            method: 'GET',
            bearerToken: token,
            expectedStatuses: [200],
          }),
      );

      const payload = asRecord(raw);
      const totalCount = payload?.total_count;
      const runs = Array.isArray(payload?.check_runs) ? payload.check_runs : undefined;
      if (
        !runs ||
        typeof totalCount !== 'number' ||
        !Number.isSafeInteger(totalCount) ||
        totalCount < 0 ||
        runs.length < totalCount
      ) {
        this.#recordAudit({
          action: 'verify_independent_review',
          outcome: 'denied',
          reasonCode: 'REVIEW_PAGINATION_INCOMPLETE',
          profileId: reviewerBinding.profileId,
          role: reviewerBinding.role,
          bindingId: reviewerBinding.bindingId,
          repository,
          pullNumber,
          headSha,
          taskId,
        });
        return undefined;
      }

      // Match ALL check runs (including queued/in_progress!) authored by the bound reviewer App
      // with the fixed check name for this commit, so an unfinished newer round can never fall back
      // to an older completed pass.
      const reviewerRuns = runs
        .map(asRecord)
        .filter((run): run is Record<string, unknown> => {
          if (!run) return false;
          const app = asRecord(run.app);
          if (!app) return false;
          if (app.id !== reviewerBinding.appId || app.node_id !== reviewerBinding.appNodeId) {
            return false;
          }
          if (run.head_sha !== headSha || run.name !== expectedCheckName) {
            return false;
          }
          // Ignore runs explicitly bound to a different PR/task on the same headSha;
          // keep runs for this (repo, PR, task) OR runs with missing/unparseable evidence
          // so ambiguous/unfinished latest runs block stale reuse.
          const evidence = parseIndependentReviewEvidence(run.external_id);
          if (
            evidence &&
            (evidence.repository !== repository ||
              evidence.repositoryId !== version.repositoryId ||
              evidence.number !== pullNumber ||
              evidence.taskId !== taskId)
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));

      const latest = reviewerRuns[0];
      if (!latest) {
        this.#recordAudit({
          action: 'verify_independent_review',
          outcome: 'denied',
          reasonCode: 'REVIEW_CHECK_NOT_FOUND',
          profileId: reviewerBinding.profileId,
          role: reviewerBinding.role,
          bindingId: reviewerBinding.bindingId,
          repository,
          pullNumber,
          headSha,
          taskId,
        });
        return undefined;
      }

      if (latest.status !== 'completed') {
        this.#recordAudit({
          action: 'verify_independent_review',
          outcome: 'denied',
          reasonCode: 'REVIEW_IN_PROGRESS',
          profileId: reviewerBinding.profileId,
          role: reviewerBinding.role,
          bindingId: reviewerBinding.bindingId,
          repository,
          pullNumber,
          headSha,
          taskId,
        });
        return undefined;
      }

      const evidence = parseIndependentReviewEvidence(latest.external_id);
      if (
        !evidence ||
        evidence.provider !== 'github' ||
        evidence.origin !== 'https://github.com' ||
        evidence.repository !== repository ||
        evidence.repositoryId !== version.repositoryId ||
        evidence.number !== pullNumber ||
        evidence.baseRef !== baseRef ||
        evidence.baseSha !== baseSha ||
        evidence.headSha !== headSha ||
        evidence.taskId !== taskId ||
        evidence.executorProfileId !== request.executorProfileId ||
        evidence.reviewerProfileId !== reviewerBinding.profileId ||
        evidence.reviewerBindingId !== reviewerBinding.bindingId ||
        evidence.reviewerAppId !== reviewerBinding.appId ||
        evidence.reviewerAppNodeId !== reviewerBinding.appNodeId ||
        evidence.reviewerBotNodeId !== reviewerBinding.botNodeId
      ) {
        this.#recordAudit({
          action: 'verify_independent_review',
          outcome: 'denied',
          reasonCode: 'REVIEW_EVIDENCE_MISMATCH',
          profileId: reviewerBinding.profileId,
          role: reviewerBinding.role,
          bindingId: reviewerBinding.bindingId,
          repository,
          pullNumber,
          headSha,
          taskId,
        });
        return undefined;
      }

      const checkRunId = validatePositiveSafeInt(latest.id, 'check_run.id');
      const output = asRecord(latest.output);
      const review = typeof output?.summary === 'string' ? output.summary.trim() : '';
      const impact = typeof output?.text === 'string' ? output.text.trim() : '';
      if (!review || !impact) {
        this.#recordAudit({
          action: 'verify_independent_review',
          outcome: 'denied',
          reasonCode: 'REVIEW_CONTENT_INCOMPLETE',
          profileId: reviewerBinding.profileId,
          role: reviewerBinding.role,
          bindingId: reviewerBinding.bindingId,
          repository,
          pullNumber,
          headSha,
          taskId,
        });
        return undefined;
      }

      let independentReview: 'passed' | 'failed';
      if (latest.conclusion === 'success') {
        independentReview = 'passed';
      } else if (typeof latest.conclusion === 'string' && DEFINITIVE_FAILED_CONCLUSIONS.has(latest.conclusion)) {
        independentReview = 'failed';
      } else {
        this.#recordAudit({
          action: 'verify_independent_review',
          outcome: 'denied',
          reasonCode: 'REVIEW_CONCLUSION_INVALID',
          profileId: reviewerBinding.profileId,
          role: reviewerBinding.role,
          bindingId: reviewerBinding.bindingId,
          repository,
          pullNumber,
          headSha,
          taskId,
        });
        return undefined;
      }

      this.#recordAudit({
        action: 'verify_independent_review',
        outcome: 'allowed',
        reasonCode: independentReview === 'passed' ? 'REVIEW_PASSED' : 'REVIEW_FAILED',
        profileId: reviewerBinding.profileId,
        role: reviewerBinding.role,
        bindingId: reviewerBinding.bindingId,
        repository: evidence.repository,
        pullNumber: evidence.number,
        headSha: evidence.headSha,
        taskId: evidence.taskId,
      });

      // Construct returned scope exclusively from verified evidence (never echo request.version blindly).
      return {
        provider: evidence.provider,
        origin: evidence.origin,
        repository: evidence.repository,
        repositoryId: evidence.repositoryId,
        number: evidence.number,
        baseRef: evidence.baseRef,
        baseSha: evidence.baseSha,
        headSha: evidence.headSha,
        independentReview,
        review,
        impact,
        reviewerProfileId: evidence.reviewerProfileId,
        reviewerBindingId: evidence.reviewerBindingId,
        reviewerAppId: evidence.reviewerAppId,
        reviewerAppNodeId: evidence.reviewerAppNodeId,
        reviewerBotNodeId: evidence.reviewerBotNodeId,
        checkRunId,
      };
    } catch (error) {
      this.#recordAudit({
        action: 'verify_independent_review',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'REVIEW_VERIFY_FAILED',
        profileId: request.reviewerProfileId,
        role: 'reviewer',
        bindingId: request.reviewerBindingId,
        repository: request.version.repository,
        pullNumber: request.version.number,
        headSha: request.version.headSha,
        taskId: request.taskId,
      });
      throw error;
    }
  }

  /**
   * Scoped capability for the independent reviewer (明鉴) to publish a check run
   * for a specific reviewed commit. Strictly forbids executor bindings or self-review.
   */
  async publishReviewerCheckRun(
    request: ReviewerCheckPublishRequest,
  ): Promise<ReviewerCheckPublishResult> {
    this.#assertIsolation('publish_reviewer_check', {
      profileId: request.reviewerProfileId,
      role: 'reviewer',
      bindingId: request.reviewerBindingId,
      repository: request.version.repository,
      pullNumber: request.version.number,
      headSha: request.version.headSha,
      sessionId: request.sessionId,
      taskId: request.taskId,
    });

    try {
      if (request.reviewerProfileId === request.executorProfileId) {
        throw new GitHubAppSecurityError('SEPARATION_VIOLATION', '禁止实现者为自己的任务发布独立审查检查');
      }
      if (request.version.provider !== 'github' || request.version.origin !== 'https://github.com') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅支持向 github.com 发布审查检查');
      }
      const repository = validateRepositoryFullName(request.version.repository);
      const headSha = validateSha(request.version.headSha);
      const baseSha = validateSha(request.version.baseSha);
      const baseRef = validateNonEmptyString(request.version.baseRef, 'baseRef');
      const pullNumber = validatePositiveSafeInt(request.version.number, 'pull number');
      const taskId = validateNonEmptyString(request.taskId, 'taskId');
      const executorProfileId = validateNonEmptyString(request.executorProfileId, 'executorProfileId');
      const name = validateNonEmptyString(request.name, 'check name');
      if (name !== INDEPENDENT_REVIEW_CHECK_NAME) {
        throw new GitHubAppSecurityError(
          'REQUEST_FORBIDDEN',
          `独立审查检查名必须固定为 ${INDEPENDENT_REVIEW_CHECK_NAME}`,
        );
      }
      const reviewSummary = validateNonEmptyString(request.reviewSummary, 'reviewSummary');
      const impactSummary = validateNonEmptyString(request.impactSummary, 'impactSummary');

      const assertReviewerLive = (pinnedVersion: number, pinnedFingerprint: string) => {
        assertIsolationBoundary(this.#isolation);
        try {
          request.assertSessionLive();
        } catch {
          throw new GitHubAppSecurityError('SESSION_INVALID', '会话已失效，拒绝发布审查检查');
        }
        const live = this.#store.getBinding(request.reviewerBindingId);
        if (!live || live.status !== 'active') {
          throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '独立审查者绑定未启用或已失效');
        }
        if (live.role !== 'reviewer') {
          throw new GitHubAppSecurityError('ROLE_VIOLATION', '仅 reviewer 角色允许发布独立审查检查');
        }
        if (live.profileId !== request.reviewerProfileId) {
          throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '审查者 Profile 与绑定不一致');
        }
        const stillAuthorizedRepo = live.repositories.some(
          (repo) => repo.fullName === repository && repo.nodeId === request.version.repositoryId,
        );
        if (
          live.version !== pinnedVersion ||
          live.publicKeyFingerprint !== pinnedFingerprint ||
          !stillAuthorizedRepo
        ) {
          throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '独立审查者绑定已变更、停用或解绑，拒绝发布');
        }
        return live;
      };

      const initialBinding = this.#store.getBinding(request.reviewerBindingId);
      if (!initialBinding || initialBinding.status !== 'active') {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '独立审查者绑定未启用');
      }
      const pinnedVersion = initialBinding.version;
      const pinnedFingerprint = initialBinding.publicKeyFingerprint;
      const binding = assertReviewerLive(pinnedVersion, pinnedFingerprint);

      const evidence: IndependentReviewEvidence = {
        schema: INDEPENDENT_REVIEW_EVIDENCE_SCHEMA,
        provider: 'github',
        origin: 'https://github.com',
        repository,
        repositoryId: request.version.repositoryId,
        number: pullNumber,
        baseRef,
        baseSha,
        headSha,
        taskId,
        executorProfileId,
        reviewerProfileId: binding.profileId,
        reviewerBindingId: binding.bindingId,
        reviewerAppId: binding.appId,
        reviewerAppNodeId: binding.appNodeId,
        reviewerBotNodeId: binding.botNodeId,
      };

      const [owner, repoName] = repository.split('/');
      const created = await this.#tokenManager.withInstallationToken(
        {
          bindingId: binding.bindingId,
          expectedVersion: pinnedVersion,
          expectedFingerprint: pinnedFingerprint,
          repositoryFullName: repository,
          repositoryNodeId: request.version.repositoryId,
          permissions: { checks: 'write', pull_requests: 'read' },
        },
        async ({ token }) => {
          // Re-verify isolation, session, binding version, and revocation right before publishing.
          assertReviewerLive(pinnedVersion, pinnedFingerprint);
          return callGitHubApi(this.#http, {
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/check-runs`,
            method: 'POST',
            bearerToken: token,
            body: {
              name: INDEPENDENT_REVIEW_CHECK_NAME,
              head_sha: headSha,
              external_id: JSON.stringify(evidence),
              status: 'completed',
              conclusion: request.conclusion,
              output: {
                title: INDEPENDENT_REVIEW_CHECK_NAME,
                summary: reviewSummary,
                text: impactSummary,
              },
            },
            expectedStatuses: [201],
          });
        },
      );

      const record = asRecord(created);
      const checkRunId = validatePositiveSafeInt(record?.id, 'check_run.id');
      const htmlUrl = typeof record?.html_url === 'string' ? record.html_url : undefined;

      this.#recordAudit({
        action: 'publish_reviewer_check',
        outcome: 'allowed',
        reasonCode: 'OK',
        profileId: binding.profileId,
        role: binding.role,
        bindingId: binding.bindingId,
        repository,
        pullNumber: request.version.number,
        headSha,
        sessionId: request.sessionId,
        taskId: request.taskId,
      });

      return {
        checkRunId,
        htmlUrl,
        headSha,
        conclusion: request.conclusion,
      };
    } catch (error) {
      this.#recordAudit({
        action: 'publish_reviewer_check',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'PUBLISH_CHECK_FAILED',
        profileId: request.reviewerProfileId,
        role: 'reviewer',
        bindingId: request.reviewerBindingId,
        repository: request.version.repository,
        pullNumber: request.version.number,
        headSha: request.version.headSha,
        sessionId: request.sessionId,
        taskId: request.taskId,
      });
      throw error;
    }
  }
}
