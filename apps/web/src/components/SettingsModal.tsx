import type { ConnectionState } from '@quest/client';
import type {
  AgentAvailability,
  ChannelBridgeInfo,
  GitLabProviderConfigView,
  LegacyDemoCleanupResult,
  LegacyDemoDataSummary,
  SaveGitLabConfigInput,
} from '@quest/protocol';
import { Lock, RefreshCw, ShieldAlert, ShieldCheck, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAvailabilityMeta } from '../utils/agentDisplay';
import type { GitHubAuthAction } from '../utils/desktopBridge';
import {
  canStartGitHubAuthorization,
  describeGitHubAuthStatus,
  getGitHubAuthActionFeedback,
  readGitHubAuthStatus,
  triggerGitHubAuthorization,
  type GitHubAuthSnapshot,
} from '../utils/githubAuth';
import { AgentIcon } from './AgentIcon';

interface SettingsModalProps {
  sessionEpoch: number;
  connectionState: ConnectionState;
  agentAvailability: AgentAvailability[];
  recheckingAvailability: boolean;
  onRecheckAvailability: () => Promise<void>;
  legacyDemoData: LegacyDemoDataSummary | null;
  cleaningLegacyDemo: boolean;
  onCleanupLegacyDemo: () => Promise<LegacyDemoCleanupResult>;
  bridges: ChannelBridgeInfo[];
  gitlabConfig: GitLabProviderConfigView;
  onSaveGitLab: (input: SaveGitLabConfigInput) => Promise<void>;
  onClose: () => void;
}

export function SettingsModal({
  sessionEpoch,
  connectionState,
  agentAvailability,
  recheckingAvailability,
  onRecheckAvailability,
  legacyDemoData,
  cleaningLegacyDemo,
  onCleanupLegacyDemo,
  bridges,
  gitlabConfig,
  onSaveGitLab,
  onClose,
}: SettingsModalProps) {
  const [baseUrl, setBaseUrl] = useState(gitlabConfig.baseUrl);
  const [projectId, setProjectId] = useState(gitlabConfig.projectId);
  const [botTokens, setBotTokens] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);

  const [githubSnapshot, setGithubSnapshot] = useState<GitHubAuthSnapshot | null>(null);
  const [githubLoading, setGithubLoading] = useState(true);
  const [githubSubmittingAction, setGithubSubmittingAction] = useState<GitHubAuthAction | null>(null);
  const [githubAwaitingWindow, setGithubAwaitingWindow] = useState(false);
  const [githubFeedback, setGithubFeedback] = useState<{
    tone: 'info' | 'neutral' | 'danger';
    message: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(sessionEpoch);
  const githubStatusSeqRef = useRef(0);
  const githubActionSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      githubStatusSeqRef.current += 1;
      githubActionSeqRef.current += 1;
    };
  }, []);

  const refreshGitHubStatus = useCallback(async (options?: { userInitiated?: boolean }) => {
    const epoch = sessionEpochRef.current;
    const seq = ++githubStatusSeqRef.current;
    setGithubLoading(true);
    const next = await readGitHubAuthStatus();
    if (!mountedRef.current || sessionEpochRef.current !== epoch || githubStatusSeqRef.current !== seq) {
      return;
    }
    setGithubSnapshot(next);
    setGithubLoading(false);
    if (!canStartGitHubAuthorization(next)) {
      setGithubAwaitingWindow(false);
    } else if (next.status.authorizationPending === true) {
      // Coordinator reports an active pending flow for this session: keep cancel controls visible
      // across early manual refreshes and SettingsModal close/reopen without duplicate starts.
      setGithubAwaitingWindow(true);
    } else if (options?.userInitiated) {
      setGithubAwaitingWindow(false);
      setGithubFeedback((prev) => (prev?.tone === 'info' ? null : prev));
    }
  }, []);

  useEffect(() => {
    sessionEpochRef.current = sessionEpoch;
    githubStatusSeqRef.current += 1;
    githubActionSeqRef.current += 1;
    setGithubSnapshot(null);
    setGithubSubmittingAction(null);
    setGithubAwaitingWindow(false);
    setGithubFeedback(null);
    void refreshGitHubStatus();
  }, [sessionEpoch, refreshGitHubStatus]);

  const handleGitHubAction = async (action: GitHubAuthAction) => {
    const epoch = sessionEpochRef.current;
    const actionSeq = ++githubActionSeqRef.current;
    setGithubSubmittingAction(action);
    setGithubFeedback(null);

    const result = await triggerGitHubAuthorization(action);
    if (!mountedRef.current || sessionEpochRef.current !== epoch || githubActionSeqRef.current !== actionSeq) {
      return;
    }
    setGithubSubmittingAction(null);

    const feedback = getGitHubAuthActionFeedback(action, result.status);
    setGithubFeedback({ tone: feedback.tone, message: feedback.message });
    setGithubAwaitingWindow(feedback.awaitingWindow);

    // Always re-read from the isolated service so displayed status reflects real service state.
    await refreshGitHubStatus();
  };

  const githubPresentation = githubSnapshot ? describeGitHubAuthStatus(githubSnapshot) : null;
  const isInteractiveLocked =
    githubSnapshot?.status.state === 'locked' && githubPresentation?.canAuthorize === true;
  const githubBadgeDotClass =
    githubPresentation?.badgeTone === 'success'
      ? 'bg-success'
      : githubPresentation?.badgeTone === 'info'
        ? 'bg-info'
        : githubPresentation?.badgeTone === 'accent'
          ? 'bg-accent'
          : githubPresentation?.badgeTone === 'danger'
            ? 'bg-danger'
            : 'bg-content-tertiary';
  const githubBadgeTextClass =
    githubPresentation?.badgeTone === 'success'
      ? 'text-success'
      : githubPresentation?.badgeTone === 'info'
        ? 'text-info'
        : githubPresentation?.badgeTone === 'accent'
          ? 'text-accent'
          : githubPresentation?.badgeTone === 'danger'
            ? 'text-danger'
            : 'text-content-secondary';

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleCleanup = async () => {
    setCleanupNotice(null);
    setCleanupError(null);
    try {
      const res = await onCleanupLegacyDemo();
      const parts: string[] = [];
      parts.push(`已清理 ${res.removedTaskIds.length} 个未修改的旧演示任务`);
      if (res.removedDemoRole) parts.push('已移除旧 Demo Bot 角色');
      if (res.retainedTasks.length > 0) {
        parts.push(`保留 ${res.retainedTasks.length} 个包含用户或真实会话记录的任务`);
      }
      if (res.demoRoleRetainedReason) {
        parts.push(res.demoRoleRetainedReason);
      }
      setCleanupNotice(parts.join('；'));
    } catch (err) {
      setCleanupError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    setSaveError(null);
    try {
      await onSaveGitLab({
        baseUrl,
        projectId,
        roleBotTokens: botTokens,
      });
      setBotTokens({});
      setSavedMsg('已保存至本地 ~/.quest/credentials.json (0600)');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-content-primary/25 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        className="w-full max-w-xl max-h-[88vh] overflow-y-auto bg-surface-card border border-divider rounded-card shadow-lg p-5 flex flex-col gap-5"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 id="settings-modal-title" className="text-base font-medium text-content-primary">
            本机 Agent、通道与凭据设置
          </h3>
          <button
            type="button"
            aria-label="关闭设置"
            onClick={onClose}
            className="text-content-secondary hover:text-content-primary p-1 rounded-btn focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Section 0: Local BaseAgent Availability */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-content-tertiary">本机 BASEAGENT 可用性</div>
            <button
              type="button"
              disabled={recheckingAvailability}
              onClick={() => void onRecheckAvailability()}
              className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40"
            >
              <RefreshCw className={`w-3 h-3 ${recheckingAvailability ? 'animate-spin' : ''}`} />
              <span>{recheckingAvailability ? '检测中…' : '重新检测'}</span>
            </button>
          </div>
          <div className="flex flex-col gap-1.5">
            {agentAvailability.map((item) => {
              const meta = getAvailabilityMeta(item.status);
              return (
                <div
                  key={item.roleId}
                  className="flex items-start justify-between gap-3 px-3 py-2 rounded-btn bg-surface-panel border border-divider"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <AgentIcon roleId={item.roleId} runtimeKind={item.runtimeKind} className="w-4 h-4 mt-0.5" />
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-medium text-content-primary">{item.roleName}</span>
                        <span className="text-[10px] font-mono text-content-tertiary">{item.command}</span>
                        {item.version ? (
                          <span className="text-[10px] font-mono text-content-tertiary truncate max-w-[180px]">
                            {item.version}
                          </span>
                        ) : null}
                      </div>
                      <span className="text-[11px] text-content-secondary">{item.detail}</span>
                    </div>
                  </div>
                  <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium shrink-0 ${meta.textClass}`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                    <span>{meta.label}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Optional Section: Legacy Demo Data Safe Cleanup */}
        {legacyDemoData?.hasLegacyDemoData ? (
          <div className="border-t border-divider pt-4 flex flex-col gap-2">
            <div className="text-xs font-medium text-content-tertiary">旧版演示数据安全清理</div>
            <div className="rounded-btn bg-surface-panel border border-divider p-3 flex flex-col gap-2 text-xs">
              <div className="text-content-secondary">
                检测到旧版数据库中的演示数据：可安全清理{' '}
                <span className="font-mono text-content-primary">
                  {legacyDemoData.removableTasks.length}
                </span>{' '}
                个未修改的演示任务
                {legacyDemoData.removableDemoRole ? '及未被引用的 Demo Bot 角色' : ''}；
                {legacyDemoData.retainedTasks.length > 0
                  ? `另有 ${legacyDemoData.retainedTasks.length} 个任务包含真实修改或对话，将自动保留。`
                  : '不会删除任何用户真实任务与历史记录。'}
              </div>
              {legacyDemoData.retainedTasks.length > 0 ? (
                <div className="flex flex-col gap-1 text-[11px] text-content-secondary">
                  {legacyDemoData.retainedTasks.map((t) => (
                    <div key={t.taskId} className="truncate">
                      保留 {t.code} {t.title}（{t.reason}）
                    </div>
                  ))}
                </div>
              ) : null}
              {legacyDemoData.demoRoleRetainedReason ? (
                <div className="text-[11px] text-content-secondary">
                  Demo Bot 角色：{legacyDemoData.demoRoleRetainedReason}
                </div>
              ) : null}
              {cleanupNotice ? <div className="text-[11px] text-success">{cleanupNotice}</div> : null}
              {cleanupError ? (
                <div role="alert" className="text-[11px] text-danger">
                  {cleanupError}
                </div>
              ) : null}
              {legacyDemoData.removableTasks.length > 0 || legacyDemoData.removableDemoRole ? (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={cleaningLegacyDemo}
                    onClick={() => void handleCleanup()}
                    className="inline-flex items-center gap-1.5 rounded-btn border border-divider bg-surface-bg px-3 py-1 text-xs text-danger hover:bg-danger-light disabled:opacity-40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{cleaningLegacyDemo ? '正在清理…' : '安全清理可识别的旧演示数据'}</span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Section 1: ChannelBridges */}
        <div className="flex flex-col gap-2">
          <div className="text-xs font-medium text-content-tertiary">CHANNEL BRIDGES（通信桥接层）</div>
          <div className="flex flex-col gap-1.5">
            {bridges.map((b) => (
              <div
                key={b.id}
                className="flex items-center justify-between gap-3 px-3 py-2 rounded-btn bg-surface-panel border border-divider"
              >
                <div className="flex flex-col gap-0.5 min-w-0">
                  <span className="text-xs font-medium text-content-primary">{b.name}</span>
                  {b.detail ? <span className="text-[11px] text-content-secondary truncate">{b.detail}</span> : null}
                </div>
                <span className="flex items-center gap-1.5 text-[11px] font-mono text-content-secondary shrink-0">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      b.status === 'connected' ? 'bg-success' : 'bg-content-tertiary'
                    }`}
                  />
                  {b.status === 'connected' ? '已连接' : '未配置'}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Section 2: GitHub Personal Authorization (OS-Isolated Credentials) */}
        <section
          aria-label="GitHub 本人授权"
          className="border-t border-divider pt-4 flex flex-col gap-2.5"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 min-w-0">
              <div className="text-xs font-medium text-content-tertiary">GITHUB 本人授权</div>
              {githubPresentation ? (
                <span className="text-[11px] font-mono text-content-secondary px-1.5 py-0.5 rounded-md bg-surface-subtle border border-divider shrink-0">
                  {githubPresentation.platformLabel}
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {githubPresentation ? (
                <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${githubBadgeTextClass}`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${githubBadgeDotClass}`} />
                  <span>{githubPresentation.badgeLabel}</span>
                </span>
              ) : (
                <span className="text-[11px] text-content-tertiary">读取中…</span>
              )}
              <button
                type="button"
                disabled={githubLoading || githubSubmittingAction !== null}
                onClick={() => void refreshGitHubStatus({ userInitiated: true })}
                className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
              >
                <RefreshCw className={`w-3 h-3 ${githubLoading ? 'animate-spin' : ''}`} />
                <span>{githubLoading ? '刷新中…' : '刷新状态'}</span>
              </button>
            </div>
          </div>

          <div className="rounded-btn bg-surface-panel border border-divider p-3 flex flex-col gap-2.5 text-xs">
            <div className="flex items-start gap-2 text-[11px] text-content-secondary">
              {githubPresentation?.bound ? (
                <ShieldCheck className="w-3.5 h-3.5 text-success shrink-0 mt-0.5" />
              ) : githubPresentation?.badgeTone === 'accent' ? (
                <Lock className="w-3.5 h-3.5 text-accent shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-3.5 h-3.5 text-content-secondary shrink-0 mt-0.5" />
              )}
              <div className="flex flex-col gap-1 min-w-0">
                <div>
                  用途：仅用于你本人批准 GitHub PR；合入由独立执行者（公输）在门禁通过后完成。仅处理本人授权，智能体 Bot 导入暂未开放。
                </div>
                <div className="text-content-tertiary">
                  一次性验证地址与短码只会在受保护窗口中出现，不会出现在当前界面、日志或聊天中；本区不接受手动输入密钥或令牌。
                </div>
              </div>
            </div>

            {connectionState !== 'connected' ? (
              <div className="rounded-md bg-surface-bg border border-divider px-2.5 py-1.5 text-[11px] text-content-secondary">
                当前与本地 Daemon 连接已中断（已保留表单草稿），网络恢复后可继续核对设置。
              </div>
            ) : null}

            {githubPresentation ? (
              githubPresentation.bound && githubSnapshot ? (
                <div className="rounded-md bg-surface-bg border border-divider p-2.5 flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] text-content-secondary">当前绑定账号</span>
                    <span className="font-mono text-xs font-medium text-content-primary break-all">
                      {githubSnapshot.status.account}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-content-secondary">已授权仓库范围</span>
                    {githubSnapshot.status.repositories.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {githubSnapshot.status.repositories.map((repo) => (
                          <span
                            key={repo}
                            title={repo}
                            className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-surface-panel border border-divider text-content-primary max-w-full truncate"
                          >
                            {repo}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] text-content-tertiary">
                        暂未返回仓库清单；绑定账号不代表对特定仓库拥有批准权限，请在受保护授权窗口或 GitHub 设置中确认范围。
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-content-secondary">{githubPresentation.reasonSummary}</div>
                </div>
              ) : githubPresentation.canAuthorize && !githubPresentation.reasonTitle ? (
                <div className="rounded-md bg-surface-bg border border-divider p-2.5 flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-content-secondary">当前绑定账号</span>
                    <span className="text-[11px] font-mono text-content-tertiary">尚未绑定</span>
                  </div>
                  <div className="text-[11px] text-content-secondary">{githubPresentation.reasonSummary}</div>
                </div>
              ) : (
                <div
                  role={githubSnapshot?.readFailed || githubPresentation.badgeTone === 'danger' ? 'alert' : undefined}
                  className="rounded-md bg-surface-bg border border-divider p-2.5 flex flex-col gap-1.5"
                >
                  {githubPresentation.reasonTitle ? (
                    <div className="text-xs font-medium text-content-primary">
                      {githubPresentation.reasonTitle}
                    </div>
                  ) : null}
                  <div className="text-[11px] text-content-secondary">{githubPresentation.reasonSummary}</div>
                  {githubPresentation.nextSteps.length > 0 ? (
                    <div className="flex flex-col gap-1 pt-0.5">
                      <div className="text-[11px] font-medium text-content-primary">可执行下一步</div>
                      <ol className="list-decimal list-inside flex flex-col gap-0.5 text-[11px] text-content-secondary">
                        {githubPresentation.nextSteps.map((step) => (
                          <li key={step}>{step}</li>
                        ))}
                      </ol>
                    </div>
                  ) : null}
                </div>
              )
            ) : (
              <div className="rounded-md bg-surface-bg border border-divider p-2.5 text-[11px] text-content-secondary">
                正在读取桌面受保护授权状态…
              </div>
            )}

            {githubFeedback ? (
              <div
                role={githubFeedback.tone === 'danger' ? 'alert' : 'status'}
                className={
                  githubFeedback.tone === 'danger'
                    ? 'rounded-md bg-danger-light border border-danger/30 px-2.5 py-2 text-[11px] text-danger'
                    : githubFeedback.tone === 'info'
                      ? 'rounded-md bg-surface-bg border border-info/40 px-2.5 py-2 text-[11px] text-content-primary'
                      : 'rounded-md bg-surface-bg border border-divider px-2.5 py-2 text-[11px] text-content-secondary'
                }
              >
                {githubFeedback.message}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 flex-wrap">
              {githubAwaitingWindow ? (
                <>
                  <button
                    type="button"
                    disabled={githubSubmittingAction !== null}
                    onClick={() => void handleGitHubAction('cancel')}
                    className="border border-divider rounded-btn bg-surface-bg px-3 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
                  >
                    {githubSubmittingAction === 'cancel' ? '正在取消…' : '取消授权'}
                  </button>
                  <button
                    type="button"
                    disabled={githubLoading || githubSubmittingAction !== null}
                    onClick={() => void refreshGitHubStatus({ userInitiated: true })}
                    className="bg-content-primary text-surface-bg rounded-btn px-3 py-1 text-xs font-medium hover:opacity-90 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
                  >
                    {githubLoading ? '正在核对…' : '已完成，刷新状态'}
                  </button>
                </>
              ) : githubPresentation?.bound ? (
                <button
                  type="button"
                  disabled={!githubPresentation.canAuthorize || githubLoading || githubSubmittingAction !== null}
                  onClick={() => void handleGitHubAction('reauthenticate')}
                  className="border border-divider rounded-btn bg-surface-bg px-3 py-1 text-xs font-medium text-content-primary hover:bg-surface-subtle disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
                >
                  {githubSubmittingAction === 'reauthenticate' ? '正在启动受保护窗口…' : '重新认证'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!githubPresentation?.canAuthorize || githubLoading || githubSubmittingAction !== null}
                  onClick={() => void handleGitHubAction('connect')}
                  className="bg-content-primary text-surface-bg rounded-btn px-3 py-1 text-xs font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
                >
                  {githubSubmittingAction === 'connect'
                    ? isInteractiveLocked
                      ? '正在触发系统核验…'
                      : '正在启动受保护窗口…'
                    : isInteractiveLocked
                      ? '核验身份并发起授权'
                      : '发起本人授权'}
                </button>
              )}
            </div>
          </div>
        </section>

        {/* Section 3: Self-hosted GitLab & Per-Role Bot Identities */}
        <section
          aria-label="自建 GitLab 与角色 Bot 凭据"
          className="border-t border-divider pt-4 flex flex-col gap-3"
        >
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium text-content-tertiary">自建 GITLAB 与角色 BOT 凭据</div>
            <span className="flex items-center gap-1 text-[11px] text-content-secondary">
              <ShieldCheck className="w-3.5 h-3.5 text-success" />
              <span>仅本地 0600 存储</span>
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">GitLab Base URL</label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://gitlab.internal.corp"
                className="border border-divider rounded-md px-2.5 py-1.5 text-xs font-mono bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">默认 Project ID / 路径</label>
              <input
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                placeholder="team/quest"
                className="border border-divider rounded-md px-2.5 py-1.5 text-xs font-mono bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
          </div>

          <div className="rounded-btn bg-surface-panel border border-divider p-2.5 flex flex-col gap-1 text-[11px] text-content-secondary">
            <div className="font-medium text-content-primary">PR / MR 审批与合入说明</div>
            <div>
              已停用本地保存个人 GitLab PAT 供最终 Approve &amp; Merge。新的 GitHub PR / GitLab MR 审批与自动合入统一在个人助理中完成，并需受信宿主提供隔离授权。
            </div>
            {gitlabConfig.hasPersonalPat ? (
              <div className="text-content-tertiary">
                检测到本地已有历史个人 PAT 记录，已按只读兼容保留，不会用于审批或合入，也不会被自动删除。
              </div>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-xs text-content-secondary">各 AgentRole 专属 GitLab Project Bot Token</span>
            {gitlabConfig.roleBots.map((bot) => (
              <div
                key={bot.roleId}
                className="p-2.5 rounded-btn bg-surface-panel border border-divider flex flex-col gap-1.5"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-content-primary">
                    {bot.displayName}{' '}
                    <span className="font-mono text-[11px] text-content-tertiary">({bot.roleName})</span>
                  </span>
                  <span className="font-mono text-[11px] text-content-secondary">
                    {bot.configured ? '● 已绑定' : '○ 未绑定'}
                  </span>
                </div>
                <input
                  type="password"
                  value={botTokens[bot.roleId] ?? ''}
                  onChange={(e) => setBotTokens((prev) => ({ ...prev, [bot.roleId]: e.target.value }))}
                  placeholder={bot.configured ? '留空保持不变…' : `输入 ${bot.displayName} 的 Project Access Token (glpat-...)`}
                  className="border border-divider rounded-md px-2.5 py-1 text-xs font-mono bg-surface-bg text-content-primary focus:outline-none"
                />
              </div>
            ))}
          </div>

          {savedMsg ? <div className="text-xs text-success">{savedMsg}</div> : null}
          {saveError ? (
            <div role="alert" className="text-xs text-danger">
              {saveError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="border border-divider rounded-btn px-3.5 py-1.5 text-sm text-content-secondary hover:text-content-primary"
            >
              关闭
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-sm font-medium hover:opacity-90 disabled:opacity-40"
            >
              保存凭据
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
