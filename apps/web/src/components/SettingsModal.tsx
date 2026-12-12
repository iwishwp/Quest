import type { ChannelBridgeInfo, GitLabProviderConfigView, SaveGitLabConfigInput } from '@quest/protocol';
import { ShieldCheck, X } from 'lucide-react';
import { useState } from 'react';

interface SettingsModalProps {
  bridges: ChannelBridgeInfo[];
  gitlabConfig: GitLabProviderConfigView;
  onSaveGitLab: (input: SaveGitLabConfigInput) => Promise<void>;
  onClose: () => void;
}

export function SettingsModal({ bridges, gitlabConfig, onSaveGitLab, onClose }: SettingsModalProps) {
  const [baseUrl, setBaseUrl] = useState(gitlabConfig.baseUrl);
  const [projectId, setProjectId] = useState(gitlabConfig.projectId);
  const [personalPat, setPersonalPat] = useState('');
  const [botTokens, setBotTokens] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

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
          <h3 className="text-base font-medium text-content-primary">通道桥接与 GitLab Bot 身份设置</h3>
          <button
            type="button"
            onClick={onClose}
            className="text-content-secondary hover:text-content-primary p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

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
