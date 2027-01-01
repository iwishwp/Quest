import { randomUUID } from 'node:crypto';
import type { GitHubMergeIdentityMode } from '@quest/protocol';
import type { LiveSessionRecord, LiveTaskRecord } from '../core/types.js';
import type { BotOperationGateDecision } from '../host/linux-deploy-runtime.js';
import type { DecisionAuthorityStateChangeEvent } from './decision-authority.js';

export interface TrustedProjectPolicyInput {
  readonly projectId: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly reviewerProfileId: string;
  readonly defaultExecutorProfileId?: string;
}

export interface TrustedProjectPolicyRecord extends TrustedProjectPolicyInput {
  readonly active: boolean;
  readonly updatedAtMs: number;
}

export interface TrustedTaskPinInput {
  readonly projectId: string;
  readonly taskId: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly pinnedExecutorProfileId: string;
}

export interface TrustedTaskPinRecord extends TrustedTaskPinInput {
  readonly active: boolean;
  readonly pinnedAtMs: number;
}

export interface TrustedOsDesktopSubject {
  readonly osSessionId: string;
  readonly desktopSessionId: string;
  readonly subjectPid: number;
  readonly subjectStartTimeTicks: string;
  readonly uid: number;
}

export interface BindOpaqueHumanSessionInput {
  readonly desktopSubject: TrustedOsDesktopSubject;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  /**
   * Optional explicit opaque Quest sessionId owned by the trusted host.
   * When omitted, the broker mints a fresh opaque `qhs_<uuid>` identifier.
   * The ID itself grants NO authority; callers must always pass live OS attestation.
   */
  readonly questSessionId?: string;
}

export interface OpaqueHumanSessionRecord {
  readonly questSessionId: string;
  readonly desktopSubject: TrustedOsDesktopSubject;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly active: boolean;
  readonly boundAtMs: number;
  readonly revokedAtMs?: number;
}

export type TrustedStateMutationResult<T> =
  | { readonly ok: true; readonly record: T; readonly policyChanged?: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface BrokerTrustedChangeStateOptions {
  readonly now?: () => number;
  /**
   * Invoked whenever a project policy changes substantively or is deactivated,
   * allowing the host to immediately revoke affected decisions and broker grants.
   */
  readonly onProjectPolicyInvalidated?: (input: {
    readonly projectId: string;
    readonly affectedTaskIds: readonly string[];
  }) => void;
  /**
   * Invoked whenever a task pin is revoked or replaced.
   */
  readonly onTaskInvalidated?: (input: {
    readonly projectId: string;
    readonly taskId: string;
  }) => void;
  /**
   * Invoked whenever an opaque human session is revoked.
   */
  readonly onSessionInvalidated?: (questSessionId: string) => void;
}

export interface AtomicPrepareTrackInput {
  readonly desktopSubject: TrustedOsDesktopSubject;
  readonly questSessionId?: string;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly projectPolicy: TrustedProjectPolicyInput;
  readonly taskPin: TrustedTaskPinInput;
  /**
   * Indicates whether the caller obtained fresh high-risk OS human verification
   * for establishing or changing the project policy.
   */
  readonly policyConfirmedByOs: boolean;
}

export interface AtomicPrepareTrackRecord {
  readonly session: OpaqueHumanSessionRecord;
  readonly project: TrustedProjectPolicyRecord;
  readonly taskPin: TrustedTaskPinRecord;
  readonly policyChanged: boolean;
}

export interface BrokerTrustedChangeState {
  // Trusted Desktop-originated state registration (NEVER exposed to Daemon IPC)
  upsertProjectPolicy(input: TrustedProjectPolicyInput): TrustedStateMutationResult<TrustedProjectPolicyRecord>;
  deactivateProjectPolicy(projectId: string): boolean;
  pinTaskPullRequest(input: TrustedTaskPinInput): TrustedStateMutationResult<TrustedTaskPinRecord>;
  revokeTaskPin(projectId: string, taskId: string): boolean;
  bindOpaqueSession(input: BindOpaqueHumanSessionInput): TrustedStateMutationResult<OpaqueHumanSessionRecord>;
  /**
   * Atomically validates session, project policy, and task PR pin BEFORE mutating
   * any state so failures leave ZERO partial/half-written state.
   */
  prepareTrackAtomic(input: AtomicPrepareTrackInput): TrustedStateMutationResult<AtomicPrepareTrackRecord>;
  /**
   * Returns true if establishing or updating `projectPolicy` requires fresh high-risk
   * OS human confirmation (new project or substantive policy change).
   */
  requiresPolicyConfirmation(projectPolicy: TrustedProjectPolicyInput): boolean;
  revokeSession(questSessionId: string): boolean;
  /**
   * Unlinks `questSessionId` ONLY if it is owned by `desktopSubject` (exact match).
   * Late requests for an already-revoked or superseded session ID NEVER affect a newer session.
   */
  revokeSessionOwnedBySubject(questSessionId: string, desktopSubject: TrustedOsDesktopSubject): 'unlinked' | 'already_inactive' | 'not_owned';
  /**
   * Privilege-reducing fallback for `unlink_session` when the desktop session is already
   * locked (`human_verification_required`) and OS attestation omits session details.
   * Requires exact `questSessionId` plus kernel `peerCred` `(uid, pid)` match.
   */
  revokeSessionOwnedByLockedPeer(
    questSessionId: string,
    peer: { readonly uid: number },
  ): 'unlinked' | 'already_inactive' | 'not_owned';
  revokeOsDesktopSession(osSessionId: string): number;

  // Broker-internal decision state mirror (called ONLY by BrokerTrustedHumanDecisionAuthority)
  applyDecisionStateChange(event: DecisionAuthorityStateChangeEvent): void;
  setInvalidationListeners(listeners: Pick<
    BrokerTrustedChangeStateOptions,
    'onProjectPolicyInvalidated' | 'onTaskInvalidated' | 'onSessionInvalidated'
  >): void;

  // Read-only providers wired into createGitHubIntegratedBroker / Change IPC hosts
  getProjectPolicy(projectId: string): TrustedProjectPolicyRecord | undefined;
  getTaskPin(projectId: string, taskId: string): TrustedTaskPinRecord | undefined;
  isPullRequestPinned(input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly repository: string;
    readonly number: number;
  }): boolean;
  resolveQuestSessionId(gateDecision: BotOperationGateDecision): string | undefined;
  resolveOsSessionLink(questSessionId: string): {
    readonly questSessionId: string;
    readonly osSessionId: string;
    readonly desktopSessionId: string;
    readonly initiatorId: string;
    readonly humanId: string;
    readonly humanLogin: string;
  } | undefined;
  resolveHumanInitiatorId(questSessionId: string): string | undefined;
  isSessionLive(questSessionId: string): boolean;
  getSession(questSessionId: string): LiveSessionRecord | undefined;
  getTask(projectId: string, taskId: string): LiveTaskRecord | undefined;
  resolveReviewerProfileId(input: {
    readonly projectId: string;
    readonly taskId: string;
  }): string | undefined;
  dispose(): void;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

function isNonEmptyNoWhitespace(value: unknown, maxLen = 128): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLen && !/[\s\r\n\0]/.test(value);
}

function isValidGitHubRepo(value: unknown): value is string {
  if (typeof value !== 'string' || !GITHUB_REPO_RE.test(value)) return false;
  const [, repo] = value.split('/');
  return repo !== '.' && repo !== '..';
}

function taskKey(projectId: string, taskId: string): string {
  return `${projectId}\0${taskId}`;
}

function desktopSubjectKey(subject: TrustedOsDesktopSubject): string {
  return `${subject.osSessionId}\0${subject.desktopSessionId}\0${subject.uid}\0${subject.subjectPid}\0${subject.subjectStartTimeTicks}`;
}

/**
 * Minimal Broker-side trusted state store enforcing the M3.6.8 decisions:
 * 1. Tasks must be pinned to `(projectId, taskId, repository, repositoryId, number, pinnedExecutorProfileId)`
 *    by the trusted desktop before any read-only `inspect`; subsequent drift is rejected.
 * 2. Mingjian reviewer is fixed per project (`reviewerProfileId`), strictly separated from the
 *    executor, and substantive policy changes immediately invalidate prior authorizations.
 * 3. Opaque human session links map exact OS desktop subjects to Quest `sessionId`s; IDs carry
 *    no standalone authority, never auto-select first session, never fall back to same-UID, and
 *    never store or expose tokens.
 * 4. Read-only `inspect` is allowed before human approval ONLY for the exact pinned PR and never
 *    grants write permission.
 */
export function createBrokerTrustedChangeState(
  options: BrokerTrustedChangeStateOptions = {},
): BrokerTrustedChangeState {
  const now = options.now ?? (() => Date.now());
  const projects = new Map<string, TrustedProjectPolicyRecord>();
  const taskPins = new Map<string, TrustedTaskPinRecord>();
  // M1: Enforce at most one active project ownership per taskId across the entire broker.
  const activeProjectByTaskId = new Map<string, string>();
  const taskDecisionHints = new Map<string, {
    humanDecisionApprovedHeadSha?: string;
    humanMergeAuthorizedHeadSha?: string;
    humanDecisionRevoked: boolean;
  }>();
  const sessionsById = new Map<string, OpaqueHumanSessionRecord>();
  const sessionIdByDesktopKey = new Map<string, string>();
  let onProjectPolicyInvalidated = options.onProjectPolicyInvalidated;
  let onTaskInvalidated = options.onTaskInvalidated;
  let onSessionInvalidated = options.onSessionInvalidated;
  let disposed = false;

  function listProjectTaskIds(projectId: string): string[] {
    const ids: string[] = [];
    for (const pin of taskPins.values()) {
      if (pin.projectId === projectId) {
        ids.push(pin.taskId);
      }
    }
    return ids;
  }

  function clearProjectDecisionHints(projectId: string): void {
    for (const pin of taskPins.values()) {
      if (pin.projectId === projectId) {
        taskDecisionHints.set(taskKey(pin.projectId, pin.taskId), {
          humanDecisionRevoked: true,
        });
      }
    }
  }

  return {
    upsertProjectPolicy(
      input: TrustedProjectPolicyInput,
    ): TrustedStateMutationResult<TrustedProjectPolicyRecord> {
      if (disposed) {
        return { ok: false, code: 'disposed', message: '可信状态模块已关闭' };
      }
      if (
        !isSafeId(input.projectId)
        || !isValidGitHubRepo(input.repository)
        || !isNonEmptyNoWhitespace(input.repositoryId)
        || (input.mergeIdentityMode !== 'human' && input.mergeIdentityMode !== 'agent_profile')
        || !Number.isSafeInteger(input.mergePolicyRevision)
        || input.mergePolicyRevision < 0
        || !isSafeId(input.reviewerProfileId)
        || (input.defaultExecutorProfileId !== undefined && !isSafeId(input.defaultExecutorProfileId))
      ) {
        return { ok: false, code: 'invalid_project_policy', message: '项目合入策略参数无效' };
      }
      if (
        input.defaultExecutorProfileId !== undefined
        && input.defaultExecutorProfileId === input.reviewerProfileId
      ) {
        return {
          ok: false,
          code: 'reviewer_executor_collision',
          message: '项目独立审查者与默认执行者 Profile 必须分离',
        };
      }

      const prev = projects.get(input.projectId);
      if (prev && input.mergePolicyRevision < prev.mergePolicyRevision) {
        return {
          ok: false,
          code: 'policy_revision_regression',
          message: '项目合入策略修订号不可回退',
        };
      }

      const substantiveChange = Boolean(
        prev && (
          prev.repository !== input.repository
          || prev.repositoryId !== input.repositoryId
          || prev.mergeIdentityMode !== input.mergeIdentityMode
          || prev.mergePolicyRevision !== input.mergePolicyRevision
          || prev.reviewerProfileId !== input.reviewerProfileId
          || prev.defaultExecutorProfileId !== input.defaultExecutorProfileId
          || !prev.active
        ),
      );

      const record: TrustedProjectPolicyRecord = Object.freeze({
        projectId: input.projectId,
        repository: input.repository,
        repositoryId: input.repositoryId,
        mergeIdentityMode: input.mergeIdentityMode,
        mergePolicyRevision: input.mergePolicyRevision,
        reviewerProfileId: input.reviewerProfileId,
        ...(input.defaultExecutorProfileId !== undefined
          ? { defaultExecutorProfileId: input.defaultExecutorProfileId }
          : {}),
        active: true,
        updatedAtMs: now(),
      });
      projects.set(input.projectId, record);

      if (substantiveChange) {
        clearProjectDecisionHints(input.projectId);
        const affectedTaskIds = listProjectTaskIds(input.projectId);
        // Deactivate any existing task pin that now violates updated repo/reviewer/executor policy.
        for (const tid of affectedTaskIds) {
          const key = taskKey(input.projectId, tid);
          const pin = taskPins.get(key);
          if (!pin) continue;
          const violates =
            pin.repository !== record.repository
            || pin.repositoryId !== record.repositoryId
            || pin.pinnedExecutorProfileId === record.reviewerProfileId
            || (record.mergeIdentityMode === 'agent_profile'
              && record.defaultExecutorProfileId !== undefined
              && pin.pinnedExecutorProfileId !== record.defaultExecutorProfileId);
          if (violates) {
            taskPins.set(key, Object.freeze({ ...pin, active: false }));
            if (activeProjectByTaskId.get(tid) === input.projectId) {
              activeProjectByTaskId.delete(tid);
            }
          }
        }
        onProjectPolicyInvalidated?.({
          projectId: input.projectId,
          affectedTaskIds: Object.freeze(affectedTaskIds),
        });
      }

      return { ok: true, record, policyChanged: substantiveChange };
    },

    deactivateProjectPolicy(projectId: string): boolean {
      const prev = projects.get(projectId);
      if (!prev || !prev.active) return false;
      projects.set(projectId, Object.freeze({ ...prev, active: false, updatedAtMs: now() }));
      clearProjectDecisionHints(projectId);
      const affectedTaskIds = listProjectTaskIds(projectId);
      for (const tid of affectedTaskIds) {
        const key = taskKey(projectId, tid);
        const pin = taskPins.get(key);
        if (pin && pin.active) {
          taskPins.set(key, Object.freeze({ ...pin, active: false }));
        }
        if (activeProjectByTaskId.get(tid) === projectId) {
          activeProjectByTaskId.delete(tid);
        }
      }
      onProjectPolicyInvalidated?.({
        projectId,
        affectedTaskIds: Object.freeze(affectedTaskIds),
      });
      return true;
    },

    pinTaskPullRequest(input: TrustedTaskPinInput): TrustedStateMutationResult<TrustedTaskPinRecord> {
      if (disposed) {
        return { ok: false, code: 'disposed', message: '可信状态模块已关闭' };
      }
      if (
        !isSafeId(input.projectId)
        || !isSafeId(input.taskId)
        || !isValidGitHubRepo(input.repository)
        || !isNonEmptyNoWhitespace(input.repositoryId)
        || !Number.isSafeInteger(input.number)
        || input.number <= 0
        || !isSafeId(input.pinnedExecutorProfileId)
      ) {
        return { ok: false, code: 'invalid_task_pin', message: '任务 PR 绑定参数无效' };
      }

      const project = projects.get(input.projectId);
      if (!project || !project.active) {
        return { ok: false, code: 'project_policy_missing', message: '缺少已核验的项目策略，拒绝固定任务' };
      }
      if (project.repository !== input.repository || project.repositoryId !== input.repositoryId) {
        return { ok: false, code: 'project_repository_mismatch', message: '任务仓库与项目策略不匹配' };
      }
      if (input.pinnedExecutorProfileId === project.reviewerProfileId) {
        return {
          ok: false,
          code: 'reviewer_executor_collision',
          message: '任务执行者与项目独立审查者不可为同一 Profile',
        };
      }
      if (
        project.mergeIdentityMode === 'agent_profile'
        && project.defaultExecutorProfileId !== undefined
        && input.pinnedExecutorProfileId !== project.defaultExecutorProfileId
      ) {
        return {
          ok: false,
          code: 'project_executor_policy_mismatch',
          message: '任务执行者与项目指定的合入智能体不符',
        };
      }

      // M1: Each taskId may belong to at most ONE active project at a time.
      const existingOwnerProject = activeProjectByTaskId.get(input.taskId);
      if (existingOwnerProject !== undefined && existingOwnerProject !== input.projectId) {
        return {
          ok: false,
          code: 'task_project_conflict',
          message: '该任务已归属其他项目，改归前须显式撤销原项目的任务固定绑定',
        };
      }

      // Decision 1: Once a task is pinned, subsequent drift in executor/project/repo/PR is rejected.
      const key = taskKey(input.projectId, input.taskId);
      const existing = taskPins.get(key);
      if (existing && existing.active) {
        const same =
          existing.projectId === input.projectId
          && existing.taskId === input.taskId
          && existing.repository === input.repository
          && existing.repositoryId === input.repositoryId
          && existing.number === input.number
          && existing.pinnedExecutorProfileId === input.pinnedExecutorProfileId;
        if (!same) {
          return {
            ok: false,
            code: 'task_pin_drift_rejected',
            message: '任务已固定其他执行者、仓库或 PR，拒绝静默漂移',
          };
        }
        return { ok: true, record: existing };
      }

      const record: TrustedTaskPinRecord = Object.freeze({
        projectId: input.projectId,
        taskId: input.taskId,
        repository: input.repository,
        repositoryId: input.repositoryId,
        number: input.number,
        pinnedExecutorProfileId: input.pinnedExecutorProfileId,
        active: true,
        pinnedAtMs: now(),
      });
      taskPins.set(key, record);
      activeProjectByTaskId.set(input.taskId, input.projectId);
      return { ok: true, record };
    },

    revokeTaskPin(projectId: string, taskId: string): boolean {
      const key = taskKey(projectId, taskId);
      const existing = taskPins.get(key);
      if (!existing || !existing.active) return false;
      taskPins.set(key, Object.freeze({ ...existing, active: false }));
      if (activeProjectByTaskId.get(taskId) === projectId) {
        activeProjectByTaskId.delete(taskId);
      }
      taskDecisionHints.set(key, { humanDecisionRevoked: true });
      onTaskInvalidated?.({ projectId, taskId });
      return true;
    },

    bindOpaqueSession(
      input: BindOpaqueHumanSessionInput,
    ): TrustedStateMutationResult<OpaqueHumanSessionRecord> {
      if (disposed) {
        return { ok: false, code: 'disposed', message: '可信状态模块已关闭' };
      }
      const s = input.desktopSubject;
      if (
        !s
        || !isNonEmptyNoWhitespace(s.osSessionId)
        || !isNonEmptyNoWhitespace(s.desktopSessionId)
        || !Number.isSafeInteger(s.subjectPid)
        || s.subjectPid <= 0
        || !/^\d+$/.test(s.subjectStartTimeTicks)
        || !Number.isInteger(s.uid)
        || s.uid < 0
        || !isNonEmptyNoWhitespace(input.initiatorId)
        || !isNonEmptyNoWhitespace(input.humanId)
        || typeof input.humanLogin !== 'string'
        || !GITHUB_LOGIN_RE.test(input.humanLogin)
      ) {
        return { ok: false, code: 'invalid_session_binding', message: '会话绑定参数无效' };
      }

      const questSessionId = input.questSessionId ?? `qhs_${randomUUID()}`;
      if (!isSafeId(questSessionId)) {
        return { ok: false, code: 'invalid_session_id', message: '不透明会话标识无效' };
      }

      const subject = Object.freeze({
        osSessionId: s.osSessionId,
        desktopSessionId: s.desktopSessionId,
        subjectPid: s.subjectPid,
        subjectStartTimeTicks: s.subjectStartTimeTicks,
        uid: s.uid,
      });
      const dKey = desktopSubjectKey(subject);

      // B1: Enforce strict 1:1 session binding and forbid resurrecting revoked IDs.
      const existingById = sessionsById.get(questSessionId);
      if (existingById) {
        if (!existingById.active || existingById.revokedAtMs !== undefined) {
          const sameRevokedOwner =
            desktopSubjectKey(existingById.desktopSubject) === dKey
            && existingById.initiatorId === input.initiatorId
            && existingById.humanId === input.humanId;
          return {
            ok: false,
            code: sameRevokedOwner ? 'session_id_revoked' : 'session_id_conflict',
            message: sameRevokedOwner
              ? '已撤销的会话标识不可复活或复用，换会话必须使用新标识'
              : '会话标识已绑定其他桌面主体或用户身份，禁止跨主体复用',
          };
        }
        const exactSameBinding =
          desktopSubjectKey(existingById.desktopSubject) === dKey
          && existingById.initiatorId === input.initiatorId
          && existingById.humanId === input.humanId
          && existingById.humanLogin === input.humanLogin;
        if (exactSameBinding) {
          return { ok: true, record: existingById };
        }
        return {
          ok: false,
          code: 'session_id_conflict',
          message: '会话标识已绑定其他桌面主体或用户身份，禁止跨主体复用',
        };
      }

      // If this exact OS desktop subject was previously linked to a different Quest session,
      // revoke the old session link (new session MUST have a new questSessionId).
      const prevSessionId = sessionIdByDesktopKey.get(dKey);
      if (prevSessionId && prevSessionId !== questSessionId) {
        const prev = sessionsById.get(prevSessionId);
        if (prev && prev.active) {
          sessionsById.set(prevSessionId, Object.freeze({ ...prev, active: false, revokedAtMs: now() }));
          onSessionInvalidated?.(prevSessionId);
        }
      }

      const record: OpaqueHumanSessionRecord = Object.freeze({
        questSessionId,
        desktopSubject: subject,
        initiatorId: input.initiatorId,
        humanId: input.humanId,
        humanLogin: input.humanLogin,
        active: true,
        boundAtMs: now(),
      });
      sessionsById.set(questSessionId, record);
      sessionIdByDesktopKey.set(dKey, questSessionId);
      return { ok: true, record };
    },

    requiresPolicyConfirmation(projectPolicy: TrustedProjectPolicyInput): boolean {
      const prev = projects.get(projectPolicy.projectId);
      if (!prev || !prev.active) return true;
      return (
        prev.repository !== projectPolicy.repository
        || prev.repositoryId !== projectPolicy.repositoryId
        || prev.mergeIdentityMode !== projectPolicy.mergeIdentityMode
        || prev.mergePolicyRevision !== projectPolicy.mergePolicyRevision
        || prev.reviewerProfileId !== projectPolicy.reviewerProfileId
        || prev.defaultExecutorProfileId !== projectPolicy.defaultExecutorProfileId
      );
    },

    prepareTrackAtomic(
      input: AtomicPrepareTrackInput,
    ): TrustedStateMutationResult<AtomicPrepareTrackRecord> {
      if (disposed) {
        return { ok: false, code: 'disposed', message: '可信状态模块已关闭' };
      }
      const s = input.desktopSubject;
      const pol = input.projectPolicy;
      const pin = input.taskPin;

      // 1. Validate session inputs
      if (
        !s
        || !isNonEmptyNoWhitespace(s.osSessionId)
        || !isNonEmptyNoWhitespace(s.desktopSessionId)
        || !Number.isSafeInteger(s.subjectPid)
        || s.subjectPid <= 0
        || !/^\d+$/.test(s.subjectStartTimeTicks)
        || !Number.isInteger(s.uid)
        || s.uid < 0
        || !isNonEmptyNoWhitespace(input.initiatorId)
        || !isNonEmptyNoWhitespace(input.humanId)
        || typeof input.humanLogin !== 'string'
        || !GITHUB_LOGIN_RE.test(input.humanLogin)
      ) {
        return { ok: false, code: 'invalid_session_binding', message: '会话绑定参数无效' };
      }

      // 2. Validate project policy inputs
      if (
        !isSafeId(pol.projectId)
        || !isValidGitHubRepo(pol.repository)
        || !isNonEmptyNoWhitespace(pol.repositoryId)
        || (pol.mergeIdentityMode !== 'human' && pol.mergeIdentityMode !== 'agent_profile')
        || !Number.isSafeInteger(pol.mergePolicyRevision)
        || pol.mergePolicyRevision < 0
        || !isSafeId(pol.reviewerProfileId)
        || (pol.defaultExecutorProfileId !== undefined && !isSafeId(pol.defaultExecutorProfileId))
      ) {
        return { ok: false, code: 'invalid_project_policy', message: '项目合入策略参数无效' };
      }
      if (
        pol.defaultExecutorProfileId !== undefined
        && pol.defaultExecutorProfileId === pol.reviewerProfileId
      ) {
        return {
          ok: false,
          code: 'reviewer_executor_collision',
          message: '项目独立审查者与默认执行者 Profile 必须分离',
        };
      }

      const prevProject = projects.get(pol.projectId);
      if (prevProject && pol.mergePolicyRevision < prevProject.mergePolicyRevision) {
        return {
          ok: false,
          code: 'policy_revision_regression',
          message: '项目合入策略修订号不可回退',
        };
      }
      const needsConfirm = this.requiresPolicyConfirmation(pol);
      if (needsConfirm && !input.policyConfirmedByOs) {
        return {
          ok: false,
          code: 'policy_confirmation_required',
          message: '项目策略新建或变更必须经受保护 OS 真人核验确认',
        };
      }

      // 3. Validate task pin inputs against the target project policy BEFORE mutating anything
      if (
        !isSafeId(pin.projectId)
        || pin.projectId !== pol.projectId
        || !isSafeId(pin.taskId)
        || !isValidGitHubRepo(pin.repository)
        || !isNonEmptyNoWhitespace(pin.repositoryId)
        || !Number.isSafeInteger(pin.number)
        || pin.number <= 0
        || !isSafeId(pin.pinnedExecutorProfileId)
      ) {
        return { ok: false, code: 'invalid_task_pin', message: '任务 PR 绑定参数无效' };
      }
      if (pin.repository !== pol.repository || pin.repositoryId !== pol.repositoryId) {
        return { ok: false, code: 'project_repository_mismatch', message: '任务仓库与项目策略不匹配' };
      }
      if (pin.pinnedExecutorProfileId === pol.reviewerProfileId) {
        return {
          ok: false,
          code: 'reviewer_executor_collision',
          message: '任务执行者与项目独立审查者不可为同一 Profile',
        };
      }
      if (
        pol.mergeIdentityMode === 'agent_profile'
        && pol.defaultExecutorProfileId !== undefined
        && pin.pinnedExecutorProfileId !== pol.defaultExecutorProfileId
      ) {
        return {
          ok: false,
          code: 'project_executor_policy_mismatch',
          message: '任务执行者与项目指定的合入智能体不符',
        };
      }

      const existingOwnerProject = activeProjectByTaskId.get(pin.taskId);
      if (existingOwnerProject !== undefined && existingOwnerProject !== pin.projectId) {
        return {
          ok: false,
          code: 'task_project_conflict',
          message: '该任务已归属其他项目，改归前须显式撤销原项目的任务固定绑定',
        };
      }

      const existingPin = taskPins.get(taskKey(pin.projectId, pin.taskId));
      if (existingPin && existingPin.active) {
        const samePin =
          existingPin.projectId === pin.projectId
          && existingPin.taskId === pin.taskId
          && existingPin.repository === pin.repository
          && existingPin.repositoryId === pin.repositoryId
          && existingPin.number === pin.number
          && existingPin.pinnedExecutorProfileId === pin.pinnedExecutorProfileId;
        if (!samePin) {
          return {
            ok: false,
            code: 'task_pin_drift_rejected',
            message: '任务已固定其他执行者、仓库或 PR，拒绝静默漂移',
          };
        }
      }

      // 4. All pre-checks passed -> commit session, project policy, and task pin synchronously & atomically.
      const subject = Object.freeze({
        osSessionId: s.osSessionId,
        desktopSessionId: s.desktopSessionId,
        subjectPid: s.subjectPid,
        subjectStartTimeTicks: s.subjectStartTimeTicks,
        uid: s.uid,
      });
      const dKey = desktopSubjectKey(subject);
      const existingSessionId = sessionIdByDesktopKey.get(dKey);
      const existingSession = existingSessionId ? sessionsById.get(existingSessionId) : undefined;
      let sessionRes: TrustedStateMutationResult<OpaqueHumanSessionRecord>;
      if (
        existingSession
        && existingSession.active
        && existingSession.revokedAtMs === undefined
        && (input.questSessionId === undefined || existingSession.questSessionId === input.questSessionId)
        && existingSession.initiatorId === input.initiatorId
        && existingSession.humanId === input.humanId
        && existingSession.humanLogin === input.humanLogin
      ) {
        sessionRes = { ok: true, record: existingSession };
      } else {
        // Bind via strict 1:1 session rules (rejects conflicts and revoked ID resurrection)
        sessionRes = this.bindOpaqueSession({
          ...(input.questSessionId !== undefined ? { questSessionId: input.questSessionId } : {}),
          desktopSubject: subject,
          initiatorId: input.initiatorId,
          humanId: input.humanId,
          humanLogin: input.humanLogin,
        });
      }
      if (!sessionRes.ok) return sessionRes;

      const projectRes = this.upsertProjectPolicy(pol);
      if (!projectRes.ok) return projectRes;

      const pinRes = this.pinTaskPullRequest(pin);
      if (!pinRes.ok) return pinRes;

      return {
        ok: true,
        record: Object.freeze({
          session: sessionRes.record,
          project: projectRes.record,
          taskPin: pinRes.record,
          policyChanged: Boolean(projectRes.policyChanged || !prevProject),
        }),
      };
    },

    revokeSession(questSessionId: string): boolean {
      const existing = sessionsById.get(questSessionId);
      if (!existing || !existing.active) return false;
      sessionsById.set(
        questSessionId,
        Object.freeze({ ...existing, active: false, revokedAtMs: now() }),
      );
      const dKey = desktopSubjectKey(existing.desktopSubject);
      if (sessionIdByDesktopKey.get(dKey) === questSessionId) {
        sessionIdByDesktopKey.delete(dKey);
      }
      onSessionInvalidated?.(questSessionId);
      return true;
    },

    revokeSessionOwnedBySubject(
      questSessionId: string,
      desktopSubject: TrustedOsDesktopSubject,
    ): 'unlinked' | 'already_inactive' | 'not_owned' {
      const existing = sessionsById.get(questSessionId);
      if (!existing) return 'already_inactive';
      if (desktopSubjectKey(existing.desktopSubject) !== desktopSubjectKey(desktopSubject)) {
        return 'not_owned';
      }
      if (!existing.active || existing.revokedAtMs !== undefined) {
        return 'already_inactive';
      }
      this.revokeSession(questSessionId);
      return 'unlinked';
    },

    revokeSessionOwnedByLockedPeer(
      questSessionId: string,
      peer: { readonly uid: number },
    ): 'unlinked' | 'already_inactive' | 'not_owned' {
      const existing = sessionsById.get(questSessionId);
      if (!existing) return 'already_inactive';
      if (existing.desktopSubject.uid !== peer.uid) {
        return 'not_owned';
      }
      if (!existing.active || existing.revokedAtMs !== undefined) {
        return 'already_inactive';
      }
      this.revokeSession(questSessionId);
      return 'unlinked';
    },

    revokeOsDesktopSession(osSessionId: string): number {
      let count = 0;
      for (const rec of sessionsById.values()) {
        if (rec.active && rec.desktopSubject.osSessionId === osSessionId) {
          if (this.revokeSession(rec.questSessionId)) {
            count += 1;
          }
        }
      }
      return count;
    },

    applyDecisionStateChange(event: DecisionAuthorityStateChangeEvent): void {
      const key = taskKey(event.projectId, event.taskId);
      if (event.kind === 'registered') {
        taskDecisionHints.set(key, {
          humanDecisionApprovedHeadSha: event.headSha,
          humanMergeAuthorizedHeadSha:
            event.decisionKind === 'approve_and_merge' ? event.headSha : undefined,
          humanDecisionRevoked: false,
        });
      } else {
        taskDecisionHints.set(key, {
          humanDecisionRevoked: true,
        });
      }
    },

    setInvalidationListeners(listeners): void {
      onProjectPolicyInvalidated = listeners.onProjectPolicyInvalidated;
      onTaskInvalidated = listeners.onTaskInvalidated;
      onSessionInvalidated = listeners.onSessionInvalidated;
    },

    getProjectPolicy(projectId: string): TrustedProjectPolicyRecord | undefined {
      return projects.get(projectId);
    },

    getTaskPin(projectId: string, taskId: string): TrustedTaskPinRecord | undefined {
      return taskPins.get(taskKey(projectId, taskId));
    },

    isPullRequestPinned(input): boolean {
      if (disposed) return false;
      const project = projects.get(input.projectId);
      const pin = taskPins.get(taskKey(input.projectId, input.taskId));
      if (!project || !project.active || !pin || !pin.active) return false;
      return (
        pin.repository === project.repository
        && pin.repositoryId === project.repositoryId
        && pin.repository === input.repository
        && pin.number === input.number
        && pin.pinnedExecutorProfileId !== project.reviewerProfileId
      );
    },

    resolveQuestSessionId(gateDecision: BotOperationGateDecision): string | undefined {
      if (disposed || !gateDecision.attestation.attested || !gateDecision.attestation.session) {
        return undefined;
      }
      const att = gateDecision.attestation.session;
      const uid = gateDecision.attestation.desktopSession?.uid;
      if (typeof uid !== 'number' || !Number.isInteger(uid) || uid < 0) {
        return undefined;
      }
      // Decision 3: Exact match on OS desktop subject; NEVER auto-select first session or fall back to UID.
      const dKey = desktopSubjectKey({
        osSessionId: att.sessionId,
        desktopSessionId: att.desktopSessionId,
        subjectPid: att.subjectPid,
        subjectStartTimeTicks: att.subjectStartTimeTicks,
        uid,
      });
      const questSessionId = sessionIdByDesktopKey.get(dKey);
      if (!questSessionId) return undefined;
      const rec = sessionsById.get(questSessionId);
      if (!rec || !rec.active || rec.revokedAtMs !== undefined) return undefined;
      // B1: Reverse-verify that the stored record points back to this exact OS desktop subject.
      if (desktopSubjectKey(rec.desktopSubject) !== dKey) return undefined;
      return rec.questSessionId;
    },

    resolveOsSessionLink(questSessionId: string) {
      if (disposed) return undefined;
      const rec = sessionsById.get(questSessionId);
      if (!rec || !rec.active || rec.revokedAtMs !== undefined) return undefined;
      return Object.freeze({
        questSessionId: rec.questSessionId,
        osSessionId: rec.desktopSubject.osSessionId,
        desktopSessionId: rec.desktopSubject.desktopSessionId,
        initiatorId: rec.initiatorId,
        humanId: rec.humanId,
        humanLogin: rec.humanLogin,
      });
    },

    resolveHumanInitiatorId(questSessionId: string): string | undefined {
      if (disposed) return undefined;
      const rec = sessionsById.get(questSessionId);
      if (!rec || !rec.active || rec.revokedAtMs !== undefined) return undefined;
      return rec.initiatorId;
    },

    isSessionLive(questSessionId: string): boolean {
      if (disposed) return false;
      const rec = sessionsById.get(questSessionId);
      return Boolean(rec && rec.active && rec.revokedAtMs === undefined);
    },

    getSession(questSessionId: string): LiveSessionRecord | undefined {
      if (disposed) return undefined;
      const rec = sessionsById.get(questSessionId);
      if (!rec) return undefined;
      return Object.freeze({
        sessionId: rec.questSessionId,
        humanId: rec.humanId,
        humanLogin: rec.humanLogin,
        active: rec.active,
        ...(rec.revokedAtMs !== undefined ? { revokedAtMs: rec.revokedAtMs } : {}),
      });
    },

    getTask(projectId: string, taskId: string): LiveTaskRecord | undefined {
      if (disposed) return undefined;
      const project = projects.get(projectId);
      const pin = taskPins.get(taskKey(projectId, taskId));
      if (!project || !project.active || !pin || !pin.active) return undefined;
      if (
        pin.repository !== project.repository
        || pin.repositoryId !== project.repositoryId
        || pin.pinnedExecutorProfileId === project.reviewerProfileId
      ) {
        return undefined;
      }
      if (
        project.mergeIdentityMode === 'agent_profile'
        && project.defaultExecutorProfileId !== undefined
        && pin.pinnedExecutorProfileId !== project.defaultExecutorProfileId
      ) {
        return undefined;
      }
      const hint = taskDecisionHints.get(taskKey(projectId, taskId));
      return Object.freeze({
        projectId: pin.projectId,
        taskId: pin.taskId,
        provider: 'github',
        repository: pin.repository,
        repositoryId: pin.repositoryId,
        pinnedExecutorProfileId: pin.pinnedExecutorProfileId,
        mergeIdentityMode: project.mergeIdentityMode,
        mergePolicyRevision: project.mergePolicyRevision,
        active: true,
        ...(hint?.humanDecisionApprovedHeadSha !== undefined
          ? { humanDecisionApprovedHeadSha: hint.humanDecisionApprovedHeadSha }
          : {}),
        ...(hint?.humanMergeAuthorizedHeadSha !== undefined
          ? { humanMergeAuthorizedHeadSha: hint.humanMergeAuthorizedHeadSha }
          : {}),
        ...(hint?.humanDecisionRevoked === true ? { humanDecisionRevoked: true } : {}),
      });
    },

    resolveReviewerProfileId(input): string | undefined {
      if (disposed) return undefined;
      const project = projects.get(input.projectId);
      const pin = taskPins.get(taskKey(input.projectId, input.taskId));
      if (!project || !project.active || !pin || !pin.active) return undefined;
      // Decision 2: Project-fixed reviewerProfileId strictly separated from pinned executor.
      if (project.reviewerProfileId === pin.pinnedExecutorProfileId) return undefined;
      return project.reviewerProfileId;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      projects.clear();
      taskPins.clear();
      activeProjectByTaskId.clear();
      taskDecisionHints.clear();
      sessionsById.clear();
      sessionIdByDesktopKey.clear();
    },
  };
}
