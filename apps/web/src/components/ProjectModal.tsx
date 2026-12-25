import type { Project } from '@quest/protocol';
import { FolderGit2, FolderOpen, GitBranch, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { hasDesktopDirectoryPicker, pickDesktopDirectory } from '../utils/desktopBridge';

interface ProjectModalProps {
  onBindProject: (input: { rootPath: string; name?: string }) => Promise<Project>;
  onCloneProject: (input: {
    remoteUrl: string;
    targetPath: string;
    name?: string;
  }) => Promise<Project>;
  onCreated: (project: Project) => void;
  onClose: () => void;
}

export function ProjectModal({
  onBindProject,
  onCloneProject,
  onCreated,
  onClose,
}: ProjectModalProps) {
  const [mode, setMode] = useState<'bind' | 'clone'>('bind');
  const [rootPath, setRootPath] = useState('');
  const [bindName, setBindName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [targetPath, setTargetPath] = useState('');
  const [cloneName, setCloneName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canPickDirectory = hasDesktopDirectoryPicker();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, submitting]);

  const handlePickBindDir = async () => {
    try {
      const picked = await pickDesktopDirectory({
        title: '选择本地项目目录',
        defaultPath: rootPath.trim() || undefined,
      });
      if (picked) {
        setRootPath(picked);
        setError(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickCloneDir = async () => {
    try {
      const picked = await pickDesktopDirectory({
        title: '选择仓库保存位置',
        defaultPath: targetPath.trim() || undefined,
      });
      if (picked) {
        setTargetPath(picked);
        setError(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      if (mode === 'bind') {
        const trimmedPath = rootPath.trim();
        if (!trimmedPath) {
          setError('请输入本地目录路径。');
          return;
        }
        const created = await onBindProject({
          rootPath: trimmedPath,
          ...(bindName.trim() ? { name: bindName.trim() } : {}),
        });
        onCreated(created);
        onClose();
      } else {
        const trimmedUrl = remoteUrl.trim();
        const trimmedTarget = targetPath.trim();
        if (!trimmedUrl || !trimmedTarget) {
          setError('请填写 Git 仓库地址和本地保存路径。');
          return;
        }
        const created = await onCloneProject({
          remoteUrl: trimmedUrl,
          targetPath: trimmedTarget,
          ...(cloneName.trim() ? { name: cloneName.trim() } : {}),
        });
        onCreated(created);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit =
    mode === 'bind'
      ? Boolean(rootPath.trim()) && !submitting
      : Boolean(remoteUrl.trim() && targetPath.trim()) && !submitting;

  return (
    <div
      className="fixed inset-0 z-50 bg-content-primary/25 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="添加项目"
        className="w-full max-w-lg bg-surface-card border border-divider rounded-card shadow-lg p-5 flex flex-col gap-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-medium text-content-primary">添加项目</h3>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="p-1 rounded-btn text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 border-b border-divider pb-3">
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              setMode('bind');
              setError(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn text-xs border border-divider transition-opacity duration-150 ${
              mode === 'bind'
                ? 'bg-brand-subtle text-content-primary font-medium'
                : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>打开本地目录</span>
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              setMode('clone');
              setError(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn text-xs border border-divider transition-opacity duration-150 ${
              mode === 'clone'
                ? 'bg-brand-subtle text-content-primary font-medium'
                : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
            }`}
          >
            <FolderGit2 className="w-3.5 h-3.5" />
            <span>克隆 Git 仓库</span>
          </button>
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-danger break-words"
          >
            {error}
          </div>
        ) : null}

        {mode === 'bind' ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="project-bind-path" className="text-xs text-content-secondary">
                本地目录路径
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="project-bind-path"
                  value={rootPath}
                  onChange={(e) => setRootPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSubmit) {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  }}
                  placeholder="例如：/path/to/notes 或 C:\Users\name\notes"
                  className="flex-1 min-w-0 border border-divider rounded-md px-3 py-1.5 text-sm font-mono bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
                />
                {canPickDirectory ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handlePickBindDir()}
                    className="shrink-0 border border-divider rounded-btn px-2.5 py-1.5 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle"
                  >
                    选择目录
                  </button>
                ) : null}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="project-bind-name" className="text-xs text-content-secondary">
                项目名称（可选）
              </label>
              <input
                id="project-bind-name"
                value={bindName}
                onChange={(e) => setBindName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSubmit) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder="留空默认使用目录名，如「个人知识库」"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
              />
            </div>

            <p className="text-xs text-content-tertiary leading-relaxed">
              普通非 Git 目录也可直接绑定；缺少 Git 时仍可派发任务与浏览文件，仅 Worktree 与 Git Diff 不可用。后续重命名不会移动本地目录。
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="project-clone-url" className="text-xs text-content-secondary">
                Git 仓库地址（HTTPS 或 SSH）
              </label>
              <input
                id="project-clone-url"
                value={remoteUrl}
                onChange={(e) => setRemoteUrl(e.target.value)}
                placeholder="https://github.com/org/repo.git 或 git@github.com:org/repo.git"
                className="border border-divider rounded-md px-3 py-1.5 text-sm font-mono bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="project-clone-target" className="text-xs text-content-secondary">
                本地保存位置
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="project-clone-target"
                  value={targetPath}
                  onChange={(e) => setTargetPath(e.target.value)}
                  placeholder="例如：/path/to/workspace/repo"
                  className="flex-1 min-w-0 border border-divider rounded-md px-3 py-1.5 text-sm font-mono bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
                />
                {canPickDirectory ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handlePickCloneDir()}
                    className="shrink-0 border border-divider rounded-btn px-2.5 py-1.5 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle"
                  >
                    选择目录
                  </button>
                ) : null}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="project-clone-name" className="text-xs text-content-secondary">
                项目名称（可选）
              </label>
              <input
                id="project-clone-name"
                value={cloneName}
                onChange={(e) => setCloneName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSubmit) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder="留空默认使用目标目录名"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
              />
            </div>

            <p className="text-xs text-content-tertiary leading-relaxed flex items-start gap-1.5">
              <GitBranch className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                使用本机已授权的 Git 凭据或 SSH 密钥克隆，克隆成功后再绑定为项目；认证失败或目标冲突时保留已有文件并可重试。
              </span>
            </p>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="border border-divider rounded-btn px-3.5 py-1.5 text-sm text-content-secondary hover:text-content-primary disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-sm font-medium hover:opacity-90 disabled:opacity-40"
          >
            {submitting
              ? mode === 'clone'
                ? '正在克隆…'
                : '正在绑定…'
              : mode === 'clone'
                ? '克隆并绑定'
                : '打开并绑定'}
          </button>
        </div>
      </div>
    </div>
  );
}
