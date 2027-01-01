import { createHash, timingSafeEqual } from 'node:crypto';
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
import { GitHubAppBindingStore, type GitHubAppBindingPersistence } from './store.js';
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
  readonly storePersistence?: GitHubAppBindingPersistence;
}

export interface ImportAndBindRequest {
  readonly profileId: string;
  readonly role: GitHubAppRole;
  readonly pemSource: unknown;
  readonly target: ExpectedGitHubAppTarget;
  readonly userConfirmedReplace?: boolean;
  readonly expectedReplacedVersion?: number;
  /**
   * Optional synchronous pre-commit verification hook executed immediately before
   * persisting the new binding (after all PEM/network awaits complete).
   */
  readonly assertBeforeCommit?: () => void | Promise<void>;
}

export interface RotateBindingKeyRequest {
  readonly bindingId: string;
  readonly pemSource: unknown;
  readonly target: ExpectedGitHubAppTarget;
  readonly userConfirmedReplace: boolean;
  readonly expectedVersion?: number;
  /**
   * Optional pre-commit verification hook executed immediately before
   * committing the rotated key (after all PEM/network awaits complete).
   */
  readonly assertBeforeCommit?: () => void | Promise<void>;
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

function computeReviewEvidenceExternalId(evidence: IndependentReviewEvidence): {
  readonly scopeTag: string;
  readonly fullDigest: string;
  readonly externalId: string;
} {
  const scopeTag = createHash('sha256')
    .update(JSON.stringify([evidence.repositoryId, evidence.number, evidence.taskId]))
    .digest('hex')
    .slice(0, 16);
  const fullDigest = createHash('sha256')
    .update(
      JSON.stringify([
        evidence.schema,
        evidence.provider,
        evidence.origin,
        evidence.repository,
        evidence.repositoryId,
        evidence.number,
        evidence.baseRef,
        evidence.baseSha,
        evidence.headSha,
        evidence.taskId,
        evidence.executorProfileId,
        evidence.reviewerProfileId,
        evidence.reviewerBindingId,
        evidence.reviewerAppId,
        evidence.reviewerAppNodeId,
        evidence.reviewerBotNodeId,
      ]),
    )
    .digest('hex');
  return {
    scopeTag,
    fullDigest,
    externalId: `quest-review-v1:${scopeTag}:${fullDigest}`,
  };
}

function parseReviewEvidenceExternalId(raw: unknown): {
  readonly scopeTag: string;
  readonly fullDigest: string;
} | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = /^quest-review-v1:([0-9a-f]{16}):([0-9a-f]{64})$/.exec(raw);
  if (!match) return undefined;
  return { scopeTag: match[1], fullDigest: match[2] };
}

function digestsEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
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
      persistence: options.storePersistence,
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

      // Re-verify isolation and caller authorization right before persisting.
      assertIsolationBoundary(this.#isolation);
      await request.assertBeforeCommit?.();

      const saved = this.#store.saveBinding({
        profileId: request.profileId,
        role: request.role,
        snapshot,
        privateKey: imported.privateKey,
        publicKeyFingerprint: imported.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: imported.shouldRemindUserToHandleDownload,
        userConfirmedReplace: request.userConfirmedReplace,
        expectedReplacedVersion: request.expectedReplacedVersion,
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
      if (request.expectedVersion !== undefined && existing.version !== request.expectedVersion) {
        throw new GitHubAppSecurityError('VERSION_CONFLICT', '目标绑定版本已变更，存在版本冲突，已拒绝轮换');
      }
      const pinnedVersion = existing.version;
      const pinnedProfileId = existing.profileId;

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

      // Re-verify isolation, caller authorization, and unchanged target binding before committing.
      assertIsolationBoundary(this.#isolation);
      await request.assertBeforeCommit?.();
      const liveExisting = this.#store.getBinding(request.bindingId);
      if (
        !liveExisting
        || liveExisting.status !== 'active'
        || liveExisting.profileId !== pinnedProfileId
      ) {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '目标绑定在核验期间已变更或失效，已阻止轮换');
      }
      if (liveExisting.version !== pinnedVersion) {
        throw new GitHubAppSecurityError('VERSION_CONFLICT', '目标绑定在核验期间已更新，存在版本冲突，已阻止轮换');
      }

      const rotated = this.#store.rotateKey({
        bindingId: request.bindingId,
        snapshot,
        privateKey: imported.privateKey,
        publicKeyFingerprint: imported.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: imported.shouldRemindUserToHandleDownload,
        userConfirmedReplace: request.userConfirmedReplace,
        expectedVersion: pinnedVersion,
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

  disableBinding(
    bindingId: string,
    options?: { readonly expectedVersion?: number },
  ): PublicGitHubAppBinding {
    const existing = this.#store.getBinding(bindingId);
    this.#assertIsolation('disable_binding', {
      bindingId,
      profileId: existing?.profileId,
      role: existing?.role,
    });
    const binding = this.#store.disableBinding(
      bindingId,
      new Date(this.#now()).toISOString(),
      { expectedVersion: options?.expectedVersion },
    );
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

  unbindBinding(
    bindingId: string,
    options?: {
      readonly assertBeforeCommit?: () => void;
      readonly expectedVersion?: number;
    },
  ): {
    readonly binding: PublicGitHubAppBinding;
    readonly gitHubRevocationPrompt: string;
  } {
    const existing = this.#store.getBinding(bindingId);
    this.#assertIsolation('unbind_binding', {
      bindingId,
      profileId: existing?.profileId,
      role: existing?.role,
    });
    try {
      options?.assertBeforeCommit?.();
      const result = this.#store.unbindBinding(
        bindingId,
        new Date(this.#now()).toISOString(),
        { expectedVersion: options?.expectedVersion },
      );
      this.#recordAudit({
        action: 'unbind_binding',
        outcome: 'allowed',
        reasonCode: 'OK',
        profileId: result.binding.profileId,
        role: result.binding.role,
        bindingId: result.binding.bindingId,
      });
      return result;
    } catch (error) {
      this.#recordAudit({
        action: 'unbind_binding',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'UNBIND_FAILED',
        profileId: existing?.profileId,
        role: existing?.role,
        bindingId,
      });
      throw error;
    }
  }

  /**
   * Produces a strictly scoped, single-use merge Transport compatible with change-providers/types.ts.
   * Only allows PUT https://api.github.com/repos/{owner}/{repo}/pulls/{number}/merge with exact
   * { sha, merge_method } body for an active executor binding.
   */
  createExecutorMergeTransport(grant: ExecutorMergeGrant): Transport {
    // Snapshot all grant semantics and callbacks upfront so post-call mutations cannot alter behavior.
    const provider = grant.provider;
    const origin = grant.origin;
    const rawRepository = grant.repository;
    const repositoryId = grant.repositoryId;
    const rawPullNumber = grant.number;
    const rawBaseRef = grant.baseRef;
    const rawBaseSha = grant.baseSha;
    const rawHeadSha = grant.headSha;
    const sessionId = grant.sessionId;
    const taskId = grant.taskId;
    const bindingId = grant.bindingId;
    const bindingVersion = grant.bindingVersion;
    const humanId = grant.humanId;
    const executorId = grant.executorId;
    const executorProfileId = grant.executorProfileId;
    const mergeMethod = grant.githubMergeMethod;
    const title = grant.title;
    const review = grant.review;
    const impact = grant.impact;
    const independentReview = grant.independentReview;
    const assertSessionLive = grant.assertSessionLive;
    const verifyBeforeSend = grant.verifyBeforeSend;

    this.#assertIsolation('authorize_executor_merge', {
      profileId: executorProfileId,
      role: 'executor',
      bindingId,
      repository: rawRepository,
      pullNumber: rawPullNumber,
      headSha: rawHeadSha,
      sessionId,
      taskId,
    });

    try {
      if (provider !== 'github' || origin !== 'https://github.com') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅支持 github.com 的执行者合入授权');
      }
      const repository = validateRepositoryFullName(rawRepository);
      const pullNumber = validatePositiveSafeInt(rawPullNumber, 'pull number');
      const headSha = validateSha(rawHeadSha);
      validateSha(rawBaseSha);
      validateNonEmptyString(rawBaseRef, 'baseRef');
      validateNonEmptyString(title, 'title');
      validateNonEmptyString(review, 'review');
      validateNonEmptyString(impact, 'impact');
      if (independentReview !== 'passed') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '独立审查未通过，拒绝签发合入能力');
      }
      if (!VALID_MERGE_METHODS.has(mergeMethod)) {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '不支持的 GitHub 合入方式');
      }
      if (humanId === executorId) {
        throw new GitHubAppSecurityError('SEPARATION_VIOLATION', '批准人与执行者身份不得相同');
      }
      if (typeof assertSessionLive !== 'function') {
        throw new GitHubAppSecurityError('SESSION_INVALID', '缺少有效的会话存活检查函数');
      }

      try {
        assertSessionLive();
      } catch {
        throw new GitHubAppSecurityError('SESSION_INVALID', '会话已失效，拒绝签发合入能力');
      }

      const binding = this.#store.getBinding(bindingId);
      if (!binding || binding.status !== 'active') {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '执行者 GitHub App 绑定不存在或已失效');
      }
      if (binding.role !== 'executor') {
        throw new GitHubAppSecurityError('ROLE_VIOLATION', '非执行者角色（如明鉴）禁止获取合入能力');
      }
      if (binding.profileId !== executorProfileId || binding.botNodeId !== executorId) {
        throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '执行者 Profile 或 Bot immutable ID 与绑定不匹配');
      }
      if (bindingVersion !== undefined && binding.version !== bindingVersion) {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '绑定版本已变更，请重新授权');
      }

      const repoBinding = binding.repositories.find(
        (repo) => repo.fullName === repository && repo.nodeId === repositoryId,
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
        sessionId,
        taskId,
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
            sessionId,
            taskId,
          });
          throw new ChangeWriteRejected(message);
        };

        const signal = req.signal;
        const assertLivePreSend = () => {
          try {
            assertIsolationBoundary(this.#isolation);
          } catch {
            rejectBeforeSend('ISOLATION_UNAVAILABLE', '隔离边界不可用，拒绝合入');
          }
          if (signal.aborted) {
            rejectBeforeSend('REQUEST_ABORTED', '合入请求在发送前已超时或取消');
          }
          try {
            assertSessionLive();
          } catch {
            rejectBeforeSend('SESSION_INVALID', '会话已失效，阻止发出合入请求');
          }
          const liveBinding = this.#store.getBinding(bindingId);
          const stillAuthorizedRepo = liveBinding?.repositories.some(
            (repo) => repo.fullName === repository && repo.nodeId === repositoryId,
          );
          if (
            !liveBinding ||
            liveBinding.status !== 'active' ||
            liveBinding.role !== 'executor' ||
            liveBinding.profileId !== executorProfileId ||
            liveBinding.botNodeId !== executorId ||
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
          req.body.merge_method !== mergeMethod
        ) {
          rejectBeforeSend('REQUEST_FORBIDDEN', '合入请求体与已授权版本或合入方式不匹配');
        }

        assertLivePreSend();

        // Exclusive consumption BEFORE the first await prevents concurrent double-merge races.
        consumed = true;
        let dispatched = false;
        const serializedMergeBody = JSON.stringify({ sha: headSha, merge_method: mergeMethod });

        let response;
        try {
          response = await this.#tokenManager.withInstallationToken(
            {
              bindingId,
              expectedVersion: pinnedVersion,
              expectedFingerprint: pinnedFingerprint,
              repositoryFullName: repository,
              repositoryNodeId: repositoryId,
              permissions: { contents: 'write', pull_requests: 'write' },
            },
            async ({ token }) => {
              // Re-verify isolation, abort signal, session, binding version, and revocation right before dispatch.
              assertLivePreSend();
              if (verifyBeforeSend) {
                try {
                  await verifyBeforeSend();
                } catch (error) {
                  if (error instanceof ChangeWriteRejected) throw error;
                  rejectBeforeSend('PRE_SEND_REVERIFY_FAILED', '发包前实时核对平台事实或独立审查未通过，已阻止合入');
                }
                // Re-run synchronous pre-send checks after async platform & review re-verification.
                assertLivePreSend();
              }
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
                body: serializedMergeBody,
                redirect: 'error',
                cache: 'no-store',
                signal,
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
            sessionId,
            taskId,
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
          sessionId,
          taskId,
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
        profileId: executorProfileId,
        role: 'executor',
        bindingId,
        repository: rawRepository,
        pullNumber: rawPullNumber,
        headSha: rawHeadSha,
        sessionId,
        taskId,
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
    // Snapshot mutable inputs upfront so post-call mutations cannot alter verification.
    const provider = request.version.provider;
    const origin = request.version.origin;
    const rawRepository = request.version.repository;
    const repositoryId = request.version.repositoryId;
    const rawPullNumber = request.version.number;
    const rawBaseRef = request.version.baseRef;
    const rawBaseSha = request.version.baseSha;
    const rawHeadSha = request.version.headSha;
    const rawTaskId = request.taskId;
    const executorProfileId = request.executorProfileId;
    const executorId = request.executorId;
    const humanId = request.humanId;
    const reviewerProfileId = request.reviewerProfileId;
    const reviewerBindingId = request.reviewerBindingId;
    const requestedCheckName = request.checkName;
    const assertReviewerLiveCallback = request.assertReviewerLive;

    this.#assertIsolation('verify_independent_review', {
      profileId: reviewerProfileId,
      role: 'reviewer',
      bindingId: reviewerBindingId,
      repository: rawRepository,
      pullNumber: rawPullNumber,
      headSha: rawHeadSha,
      taskId: rawTaskId,
    });

    try {
      if (provider !== 'github' || origin !== 'https://github.com') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅支持核对 github.com 独立审查来源');
      }
      const repository = validateRepositoryFullName(rawRepository);
      const headSha = validateSha(rawHeadSha);
      const baseSha = validateSha(rawBaseSha);
      const baseRef = validateNonEmptyString(rawBaseRef, 'baseRef');
      const pullNumber = validatePositiveSafeInt(rawPullNumber, 'pull number');
      const taskId = validateNonEmptyString(rawTaskId, 'taskId');
      const expectedCheckName = requestedCheckName ?? INDEPENDENT_REVIEW_CHECK_NAME;
      if (expectedCheckName !== INDEPENDENT_REVIEW_CHECK_NAME) {
        throw new GitHubAppSecurityError(
          'REQUEST_FORBIDDEN',
          `独立审查检查名必须固定为 ${INDEPENDENT_REVIEW_CHECK_NAME}`,
        );
      }

      // Enforce ADR 0006 strict separation between executor and independent reviewer
      if (reviewerProfileId === executorProfileId) {
        throw new GitHubAppSecurityError(
          'SEPARATION_VIOLATION',
          '实现者与独立审查者不得为同一 AgentProfile（换基座也不允许自审）',
        );
      }

      const reviewerBinding = this.#store.getBinding(reviewerBindingId);
      if (!reviewerBinding || reviewerBinding.status !== 'active') {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '独立审查者 GitHub App 绑定未启用');
      }
      if (reviewerBinding.role !== 'reviewer') {
        throw new GitHubAppSecurityError('ROLE_VIOLATION', '独立审查来源必须绑定为 reviewer 角色');
      }
      if (reviewerBinding.profileId !== reviewerProfileId) {
        throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '独立审查者 Profile 与绑定不一致');
      }
      if (
        reviewerBinding.botNodeId === executorId ||
        reviewerBinding.botNodeId === humanId
      ) {
        throw new GitHubAppSecurityError(
          'SEPARATION_VIOLATION',
          '独立审查者 Bot 身份不得与执行者或批准人相同',
        );
      }

      const executorBinding = this.#store.getActiveBindingByProfile(executorProfileId);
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

      const expectedEvidence: IndependentReviewEvidence = {
        schema: INDEPENDENT_REVIEW_EVIDENCE_SCHEMA,
        provider: 'github',
        origin: 'https://github.com',
        repository,
        repositoryId,
        number: pullNumber,
        baseRef,
        baseSha,
        headSha,
        taskId,
        executorProfileId,
        reviewerProfileId: reviewerBinding.profileId,
        reviewerBindingId: reviewerBinding.bindingId,
        reviewerAppId: reviewerBinding.appId,
        reviewerAppNodeId: reviewerBinding.appNodeId,
        reviewerBotNodeId: reviewerBinding.botNodeId,
      };
      const expectedDigest = computeReviewEvidenceExternalId(expectedEvidence);

      const [owner, repoName] = repository.split('/');
      const raw = await this.#tokenManager.withInstallationToken(
        {
          bindingId: reviewerBinding.bindingId,
          expectedVersion: reviewerBinding.version,
          expectedFingerprint: reviewerBinding.publicKeyFingerprint,
          repositoryFullName: repository,
          repositoryNodeId: repositoryId,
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

      // Synchronously re-verify isolation, reviewer binding snapshot (status/version/fingerprint),
      // executor separation, and task reviewer assignment AFTER async check-runs JSON returns.
      this.#assertIsolation('verify_independent_review', {
        profileId: reviewerProfileId,
        role: 'reviewer',
        bindingId: reviewerBindingId,
        repository,
        pullNumber,
        headSha,
        taskId,
      });
      const liveReviewerBinding = this.#store.getBinding(reviewerBinding.bindingId);
      const stillAuthorizedRepo = liveReviewerBinding?.repositories.some(
        (repo) => repo.fullName === repository && repo.nodeId === repositoryId,
      );
      if (
        !liveReviewerBinding ||
        liveReviewerBinding.status !== 'active' ||
        liveReviewerBinding.role !== 'reviewer' ||
        liveReviewerBinding.profileId !== reviewerProfileId ||
        liveReviewerBinding.version !== reviewerBinding.version ||
        liveReviewerBinding.publicKeyFingerprint !== reviewerBinding.publicKeyFingerprint ||
        !stillAuthorizedRepo
      ) {
        throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '独立审查者绑定在核验返回期间已停用、轮换或失效');
      }
      const liveExecutorBinding = this.#store.getActiveBindingByProfile(executorProfileId);
      if (
        liveExecutorBinding &&
        (liveExecutorBinding.appId === liveReviewerBinding.appId ||
          liveExecutorBinding.appNodeId === liveReviewerBinding.appNodeId ||
          liveExecutorBinding.botNodeId === liveReviewerBinding.botNodeId)
      ) {
        throw new GitHubAppSecurityError('SEPARATION_VIOLATION', '执行者与独立审查者不得共用同一 GitHub App');
      }
      if (assertReviewerLiveCallback) {
        try {
          assertReviewerLiveCallback();
        } catch {
          throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '任务独立审查者或绑定在核验返回期间已变更');
        }
      }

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
      // with the fixed check name for this commit, ignoring runs scoped to other PR/task tags
      // while retaining unlabelled/ambiguous runs so an unfinished newer round blocks stale reuse.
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
          const parsedExternalId = parseReviewEvidenceExternalId(run.external_id);
          if (parsedExternalId && parsedExternalId.scopeTag !== expectedDigest.scopeTag) {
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

      const parsedExternalId = parseReviewEvidenceExternalId(latest.external_id);
      if (
        !parsedExternalId ||
        !digestsEqual(parsedExternalId.scopeTag, expectedDigest.scopeTag) ||
        !digestsEqual(parsedExternalId.fullDigest, expectedDigest.fullDigest)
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
        repository: expectedEvidence.repository,
        pullNumber: expectedEvidence.number,
        headSha: expectedEvidence.headSha,
        taskId: expectedEvidence.taskId,
      });

      return {
        provider: expectedEvidence.provider,
        origin: expectedEvidence.origin,
        repository: expectedEvidence.repository,
        repositoryId: expectedEvidence.repositoryId,
        number: expectedEvidence.number,
        baseRef: expectedEvidence.baseRef,
        baseSha: expectedEvidence.baseSha,
        headSha: expectedEvidence.headSha,
        independentReview,
        review,
        impact,
        reviewerProfileId: expectedEvidence.reviewerProfileId,
        reviewerBindingId: expectedEvidence.reviewerBindingId,
        reviewerAppId: expectedEvidence.reviewerAppId,
        reviewerAppNodeId: expectedEvidence.reviewerAppNodeId,
        reviewerBotNodeId: expectedEvidence.reviewerBotNodeId,
        checkRunId,
      };
    } catch (error) {
      this.#recordAudit({
        action: 'verify_independent_review',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'REVIEW_VERIFY_FAILED',
        profileId: reviewerProfileId,
        role: 'reviewer',
        bindingId: reviewerBindingId,
        repository: rawRepository,
        pullNumber: rawPullNumber,
        headSha: rawHeadSha,
        taskId: rawTaskId,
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
    // Snapshot all mutable request fields and session callback upfront before any await.
    const sessionId = request.sessionId;
    const rawTaskId = request.taskId;
    const reviewerProfileId = request.reviewerProfileId;
    const reviewerBindingId = request.reviewerBindingId;
    const rawExecutorProfileId = request.executorProfileId;
    const provider = request.version.provider;
    const origin = request.version.origin;
    const rawRepository = request.version.repository;
    const repositoryId = request.version.repositoryId;
    const rawPullNumber = request.version.number;
    const rawBaseRef = request.version.baseRef;
    const rawBaseSha = request.version.baseSha;
    const rawHeadSha = request.version.headSha;
    const rawName = request.name;
    const conclusion = request.conclusion;
    const rawReviewSummary = request.reviewSummary;
    const rawImpactSummary = request.impactSummary;
    const assertSessionLive = request.assertSessionLive;

    this.#assertIsolation('publish_reviewer_check', {
      profileId: reviewerProfileId,
      role: 'reviewer',
      bindingId: reviewerBindingId,
      repository: rawRepository,
      pullNumber: rawPullNumber,
      headSha: rawHeadSha,
      sessionId,
      taskId: rawTaskId,
    });

    try {
      if (reviewerProfileId === rawExecutorProfileId) {
        throw new GitHubAppSecurityError('SEPARATION_VIOLATION', '禁止实现者为自己的任务发布独立审查检查');
      }
      if (provider !== 'github' || origin !== 'https://github.com') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅支持向 github.com 发布审查检查');
      }
      if (conclusion !== 'success' && conclusion !== 'failure') {
        throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '审查结论必须为 success 或 failure');
      }
      if (typeof assertSessionLive !== 'function') {
        throw new GitHubAppSecurityError('SESSION_INVALID', '缺少有效的会话存活检查函数');
      }
      const repository = validateRepositoryFullName(rawRepository);
      const headSha = validateSha(rawHeadSha);
      const baseSha = validateSha(rawBaseSha);
      const baseRef = validateNonEmptyString(rawBaseRef, 'baseRef');
      const pullNumber = validatePositiveSafeInt(rawPullNumber, 'pull number');
      const taskId = validateNonEmptyString(rawTaskId, 'taskId');
      const executorProfileId = validateNonEmptyString(rawExecutorProfileId, 'executorProfileId');
      const name = validateNonEmptyString(rawName, 'check name');
      if (name !== INDEPENDENT_REVIEW_CHECK_NAME) {
        throw new GitHubAppSecurityError(
          'REQUEST_FORBIDDEN',
          `独立审查检查名必须固定为 ${INDEPENDENT_REVIEW_CHECK_NAME}`,
        );
      }
      const reviewSummary = validateNonEmptyString(rawReviewSummary, 'reviewSummary');
      const impactSummary = validateNonEmptyString(rawImpactSummary, 'impactSummary');

      const assertReviewerLive = (pinnedVersion: number, pinnedFingerprint: string) => {
        assertIsolationBoundary(this.#isolation);
        try {
          assertSessionLive();
        } catch {
          throw new GitHubAppSecurityError('SESSION_INVALID', '会话已失效，拒绝发布审查检查');
        }
        const live = this.#store.getBinding(reviewerBindingId);
        if (!live || live.status !== 'active') {
          throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '独立审查者绑定未启用或已失效');
        }
        if (live.role !== 'reviewer') {
          throw new GitHubAppSecurityError('ROLE_VIOLATION', '仅 reviewer 角色允许发布独立审查检查');
        }
        if (live.profileId !== reviewerProfileId) {
          throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '审查者 Profile 与绑定不一致');
        }
        const stillAuthorizedRepo = live.repositories.some(
          (repo) => repo.fullName === repository && repo.nodeId === repositoryId,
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

      const initialBinding = this.#store.getBinding(reviewerBindingId);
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
        repositoryId,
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
      const { externalId } = computeReviewEvidenceExternalId(evidence);

      const frozenPayload = {
        name: INDEPENDENT_REVIEW_CHECK_NAME,
        head_sha: headSha,
        external_id: externalId,
        status: 'completed',
        conclusion,
        output: {
          title: INDEPENDENT_REVIEW_CHECK_NAME,
          summary: reviewSummary,
          text: impactSummary,
        },
      };

      const [owner, repoName] = repository.split('/');
      const created = await this.#tokenManager.withInstallationToken(
        {
          bindingId: binding.bindingId,
          expectedVersion: pinnedVersion,
          expectedFingerprint: pinnedFingerprint,
          repositoryFullName: repository,
          repositoryNodeId: repositoryId,
          permissions: { checks: 'write', pull_requests: 'read' },
        },
        async ({ token }) => {
          // Re-verify isolation, session, binding version, and revocation right before publishing.
          assertReviewerLive(pinnedVersion, pinnedFingerprint);
          return callGitHubApi(this.#http, {
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/check-runs`,
            method: 'POST',
            bearerToken: token,
            body: frozenPayload,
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
        pullNumber,
        headSha,
        sessionId,
        taskId,
      });

      return {
        checkRunId,
        htmlUrl,
        headSha,
        conclusion,
      };
    } catch (error) {
      this.#recordAudit({
        action: 'publish_reviewer_check',
        outcome: 'denied',
        reasonCode: error instanceof GitHubAppSecurityError ? error.code : 'PUBLISH_CHECK_FAILED',
        profileId: reviewerProfileId,
        role: 'reviewer',
        bindingId: reviewerBindingId,
        repository: rawRepository,
        pullNumber: rawPullNumber,
        headSha: rawHeadSha,
        sessionId,
        taskId: rawTaskId,
      });
      throw error;
    }
  }
}
