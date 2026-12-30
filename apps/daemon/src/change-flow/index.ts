import { createHash, randomUUID } from 'node:crypto';
import type {
  ApproveChangeInput, ChangeApproval, ChangeApprovalAction, ChangeFacts,
  GitHubMergeIdentityMode, QuestEvent, TrackChangeInput,
} from '@quest/protocol';
import type { QuestStore } from '../store.js';
import { ChangeWriteRejected, type ChangeAccess, type ChangeRequest, type StoredChange } from './contracts.js';
import { ChangeError, checkedFacts, matchesRemote, nonempty, parseChange } from './facts.js';

export type { ChangeAccess, ChangeProvider } from './contracts.js';
export { ChangeError } from './facts.js';

export { ChangeWriteRejected } from './contracts.js';

function requestFor(sessionId: string, input: { clientMsgId: string }, fields: string[], target: string): ChangeRequest {
  if (!input || !nonempty(input.clientMsgId) || Object.keys(input).some(k => !fields.includes(k))) {
    throw new ChangeError(400, '无效请求');
  }
  const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return { key: hash([sessionId, input.clientMsgId]), fingerprint: hash([target, ...fields.map(k => Reflect.get(input, k))]) };
}

async function bounded<T>(action: () => Promise<T>, timeoutMs = 15_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([action(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function changed(a: ChangeFacts, b: ChangeFacts) {
  return a.headSha !== b.headSha || a.baseRef !== b.baseRef || a.baseSha !== b.baseSha;
}

// Mergeability can depend on this very approval. Enforce it only before merge.
function readyForApproval(facts: ChangeFacts) {
  return (facts.checks === 'pending' || facts.checks === 'passed') &&
    facts.independentReview === 'passed' && nonempty(facts.review) && nonempty(facts.impact);
}

export class ChangeFlow {
  private readonly busy = new Set<string>();
  private closed = false;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly store: QuestStore,
    private readonly access: ChangeAccess,
    private readonly publish: (event: QuestEvent) => void,
  ) {}

  start() {
    const poll = () => {
      for (const { change } of this.store.listChanges()) {
        if (['pending', 'confirming', 'waiting_checks', 'merging'].includes(change.status)) {
          void this.refresh(change.id).catch(() => { /* Durable state is retried on the next sweep. */ });
        }
      }
    };
    this.timer = setInterval(poll, this.access.pollMs ?? 30_000);
    this.timer.unref();
    poll();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
  }

  private async exclusive(url: string, run: () => Promise<ChangeApproval>) {
    const key = url.toLowerCase();
    if (this.busy.has(key)) throw new ChangeError(409, '正在核对变更，请稍后刷新');
    this.busy.add(key);
    try {
      return await run();
    } finally {
      this.busy.delete(key);
    }
  }

  private find(id: string) {
    const row = this.store.getChange(id);
    if (!row) throw new ChangeError(404, '找不到变更');
    return row;
  }

  private replay(request: ChangeRequest) {
    const hit = this.store.findChangeRequest(request.key);
    if (!hit) return;
    if (hit.fingerprint !== request.fingerprint) throw new ChangeError(409, '请求编号冲突');
    return this.find(hit.id).change;
  }

  private authorize(sessionId: string, target: Pick<ChangeApproval, 'taskId' | 'executorProfileId' | 'url'>,
    action: 'inspect' | 'approve' | 'merge', previous?: StoredChange,
    opts?: { explicitHumanMergeGrant?: boolean }) {
    const { taskId, executorProfileId, url } = target;
    const ref = parseChange(url);
    const task = this.store.getTask(taskId);
    const project = task?.projectId && this.store.getProject(task.projectId);
    const profile = this.store.getProfile(executorProfileId);
    if (this.closed || !this.store.hasActiveHumanSession(sessionId) || !task || !project || !project.isGitRepo ||
        !matchesRemote(project.remoteUrl, ref) || !profile) {
      throw new ChangeError(403, '请核对人类会话、执行身份和项目仓库');
    }
    const members = task.participants.filter(p => p.type === 'agent_role' && p.id === profile.id);
    const pinned = task.memberProfiles?.filter(p => p.id === profile.id) ?? [];
    if (members.length !== 1 || pinned.length !== 1 || !nonempty(pinned[0].name) ||
        members[0].name !== pinned[0].name || (previous && previous.change.executorName !== pinned[0].name)) {
      throw new ChangeError(403, '任务执行成员或固定身份缺失、冲突或已变化，请核对任务');
    }
    // Legacy projects without githubMergePolicy default to agent_profile (never silently escalate to human).
    const mergeIdentityMode: GitHubMergeIdentityMode =
      ref.provider === 'github' ? (project.githubMergePolicy?.mode ?? 'agent_profile') : 'agent_profile';
    const mergePolicyRevision = ref.provider === 'github' ? (project.githubMergePolicyRevision ?? 0) : 0;
    const receiptOnly = action === 'inspect' && previous?.intent === 'merge_sent';
    if (
      !receiptOnly
      && ref.provider === 'github'
      && project.githubMergePolicy?.mode === 'agent_profile'
      && project.githubMergePolicy.executorProfileId
      && project.githubMergePolicy.executorProfileId !== executorProfileId
    ) {
      throw new ChangeError(403, '项目已指定其他合入智能体，请核对项目合入策略与执行者');
    }
    if (previous && !receiptOnly) {
      const previousMode: GitHubMergeIdentityMode = previous.mergeIdentityMode ?? 'agent_profile';
      const previousPolicyRevision = previous.mergePolicyRevision ?? 0;
      if (previousMode !== mergeIdentityMode || previousPolicyRevision !== mergePolicyRevision) {
        throw new ChangeError(403, '项目合入身份策略已变更，请重新核对并追踪');
      }
    }
    const humanMergeAuthorized =
      mergeIdentityMode === 'human'
      && action === 'merge'
      && (opts?.explicitHumanMergeGrant === true || previous?.intent === 'confirmed' || previous?.intent === 'merge_sent');
    const projectId = project.id;
    const deadline = performance.now() + (this.access.writeTimeoutMs ?? 15_000);
    let grant;
    try {
      grant = this.access.authorize({
        sessionId, projectId, taskId, executorProfileId, ref, action,
        mergeIdentityMode: receiptOnly ? undefined : mergeIdentityMode,
        mergePolicyRevision: receiptOnly ? undefined : mergePolicyRevision,
        humanMergeAuthorized,
        // Provider preparation may await several reads. Recheck local scope immediately before dispatch.
        assertCurrent: () => {
          if (!previous || this.closed || action === 'inspect') throw new ChangeWriteRejected();
          const latest = this.store.getChange(previous.change.id);
          const expectedIntentOk = action === 'approve'
            ? (latest?.intent === 'submitted' || latest?.intent === 'approve_only_submitted')
            : latest?.intent === 'merge_sent';
          if (!latest || latest.change.revision !== previous.change.revision + 1 ||
              latest.sessionId !== sessionId || !expectedIntentOk ||
              performance.now() >= deadline) throw new ChangeWriteRejected();
          this.authorize(sessionId, target, action, previous, opts);
        },
      });
    } catch {
      throw new ChangeError(403, '无法核实授权，请重新认证');
    }
    if (!grant || !nonempty(grant.humanLogin) || !nonempty(grant.bindingId) ||
        (previous && (projectId !== previous.projectId || previous.humanLogin !== grant.humanLogin ||
          (!receiptOnly && previous.bindingId !== grant.bindingId)))) {
      throw new ChangeError(403, '授权无效，请重新认证并核对执行者');
    }
    const mergeActorLabel = mergeIdentityMode === 'human' ? grant.humanLogin : pinned[0].name;
    return {
      ...grant,
      projectId,
      executorName: pinned[0].name,
      mergeIdentityMode,
      mergePolicyRevision,
      mergeActorLabel,
    };
  }

  private async inspect(row: StoredChange, sessionId = row.sessionId) {
    const { url } = row.change;
    const { provider } = this.authorize(sessionId, row.change, 'inspect', row);
    const facts = await bounded(() => provider.inspect(parseChange(url)));
    this.authorize(sessionId, row.change, 'inspect', row);
    return checkedFacts(parseChange(url), url, facts, row.humanLogin);
  }

  private save(row: StoredChange, status: ChangeApproval['status'], intent: StoredChange['intent'],
    reason?: string, facts?: ChangeFacts, request?: ChangeRequest) {
    if (this.closed) throw new ChangeError(503, '服务已关闭');
    const change = { ...row.change, ...facts, status, reason, revision: row.change.revision + 1 };
    const next = { ...row, change, intent };
    const events = this.store.commitAssistantChanges(emit => {
      const blocked = status === 'blocked' || status === 'stale';
      this.store.appendOperationAudit({
        id: randomUUID(), ts: Date.now(), operationId: 'task.resolve_approval',
        actorKind: 'human', actorId: 'human:' + row.sessionId, entry: request ? 'web' : 'system',
        scopeKind: 'task', targetId: change.taskId, approvalId: change.id,
        decision: blocked ? 'deny' : 'allow', outcome: blocked ? 'denied' : 'succeeded',
        reasonCode: 'change_' + status,
        paramsSummary: { executorProfileId: change.executorProfileId, revision: change.revision, intent },
      });
      if (request) this.store.bindChangeRequest(request, change.id);
      emit(this.store.saveChange(next));
      if (change.merged && !row.change.merged) {
        const { by, at, sha, url } = change.merged;
        emit(this.store.appendMessage({
          id: `receipt-${change.id}`, channelId: `ch-${change.taskId}`, taskId: change.taskId,
          kind: 'system', authorId: 'system', authorName: 'Quest', createdAt: Date.now(),
          content: `${change.url} 已由 ${by} 合入 · ${new Date(at).toISOString()} · ${sha} · ${url}`,
        }));
      }
    });
    events.forEach(this.publish);
    return next;
  }

  async track(sessionId: string, input: TrackChangeInput) {
    const request = requestFor(sessionId, input, ['clientMsgId', 'url', 'taskId', 'executorProfileId'], 'track');
    if (![input.taskId, input.url, input.executorProfileId].every(nonempty)) throw new ChangeError(400, '缺少追踪参数');
    const replay = this.replay(request);
    if (replay) return replay;
    return this.exclusive(input.url, async () => {
      const {
        provider, humanLogin, bindingId, projectId, executorName,
        mergeIdentityMode, mergePolicyRevision, mergeActorLabel,
      } = this.authorize(sessionId, input, 'inspect');
      const old = this.store.listChanges().find(r => r.change.url.toLowerCase() === input.url.toLowerCase());
      if (old && (old.change.taskId !== input.taskId || old.change.executorProfileId !== input.executorProfileId ||
          old.change.url !== input.url)) throw new ChangeError(409, '该变更已绑定其他任务、链接或执行者');
      if (old && !['stale', 'blocked'].includes(old.change.status)) {
        if (
          (old.mergeIdentityMode ?? 'agent_profile') !== mergeIdentityMode
          || (old.mergePolicyRevision ?? 0) !== mergePolicyRevision
        ) {
          throw new ChangeError(409, '项目合入身份策略已变更，请先刷新核对当前变更');
        }
        this.store.bindChangeRequest(request, old.change.id);
        return old.change;
      }
      const ref = parseChange(input.url);
      const raw = await bounded(() => provider.inspect({ ...ref }));
      const facts = checkedFacts(ref, input.url, raw, humanLogin);
      const change: ChangeApproval = { ...facts, merged: undefined, id: old?.change.id ?? randomUUID(),
        taskId: input.taskId, executorProfileId: input.executorProfileId, executorName,
        mergeIdentityMode, mergePolicyRevision, mergeActorLabel,
        status: 'pending', revision: old?.change.revision ?? 0 };
      const row: StoredChange = {
        change, sessionId, projectId, humanLogin, bindingId,
        mergeIdentityMode, mergePolicyRevision, intent: 'none',
      };
      this.authorize(sessionId, change, 'inspect', row);
      return this.save(row, facts.merged ? 'merged' : 'pending', 'none', undefined, facts, request).change;
    });
  }

  async approve(sessionId: string, id: string, input: ApproveChangeInput) {
    const request = requestFor(
      sessionId,
      input,
      [
        'clientMsgId',
        'expectedRevision',
        'expectedHeadSha',
        'action',
        'expectedMergeIdentityMode',
        'expectedMergePolicyRevision',
      ],
      'approve:' + id,
    );
    if (input.action !== undefined && input.action !== 'approve_and_merge' && input.action !== 'approve_only') {
      throw new ChangeError(400, '无效的审批动作');
    }
    if (
      input.expectedMergeIdentityMode !== undefined
      && input.expectedMergeIdentityMode !== 'human'
      && input.expectedMergeIdentityMode !== 'agent_profile'
    ) {
      throw new ChangeError(400, '无效的合入身份策略');
    }
    if (
      input.expectedMergePolicyRevision !== undefined
      && (!Number.isSafeInteger(input.expectedMergePolicyRevision) || input.expectedMergePolicyRevision < 0)
    ) {
      throw new ChangeError(400, '无效的合入策略版本');
    }
    const replay = this.replay(request);
    if (replay) return replay;
    const row = { ...this.find(id), sessionId };
    const c = row.change;
    const mergeMode: GitHubMergeIdentityMode = row.mergeIdentityMode ?? 'agent_profile';
    const policyRevision = row.mergePolicyRevision ?? 0;
    if (c.status !== 'pending' || input.expectedRevision !== c.revision || input.expectedHeadSha !== c.headSha) {
      throw new ChangeError(409, '审批已变化，请刷新');
    }
    if (
      (input.expectedMergeIdentityMode !== undefined && input.expectedMergeIdentityMode !== mergeMode)
      || (input.expectedMergePolicyRevision !== undefined && input.expectedMergePolicyRevision !== policyRevision)
    ) {
      throw new ChangeError(409, '项目合入身份策略已变化，请刷新核对');
    }
    // In human-merge mode, explicit 'approve_and_merge' is mandatory for auto-merge;
    // omitting action (ordinary/legacy approve) NEVER grants user-authorized merge.
    if (mergeMode === 'human' && input.action === undefined) {
      throw new ChangeError(400, '本人合入模式必须明确选择「批准并合入」或「仅批准」');
    }
    const effectiveAction: ChangeApprovalAction = input.action ?? 'approve_and_merge';
    return this.exclusive(c.url, async () => {
      const facts = await this.inspect(row);
      if (facts.merged && facts.headSha === c.headSha && facts.baseRef === c.baseRef) {
        return this.save(row, 'merged', 'none', undefined, facts, request).change;
      }
      if (changed(c, facts)) return this.save(row, 'stale', 'none', '版本已变化，请重新追踪', undefined, request).change;
      if (c.review !== facts.review || c.impact !== facts.impact || c.independentReview !== facts.independentReview ||
          c.title !== facts.title || c.approvedBy !== facts.approvedBy || !readyForApproval(facts)) {
        return this.save(row, 'blocked', 'none', '请核对独立审查、影响、检查和审批后重新追踪', facts, request).change;
      }
      if (effectiveAction === 'approve_only') {
        if (facts.approvedBy) {
          return this.save(row, 'pending', 'none', undefined, facts, request).change;
        }
        const { provider } = this.authorize(sessionId, c, 'approve', row);
        const submitted = this.save(row, 'confirming', 'approve_only_submitted', undefined, facts, request);
        try {
          await bounded(() => provider.approve(facts), this.access.writeTimeoutMs);
        } catch (error) {
          if (error instanceof ChangeWriteRejected) return this.rejected(submitted);
        }
        return this.reconcile(submitted);
      }
      this.authorize(sessionId, c, 'merge', row, { explicitHumanMergeGrant: mergeMode === 'human' });
      const { provider } = this.authorize(sessionId, c, 'approve', row);
      const submitted = this.save(row, 'confirming', 'submitted', undefined, facts, request);
      if (!facts.approvedBy) {
        try {
          await bounded(() => provider.approve(facts), this.access.writeTimeoutMs);
        } catch (error) {
          if (error instanceof ChangeWriteRejected) return this.rejected(submitted);
          // A response loss can follow a successful write. Only read back.
        }
      }
      return this.reconcile(submitted);
    });
  }

  private rejected(row: StoredChange) {
    return this.save(row, 'blocked', 'none', '平台拒绝写入，请核对权限和门禁后重新追踪').change;
  }

  async refresh(id: string, sessionId?: string) {
    const row = this.find(id);
    if (['merged', 'stale'].includes(row.change.status)) return row.change;
    // Replacement sessions may only recover a receipt. They cannot inherit an active write intent.
    const reader = row.intent === 'merge_sent' ? sessionId : undefined;
    return this.exclusive(row.change.url, () => this.reconcile(row, reader));
  }

  private async reconcile(row: StoredChange, reader?: string): Promise<ChangeApproval> {
    const c = row.change;
    let facts: ChangeFacts;
    try {
      facts = await this.inspect(row, reader);
    } catch (error) {
      if (this.closed) throw error;
      if (error instanceof ChangeError && row.intent !== 'merge_sent') {
        if (c.status === 'blocked' && c.reason === error.message) return c;
        return this.save(row, 'blocked', 'none', error.message).change;
      }
      const reason = '平台结果待核实，请检查网络与授权';
      return c.reason === reason ? c : this.save(row, c.status, row.intent, reason).change;
    }
    if (facts.merged && facts.headSha === c.headSha && facts.baseRef === c.baseRef) {
      return this.save(row, 'merged', 'none', undefined, facts).change;
    }
    if (row.intent === 'merge_sent') {
      const reason = '合入结果待核实，仅回读平台';
      return c.reason === reason ? c : this.save(row, 'merging', 'merge_sent', reason).change;
    }
    if (changed(c, facts)) return this.save(row, 'stale', 'none', '版本已变化，请重新追踪').change;
    if (row.intent === 'none') {
      const reason = c.status === 'blocked' ? c.reason : undefined;
      if (reason === c.reason && Object.keys(facts).every(k => Reflect.get(facts, k) === Reflect.get(c, k))) return c;
      return this.save(row, c.status, 'none', reason, facts).change;
    }
    if (!readyForApproval(facts) || facts.title !== c.title || facts.review !== c.review || facts.impact !== c.impact) {
      return this.save(row, 'blocked', 'none', '审查或检查未通过，请重新追踪', facts).change;
    }
    if (!facts.approvedBy) {
      if (row.intent === 'confirmed' || c.approvedBy) {
        return this.save(row, 'blocked', 'none', '审批已撤销，请重新追踪', facts).change;
      }
      const reason = '等待平台确认本人审批，请核对账号与权限';
      return c.reason === reason ? c : this.save(row, 'confirming', row.intent, reason, facts).change;
    }
    if (row.intent === 'approve_only_submitted') {
      // Ordinary approval never expands permission to auto-merge.
      return this.save(row, 'pending', 'none', undefined, facts).change;
    }
    if (row.intent === 'submitted') {
      const confirmed = this.save(row, 'waiting_checks', 'confirmed', undefined, facts);
      // Fresh inspection after persisting the handoff, even if checks already passed.
      if (facts.checks === 'passed') {
        setImmediate(() => {
          if (!this.closed) void this.refresh(c.id).catch(() => { /* Next poll resumes the handoff. */ });
        });
      }
      return confirmed.change;
    }
    if (facts.checks === 'pending') {
      return c.checks === 'pending' && !c.reason && c.mergeable === facts.mergeable ? c :
        this.save(row, 'waiting_checks', 'confirmed', undefined, facts).change;
    }
    if (!facts.mergeable) return this.save(row, 'blocked', 'none', '平台不允许合入', facts).change;
    let grant;
    try {
      grant = this.authorize(row.sessionId, c, 'merge', row);
    } catch {
      return this.save(row, 'blocked', 'none', '执行授权失效，请重新认证', facts).change;
    }
    const sent = this.save(row, 'merging', 'merge_sent', undefined, facts);
    try {
      await bounded(() => grant.provider.merge(facts, c.executorProfileId), this.access.writeTimeoutMs);
    } catch (error) {
      if (error instanceof ChangeWriteRejected) return this.rejected(sent);
      // Never replay merge on timeout, transport failure or restart.
    }
    return this.reconcile(sent);
  }
}
