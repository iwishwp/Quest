import type { FileContentResponse, FileTreeNode } from '@quest/protocol';
import { ChevronDown, ChevronRight, FileCode, FileText, Folder, GitCompare, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

interface FilePreviewPaneProps {
  taskId: string;
  initialFilePath?: string | null;
  onLoadFileTree: (taskId: string) => Promise<{ root: string; tree: FileTreeNode[] }>;
  onReadFile: (taskId: string, filePath: string) => Promise<FileContentResponse>;
  onLoadDiff: (taskId: string) => Promise<{ diff: string }>;
}

function renderInlineMarkdown(line: string): React.ReactNode {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code
          key={idx}
          className="font-mono text-xs bg-surface-code text-content-primary px-1.5 py-0.5 rounded-md border border-divider"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={idx} className="font-semibold text-content-primary">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function SimpleMarkdown({ content }: { content: string }) {
  const lines = content.split('\n');
  const blocks: React.ReactNode[] = [];
  let inCode = false;
  let codeLines: string[] = [];

  lines.forEach((line, i) => {
    if (line.trim().startsWith('```')) {
      if (inCode) {
        blocks.push(
          <pre
            key={`code-${i}`}
            className="bg-surface-code border border-divider rounded-md p-3 font-mono text-xs text-content-primary overflow-x-auto my-2"
          >
            {codeLines.join('\n')}
          </pre>,
        );
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      return;
    }
    if (inCode) {
      codeLines.push(line);
      return;
    }

    if (line.startsWith('# ')) {
      blocks.push(
        <h1 key={i} className="text-xl font-semibold text-content-primary border-b border-divider pb-2 mt-4 mb-2">
          {line.slice(2)}
        </h1>,
      );
    } else if (line.startsWith('## ')) {
      blocks.push(
        <h2 key={i} className="text-base font-semibold text-content-primary mt-5 mb-1.5">
          {line.slice(3)}
        </h2>,
      );
    } else if (line.startsWith('### ')) {
      blocks.push(
        <h3 key={i} className="text-sm font-semibold text-content-primary mt-4 mb-1">
          {line.slice(4)}
        </h3>,
      );
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      blocks.push(
        <li key={i} className="ml-5 list-disc text-[15px] leading-relaxed text-content-primary">
          {renderInlineMarkdown(line.slice(2))}
        </li>,
      );
    } else if (line.startsWith('> ')) {
      blocks.push(
        <blockquote
          key={i}
          className="border-l-2 border-divider pl-3 my-2 text-sm text-content-secondary"
        >
          {renderInlineMarkdown(line.slice(2))}
        </blockquote>,
      );
    } else if (line.trim() === '---') {
      blocks.push(<hr key={i} className="border-divider my-4" />);
    } else if (line.trim() === '') {
      blocks.push(<div key={i} className="h-2" />);
    } else {
      blocks.push(
        <p key={i} className="text-[15px] leading-relaxed text-content-primary">
          {renderInlineMarkdown(line)}
        </p>,
      );
    }
  });

  return <div className="font-serif max-w-[720px]">{blocks}</div>;
}

function DiffViewer({ diff }: { diff: string }) {
  if (!diff.trim()) {
    return <div className="text-xs text-content-secondary font-mono p-4">当前工作区没有未提交的 Git Diff。</div>;
  }
  return (
    <pre className="font-mono text-xs leading-6 p-3 overflow-x-auto bg-surface-code border border-divider rounded-md">
      {diff.split('\n').map((line, i) => {
        const cls = line.startsWith('+') && !line.startsWith('+++')
          ? 'text-success'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'text-danger'
            : line.startsWith('@@')
              ? 'text-info'
              : 'text-content-primary';
        return (
          <div key={i} className={cls}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

export function FilePreviewPane({
  taskId,
  initialFilePath,
  onLoadFileTree,
  onReadFile,
  onLoadDiff,
}: FilePreviewPaneProps) {
  const [tree, setTree] = useState<FileTreeNode[]>([]);
  const [root, setRoot] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ docs: true, packages: true, apps: true });
  const [selectedPath, setSelectedPath] = useState<string | null>(initialFilePath ?? null);
  const [fileData, setFileData] = useState<FileContentResponse | null>(null);
  const [mode, setMode] = useState<'preview' | 'raw' | 'diff'>('preview');
  const [fullDiff, setFullDiff] = useState<string>('');
  const [loading, setLoading] = useState(false);

  const loadTree = async () => {
    setLoading(true);
    try {
      const res = await onLoadFileTree(taskId);
      setRoot(res.root);
      setTree(res.tree);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTree();
  }, [taskId]);

  useEffect(() => {
    if (initialFilePath) {
      setSelectedPath(initialFilePath);
      setMode('preview');
    }
  }, [initialFilePath]);

  useEffect(() => {
    if (!selectedPath) return;
    let cancelled = false;
    void onReadFile(taskId, selectedPath).then((res) => {
      if (!cancelled) setFileData(res);
    });
    return () => {
      cancelled = true;
    };
  }, [taskId, selectedPath, onReadFile]);

  const openFullDiff = async () => {
    setMode('diff');
    const res = await onLoadDiff(taskId);
    setFullDiff(res.diff);
  };

  const renderNodes = (nodes: FileTreeNode[], depth = 0): React.ReactNode =>
    nodes.map((n) => {
      if (n.kind === 'dir') {
        const isOpen = !!expanded[n.path];
        return (
          <div key={n.path}>
            <button
              type="button"
              onClick={() => setExpanded((p) => ({ ...p, [n.path]: !p[n.path] }))}
              style={{ paddingLeft: `${depth * 12 + 8}px` }}
              className="w-full text-left py-1 pr-2 rounded-md text-xs font-mono text-content-secondary hover:bg-surface-subtle hover:text-content-primary flex items-center gap-1.5"
            >
              {isOpen ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
              <Folder className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{n.name}</span>
            </button>
            {isOpen && n.children ? renderNodes(n.children, depth + 1) : null}
          </div>
        );
      }

      const active = selectedPath === n.path && mode !== 'diff';
      const isMd = n.name.endsWith('.md') || n.name.endsWith('.mdx');
      return (
        <button
          key={n.path}
          type="button"
          onClick={() => {
            setSelectedPath(n.path);
            setMode('preview');
          }}
          style={{ paddingLeft: `${depth * 12 + 20}px` }}
          className={`w-full text-left py-1 pr-2 rounded-md text-xs font-mono flex items-center gap-1.5 ${
            active
              ? 'bg-brand-subtle text-content-primary font-medium'
              : 'text-content-secondary hover:bg-surface-subtle hover:text-content-primary'
          }`}
        >
          {isMd ? <FileText className="w-3.5 h-3.5 shrink-0" /> : <FileCode className="w-3.5 h-3.5 shrink-0" />}
          <span className="truncate">{n.name}</span>
          {n.gitStatus ? (
            <span
              className={`ml-auto text-[10px] font-medium ${
                n.gitStatus === 'A'
                  ? 'text-success'
                  : n.gitStatus === 'D'
                    ? 'text-danger'
                    : 'text-accent'
              }`}
            >
              {n.gitStatus}
            </span>
          ) : null}
        </button>
      );
    });

  return (
    <div className="flex-1 min-h-0 flex bg-surface-bg">
      {/* Left File Tree */}
      <div className="w-[230px] shrink-0 border-r border-divider bg-surface-panel flex flex-col min-h-0">
        <div className="px-3 py-2 border-b border-divider flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-content-tertiary truncate" title={root}>
            文件树
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void openFullDiff()}
              className="p-1 text-content-secondary hover:text-content-primary"
              title="查看全部 Git Diff"
            >
              <GitCompare className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void loadTree()}
              className="p-1 text-content-secondary hover:text-content-primary"
              title="刷新文件树"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-1.5">{renderNodes(tree)}</div>
      </div>

      {/* Right Content / Markdown / Diff Viewer */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0">
        <div className="h-10 px-4 border-b border-divider bg-surface-chrome flex items-center justify-between gap-2 shrink-0">
          <span className="text-xs font-mono text-content-primary truncate">
            {mode === 'diff' ? 'Git Diff (全部变更)' : fileData?.path ?? '选择左侧文件预览'}
          </span>
          <div className="flex items-center gap-1.5">
            {fileData?.isMarkdown ? (
              <>
                <button
                  type="button"
                  onClick={() => setMode('preview')}
                  className={`px-2 py-0.5 rounded-md text-xs border border-divider ${
                    mode === 'preview' ? 'bg-brand-subtle text-content-primary font-medium' : 'text-content-secondary'
                  }`}
                >
                  渲染预览
                </button>
                <button
                  type="button"
                  onClick={() => setMode('raw')}
                  className={`px-2 py-0.5 rounded-md text-xs border border-divider ${
                    mode === 'raw' ? 'bg-brand-subtle text-content-primary font-medium' : 'text-content-secondary'
                  }`}
                >
                  源码
                </button>
              </>
            ) : null}
            <button
              type="button"
              onClick={() => void openFullDiff()}
              className={`px-2 py-0.5 rounded-md text-xs border border-divider ${
                mode === 'diff' ? 'bg-brand-subtle text-content-primary font-medium' : 'text-content-secondary'
              }`}
            >
              Git Diff
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-5">
          {mode === 'diff' ? (
            <DiffViewer diff={fullDiff} />
          ) : !fileData ? (
            <div className="text-xs text-content-secondary">点击左侧文件树中的 Markdown 或代码文件进行预览。</div>
          ) : fileData.isMarkdown && mode === 'preview' ? (
            <SimpleMarkdown content={fileData.content} />
          ) : (
            <pre className="font-mono text-xs leading-6 text-content-primary whitespace-pre-wrap bg-surface-code border border-divider rounded-md p-4">
              {fileData.content}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
