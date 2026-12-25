import type {
  AgentAvailability,
  ChannelBridgeInfo,
  GitLabProviderConfigView,
  LegacyDemoCleanupResult,
  LegacyDemoDataSummary,
  SaveGitLabConfigInput,
} from '@quest/protocol';
import { RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { getAvailabilityMeta } from '../utils/agentDisplay';
import { AgentIcon } from './AgentIcon';

interface SettingsModalProps {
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
  const [personalPat, setPersonalPat] = useState('');
  const [botTokens, setBotTokens] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);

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
    try {
      await onSaveGitLab({
        baseUrl,
        projectId,
        ...(personalPat.trim() ? { personalPat: personalPat.trim() } : {}),
        roleBotTokens: botTokens,
      });
      setPersonalPat('');
      setBotTokens({});
      setSavedMsg('已加密保存至本地 ~/.quest/credentials.json (0600)');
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
      <div className="w-full max-w-xl max-h-[88vh] overflow-y-auto bg-surface-card border border-divider rounded-card shadow-lg p-5 flex flex-col gap-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-medium text-content-primary">本机 Agent、通道与 GitLab 设置</h3>
          <button
            type="button"
            aria-label="关闭设置"
            onClick={onClose}
            className="text-content-secondary hover:text-content-primary p-1"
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

        {/* Section 2: Self-hosted GitLab & Per-Role Bot Identities */}
        <div className="border-t border-divider pt-4 flex flex-col gap-3">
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

          <div className="flex flex-col gap-1">
            <label className="text-xs text-content-secondary flex items-center justify-between">
              <span>你的个人 PAT（严格用于最终 Approve & Merge）</span>
              <span className="font-mono text-[11px] text-content-tertiary">
                {gitlabConfig.hasPersonalPat ? '● 已配置' : '○ 未配置'}
              </span>
            </label>
            <input
              type="password"
              value={personalPat}
              onChange={(e) => setPersonalPat(e.target.value)}
              placeholder={gitlabConfig.hasPersonalPat ? '留空保持不变，输入则覆盖…' : 'glpat-...'}
              className="border border-divider rounded-md px-2.5 py-1.5 text-xs font-mono bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
            />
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
        </div>
      </div>
    </div>
  );
}
