import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentProfile } from '../utils/agentProfiles';
import type {
  GitHubAppInstallGuidance,
  GitHubBotBindingRef,
  GitHubBotRole,
} from '../utils/desktopBridge';
import {
  describeGitHubBotStatus,
  formatGitHubBotCommitIdentity,
  getRoleRegistrationGuide,
  parseRepositoryListInput,
  readGitHubBotStatus,
  suggestBotRoleForProfile,
  triggerGitHubBotHumanVerification,
  triggerGitHubBotImport,
  triggerGitHubBotRotate,
  triggerGitHubBotUnbind,
  type GitHubBotSnapshot,
} from '../utils/githubBot';

interface AgentBotBindingSectionProps {
  profile: AgentProfile;
  runtimeChanged: boolean;
}

const BADGE_CLASSES: Record<'success' | 'info' | 'accent' | 'danger' | 'neutral', string> = {
  success: 'bg-surface-subtle text-success border-divider',
  info: 'bg-surface-subtle text-info border-divider',
  accent: 'bg-surface-subtle text-accent border-divider',
  danger: 'bg-danger-light text-danger border-divider',
  neutral: 'bg-surface-subtle text-content-secondary border-divider',
};

export function AgentBotBindingSection({
  profile,
  runtimeChanged,
}: AgentBotBindingSectionProps) {
  const [snapshot, setSnapshot] = useState<GitHubBotSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<'import' | 'rotate' | 'unbind' | 'verify' | null>(null);

  const [role, setRole] = useState<GitHubBotRole>(() => suggestBotRoleForProfile(profile));
  const [appIdentifier, setAppIdentifier] = useState('');
  const [installationIdInput, setInstallationIdInput] = useState('');
  const [repositoriesInput, setRepositoriesInput] = useState('');
  const [showWizard, setShowWizard] = useState(false);
  const [copiedManifest, setCopiedManifest] = useState(false);

  const [showRotatePanel, setShowRotatePanel] = useState(false);
  const [rotateConfirmed, setRotateConfirmed] = useState(false);
  const [showUnbindConfirm, setShowUnbindConfirm] = useState(false);

  const [installGuidance, setInstallGuidance] = useState<GitHubAppInstallGuidance | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'info' | 'danger';
    message: string;
  } | null>(null);

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    try {
      const next = await readGitHubBotStatus();
      setSnapshot(next);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // Reset form-local transient state when switching selected profile
  useEffect(() => {
    setRole(suggestBotRoleForProfile(profile));
    setShowRotatePanel(false);
    setRotateConfirmed(false);
    setShowUnbindConfirm(false);
    setInstallGuidance(null);
    setFeedback(null);
  }, [profile.id, profile.name]);

  const activeBinding: GitHubBotBindingRef | null = useMemo(() => {
    if (!snapshot || snapshot.status.state !== 'ready') return null;
    return (
      snapshot.status.bindings.find(
        (b) => b.profileId === profile.id && b.status === 'active',
      ) ?? null
    );
  }, [snapshot, profile.id]);

  const presentation = useMemo(() => {
    if (!snapshot) return null;
    return describeGitHubBotStatus(snapshot, activeBinding);
  }, [snapshot, activeBinding]);

  const wizardGuide = useMemo(
    () => getRoleRegistrationGuide(role, profile.name),
    [role, profile.name],
  );

  const handleVerifyHuman = async () => {
    if (!presentation?.canVerifyHuman || busyAction) return;
    setBusyAction('verify');
    setFeedback(null);
    try {
      const result = await triggerGitHubBotHumanVerification();
      const refreshed = await readGitHubBotStatus();
      setSnapshot(refreshed);

      if (result.status === 'verified') {
        if (refreshed.status.state === 'ready' && refreshed.status.reason === 'ok') {
          setFeedback({
            tone: 'success',
            message:
              '已完成例行系统核验并解锁 Bot 绑定视图；导入、轮换私钥与解绑仍会每次独立要求高风险核验。',
          });
        } else {
          setFeedback({
            tone: 'danger',
            message:
              '系统核验返回完成，但重读状态仍处于锁定或不可用（可能未启用例行核验缓存或会话已失效），请检查系统策略后重试。',
          });
        }
      } else if (result.status === 'cancelled') {
        setFeedback({ tone: 'info', message: result.message || '已取消系统级真人核验。' });
      } else {
        setFeedback({
          tone: 'danger',
          message: result.message || '系统级真人核验未通过，请稍后重试。',
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportBind = async () => {
    if (!presentation?.canManage || busyAction) return;
    setFeedback(null);

    const idTrimmed = appIdentifier.trim();
    if (!idTrimmed) {
      setFeedback({ tone: 'danger', message: '请填写已有 GitHub App 的 App ID（纯数字）或 Client ID。' });
      return;
    }

    const numericAppId = /^\d+$/.test(idTrimmed) ? Number(idTrimmed) : undefined;
    const clientId = numericAppId === undefined ? idTrimmed : undefined;

    let installationId: number | undefined;
    const instTrimmed = installationIdInput.trim();
    if (instTrimmed) {
      if (!/^\d+$/.test(instTrimmed) || Number(instTrimmed) <= 0) {
        setFeedback({ tone: 'danger', message: 'Installation ID 必须为正整数，或留空自动核验。' });
        return;
      }
      installationId = Number(instTrimmed);
    }

    const { repositories, invalidEntries } = parseRepositoryListInput(repositoriesInput);
    if (invalidEntries.length > 0) {
      setFeedback({
        tone: 'danger',
        message: `仓库格式无效：${invalidEntries.join('、')}（请使用 owner/repo 格式）。`,
      });
      return;
    }
    if (repositories.length === 0) {
      setFeedback({ tone: 'danger', message: '请至少填写一个目标仓库（owner/repo）。' });
      return;
    }

    setBusyAction('import');
    try {
      const result = await triggerGitHubBotImport({
        profileId: profile.id,
        role,
        ...(numericAppId !== undefined ? { appId: numericAppId } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
        ...(installationId !== undefined ? { installationId } : {}),
        repositories,
        ...(activeBinding ? { userConfirmedReplace: true } : {}),
      });

      if (result.status === 'bound') {
        setInstallGuidance(null);
        setFeedback({
          tone: 'success',
          message: `已完成核验并绑定 GitHub App「${result.binding.appName}」（${result.binding.commitIdentity.name}）。${result.binding.originalFileReminder}`,
        });
        await refreshStatus();
      } else if (result.status === 'not_installed') {
        setInstallGuidance(result.guidance);
        setFeedback({
          tone: 'info',
          message: result.guidance.summary,
        });
      } else if (result.status === 'cancelled') {
        setFeedback({ tone: 'info', message: result.message || '已取消选择 PEM 文件。' });
      } else {
        const errMsg = 'message' in result ? result.message : undefined;
        setFeedback({
          tone: 'danger',
          message: errMsg || '核验或绑定 GitHub App 失败，请检查权限、安装范围与私钥归属。',
        });
        await refreshStatus();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRotateKey = async () => {
    if (!activeBinding || !presentation?.canManage || busyAction) return;
    if (!rotateConfirmed) {
      setFeedback({ tone: 'danger', message: '请先勾选确认轮换私钥。' });
      return;
    }
    setBusyAction('rotate');
    setFeedback(null);
    try {
      const result = await triggerGitHubBotRotate({
        bindingId: activeBinding.bindingId,
        profileId: profile.id,
        userConfirmedReplace: true,
      });
      if (result.status === 'rotated') {
        setShowRotatePanel(false);
        setRotateConfirmed(false);
        setFeedback({
          tone: 'success',
          message: `私钥已轮换至 v${result.binding.version}。${result.gitHubRevocationPrompt}`,
        });
        await refreshStatus();
      } else if (result.status === 'cancelled') {
        setFeedback({ tone: 'info', message: result.message || '已取消选择新 PEM 文件。' });
      } else {
        const errMsg = 'message' in result ? result.message : undefined;
        setFeedback({
          tone: 'danger',
          message: errMsg || '私钥轮换失败，原有绑定保持不变。',
        });
        await refreshStatus();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnbind = async () => {
    if (!activeBinding || !presentation?.canManage || busyAction) return;
    setBusyAction('unbind');
    setFeedback(null);
    try {
      const result = await triggerGitHubBotUnbind({
        bindingId: activeBinding.bindingId,
        profileId: profile.id,
      });
      if (result.status === 'unbound') {
        setShowUnbindConfirm(false);
        setShowRotatePanel(false);
        setFeedback({
          tone: 'info',
          message: result.gitHubRevocationPrompt,
        });
        await refreshStatus();
      } else {
        const errMsg = 'message' in result ? result.message : undefined;
        setFeedback({
          tone: 'danger',
          message: errMsg || '解绑失败，请稍后重试。',
        });
        await refreshStatus();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyManifest = async () => {
    try {
      await navigator.clipboard.writeText(wizardGuide.manifestJson);
      setCopiedManifest(true);
      setTimeout(() => setCopiedManifest(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <section
      aria-label="GitHub Bot 凭据绑定"
      className="rounded-card border border-divider bg-surface-panel/60 p-3.5 flex flex-col gap-3"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 text-content-secondary shrink-0" />
          <span className="text-xs font-medium text-content-primary truncate">
            GitHub Bot 身份绑定（独立 GitHub App）
          </span>
          {presentation ? (
            <span
              className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${BADGE_CLASSES[presentation.badgeTone]}`}
            >
              {presentation.badgeLabel}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {presentation ? (
            <span className="text-[11px] text-content-tertiary">{presentation.platformLabel}</span>
          ) : null}
          <button
            type="button"
            disabled={loading || busyAction !== null}
            onClick={() => void refreshStatus()}
            className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-1 text-[11px] text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新状态</span>
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback ? (
        <div
          role={feedback.tone === 'danger' ? 'alert' : 'status'}
          className={`rounded-md border border-divider px-3 py-2 text-xs leading-relaxed ${
            feedback.tone === 'danger'
              ? 'bg-danger-light text-danger'
              : feedback.tone === 'success'
                ? 'bg-surface-subtle text-success'
                : 'bg-surface-subtle text-content-secondary'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {/* Unavailable / Locked Notice */}
      {presentation && !presentation.canManage ? (
        <div
          role="alert"
          className="rounded-md border border-divider bg-surface-bg px-3 py-2.5 flex flex-col gap-1.5 text-xs"
        >
          <div className="flex items-center gap-1.5 font-medium text-content-primary">
            <AlertTriangle className="w-3.5 h-3.5 text-accent shrink-0" />
            <span>{presentation.reasonTitle}</span>
          </div>
          <p className="text-content-secondary leading-relaxed">{presentation.reasonSummary}</p>
          {presentation.nextSteps.length > 0 ? (
            <ul className="list-disc pl-4 text-[11px] text-content-tertiary space-y-0.5">
              {presentation.nextSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
          ) : null}
          {presentation.canVerifyHuman ? (
            <div className="pt-1 flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={loading || busyAction !== null}
                onClick={() => void handleVerifyHuman()}
                className="bg-content-primary text-surface-bg rounded-btn px-3 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40 focus-visible:ring-1 focus-visible:ring-content-primary/25 shrink-0"
              >
                {busyAction === 'verify' ? '系统核验中…' : '系统核验解锁'}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Bound State */}
      {activeBinding ? (
        <div className="rounded-md border border-divider bg-surface-bg p-3 flex flex-col gap-2.5 text-xs">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 min-w-0">
              <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
              <span className="font-medium text-content-primary truncate">
                {activeBinding.appName}
              </span>
              <span className="text-[11px] font-mono text-content-tertiary truncate">
                ({activeBinding.appSlug})
              </span>
            </div>
            <span className="text-[10px] font-mono text-content-tertiary shrink-0">
              {activeBinding.role === 'executor' ? '执行者 (executor)' : '独立审查者 (reviewer)'} · v
              {activeBinding.version}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] text-content-secondary">
            <div className="min-w-0">
              <span className="text-content-tertiary">App ID / Installation ID：</span>
              <span className="font-mono text-content-primary">
                {activeBinding.appId} / {activeBinding.installationId}
              </span>
            </div>
            <div className="min-w-0 truncate">
              <span className="text-content-tertiary">绑定引用 ID：</span>
              <span className="font-mono text-content-primary">{activeBinding.bindingId}</span>
            </div>
            <div className="sm:col-span-2 min-w-0">
              <span className="text-content-tertiary">GitHub Bot 提交身份：</span>
              <span className="font-mono text-content-primary break-all">
                {formatGitHubBotCommitIdentity(activeBinding.commitIdentity)}
              </span>
            </div>
            <div className="sm:col-span-2 min-w-0">
              <span className="text-content-tertiary">已授权仓库：</span>
              <span className="font-mono text-content-primary">
                {activeBinding.repositories.map((r) => r.fullName).join(', ')}
              </span>
            </div>
            <div className="sm:col-span-2 min-w-0">
              <span className="text-content-tertiary">最小权限：</span>
              <span className="font-mono text-content-primary">
                {Object.entries(activeBinding.permissions)
                  .map(([k, v]) => `${k}:${v}`)
                  .join(', ')}
              </span>
            </div>
            <div className="sm:col-span-2 min-w-0 truncate">
              <span className="text-content-tertiary">公钥指纹：</span>
              <span className="font-mono text-content-primary">
                {activeBinding.publicKeyFingerprint}
              </span>
            </div>
          </div>

          {runtimeChanged ? (
            <div className="rounded-md border border-divider bg-brand-subtle px-2.5 py-1.5 text-[11px] text-content-primary">
              切换默认 BaseAgent 后，将自动保留当前 GitHub Bot 绑定（按稳定 Profile ID 关联，不扩大权限）。
            </div>
          ) : (
            <div className="text-[11px] text-content-tertiary">
              {activeBinding.originalFileReminder}
            </div>
          )}

          {/* Rotate & Unbind Actions */}
          <div className="flex items-center gap-2 flex-wrap pt-1 border-t border-divider">
            <button
              type="button"
              disabled={!presentation?.canManage || busyAction !== null}
              onClick={() => {
                setShowRotatePanel((v) => !v);
                setShowUnbindConfirm(false);
              }}
              className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-[11px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
            >
              <KeyRound className="w-3 h-3" />
              <span>轮换私钥</span>
            </button>
            <button
              type="button"
              disabled={!presentation?.canManage || busyAction !== null}
              onClick={() => {
                setShowUnbindConfirm((v) => !v);
                setShowRotatePanel(false);
              }}
              className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-[11px] text-danger hover:bg-danger-light disabled:opacity-40"
            >
              <Unlink className="w-3 h-3" />
              <span>本地解绑</span>
            </button>
          </div>

          {showRotatePanel ? (
            <div className="rounded-md border border-divider bg-surface-panel p-2.5 flex flex-col gap-2 text-[11px]">
              <p className="text-content-secondary">
                先在 GitHub App 设置生成并下载新 .pem 私钥，再通过系统文件选择器导入核验；新密钥生效后再到 GitHub 撤销旧密钥。
              </p>
              <label className="inline-flex items-center gap-1.5 text-content-primary cursor-pointer">
                <input
                  type="checkbox"
                  checked={rotateConfirmed}
                  onChange={(e) => setRotateConfirmed(e.target.checked)}
                />
                <span>确认使用新私钥替换当前绑定密钥</span>
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!rotateConfirmed || busyAction !== null}
                  onClick={() => void handleRotateKey()}
                  className="bg-content-primary text-surface-bg rounded-btn px-3 py-1 text-[11px] font-medium hover:opacity-90 disabled:opacity-40"
                >
                  {busyAction === 'rotate' ? '核验轮换中…' : '选择新 PEM 并轮换'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowRotatePanel(false);
                    setRotateConfirmed(false);
                  }}
                  className="border border-divider rounded-btn px-2.5 py-1 text-[11px] text-content-secondary hover:text-content-primary"
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}

          {showUnbindConfirm ? (
            <div className="rounded-md border border-divider bg-danger-light p-2.5 flex flex-col gap-2 text-[11px]">
              <p className="text-danger">
                解绑将从本地隔离服务清除该 Profile 的私钥并失效绑定引用；不会删除磁盘上的原 PEM 文件，也不会自动撤销 GitHub 端密钥。
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleUnbind()}
                  className="bg-content-primary text-surface-bg rounded-btn px-3 py-1 text-[11px] font-medium hover:opacity-90 disabled:opacity-40"
                >
                  {busyAction === 'unbind' ? '解绑中…' : '确认本地解绑'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowUnbindConfirm(false)}
                  className="border border-divider rounded-btn px-2.5 py-1 text-[11px] text-content-secondary hover:text-content-primary bg-surface-bg"
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Unbound Import Form (when ready and not yet bound) */}
      {!activeBinding && presentation?.canManage ? (
        <div className="rounded-md border border-divider bg-surface-bg p-3 flex flex-col gap-2.5 text-xs">
          <div className="text-xs font-medium text-content-primary">
            接入已有 GitHub App（核验安装、仓库权限与稳定 ID）
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="bot-role-select" className="text-[11px] text-content-secondary">
                Bot 角色边界
              </label>
              <select
                id="bot-role-select"
                value={role}
                disabled={busyAction !== null}
                onChange={(e) => setRole(e.target.value as GitHubBotRole)}
                className="border border-divider rounded-md px-2.5 py-1.5 text-xs bg-surface-bg text-content-primary"
              >
                <option value="executor">公输 · 执行者 (contents/PR write)</option>
                <option value="reviewer">明鉴 · 独立审查者 (checks write, 只读代码)</option>
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="bot-app-id" className="text-[11px] text-content-secondary">
                App ID 或 Client ID
              </label>
              <input
                id="bot-app-id"
                value={appIdentifier}
                disabled={busyAction !== null}
                onChange={(e) => setAppIdentifier(e.target.value)}
                placeholder="例如：123456 或 Iv1.xxxx"
                className="border border-divider rounded-md px-2.5 py-1.5 text-xs bg-surface-bg text-content-primary"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="bot-repos" className="text-[11px] text-content-secondary">
                授权目标仓库（owner/repo，逗号分隔）
              </label>
              <input
                id="bot-repos"
                value={repositoriesInput}
                disabled={busyAction !== null}
                onChange={(e) => setRepositoriesInput(e.target.value)}
                placeholder="例如：owner/repo"
                className="border border-divider rounded-md px-2.5 py-1.5 text-xs bg-surface-bg text-content-primary"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="bot-installation-id" className="text-[11px] text-content-secondary">
                Installation ID（可选，留空自动核验）
              </label>
              <input
                id="bot-installation-id"
                value={installationIdInput}
                disabled={busyAction !== null}
                onChange={(e) => setInstallationIdInput(e.target.value)}
                placeholder="留空则按目标仓库自动查找"
                className="border border-divider rounded-md px-2.5 py-1.5 text-xs bg-surface-bg text-content-primary"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
            <span className="text-[11px] text-content-tertiary">
              {snapshot?.status.pemHandoffMode === 'broker_staged_app_id'
                ? '受控暂存模式：请填写明确的数字 App ID，并由管理员在独立服务 0700 暂存目录预置 0600 一次性副本 github-app-<AppID>.pem（原下载文件不受影响）。'
                : '私钥仅通过系统原生文件选择器交由隔离服务读取，绝不进入渲染层或日志。'}
            </span>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleImportBind()}
              className="bg-content-primary text-surface-bg rounded-btn px-3 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40 shrink-0"
            >
              {busyAction === 'import' ? '核验中…' : '选择 PEM 文件并核验绑定'}
            </button>
          </div>
        </div>
      ) : null}

      {/* Not Installed Guidance Card */}
      {installGuidance ? (
        <div
          role="region"
          aria-label="GitHub App 安装引导"
          className="rounded-md border border-divider bg-brand-subtle p-3 flex flex-col gap-2 text-xs"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="font-medium text-content-primary">
              该 App 尚未安装到目标仓库：{installGuidance.appName} ({installGuidance.appSlug})
            </span>
            <a
              href={installGuidance.installUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[11px] text-info underline shrink-0"
            >
              <span>前往 GitHub 安装 App</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
          <ol className="list-decimal pl-4 text-[11px] text-content-secondary space-y-1">
            {installGuidance.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              disabled={!presentation?.canManage || busyAction !== null}
              onClick={() => void handleImportBind()}
              className="border border-divider rounded-btn bg-surface-bg px-2.5 py-1 text-[11px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
            >
              完成安装后重试核验
            </button>
          </div>
        </div>
      ) : null}

      {/* Minimal-Permission Registration Wizard (always accessible for reference) */}
      <div className="border-t border-divider pt-2 flex flex-col gap-2">
        <button
          type="button"
          onClick={() => setShowWizard((v) => !v)}
          className="self-start text-[11px] text-content-secondary hover:text-content-primary underline"
        >
          {showWizard ? '收起最小权限 GitHub App 注册向导' : '尚未创建 GitHub App？查看最小权限注册向导'}
        </button>

        {showWizard ? (
          <div className="rounded-md border border-divider bg-surface-bg p-3 flex flex-col gap-2 text-[11px]">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-medium text-content-primary">
                最小权限注册向导 · {wizardGuide.roleLabel}
              </span>
              <a
                href={wizardGuide.createUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-info underline"
              >
                <span>打开 GitHub 创建页</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {Object.entries(wizardGuide.permissions).map(([perm, level]) => (
                <span
                  key={perm}
                  className="rounded-md border border-divider bg-surface-subtle px-2 py-0.5 font-mono text-[10px] text-content-primary"
                >
                  {perm}:{level}
                </span>
              ))}
            </div>

            <ul className="list-disc pl-4 text-danger space-y-0.5">
              {wizardGuide.forbiddenPermissions.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>

            <ol className="list-decimal pl-4 text-content-secondary space-y-1">
              {wizardGuide.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>

            <div className="flex items-center justify-between gap-2">
              <span className="text-content-tertiary">GitHub App Manifest 最小权限模板：</span>
              <button
                type="button"
                onClick={() => void handleCopyManifest()}
                className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-panel px-2 py-0.5 text-[10px] text-content-primary hover:bg-surface-subtle"
              >
                <Copy className="w-3 h-3" />
                <span>{copiedManifest ? '已复制' : '复制模板'}</span>
              </button>
            </div>
            <pre className="rounded-md border border-divider bg-surface-code p-2 font-mono text-[10px] text-content-primary overflow-x-auto">
              {wizardGuide.manifestJson}
            </pre>
          </div>
        ) : null}
      </div>
    </section>
  );
}
