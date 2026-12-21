import type { AgentRoleModelsResponse } from '@quest/protocol';
import { Brain, Cpu, RefreshCw } from 'lucide-react';
import { CompactSelect } from './CompactSelect';

interface ModelConfigControlsProps {
  variant: 'field' | 'pill';
  placement?: 'top' | 'bottom';
  modelAriaLabel: string;
  effortAriaLabel: string;
  catalog?: AgentRoleModelsResponse;
  loading?: boolean;
  error?: string;
  modelValue: string;
  effortValue: string;
  onModelChange: (nextModel: string, resetEffort: boolean) => void;
  onEffortChange: (nextEffort: string) => void;
  onRetry: () => void;
}

export function ModelConfigControls({
  variant,
  placement = variant === 'pill' ? 'top' : 'bottom',
  modelAriaLabel,
  effortAriaLabel,
  catalog,
  loading = false,
  error,
  modelValue,
  effortValue,
  onModelChange,
  onEffortChange,
  onRetry,
}: ModelConfigControlsProps) {
  const models = catalog?.models ?? [];
  const isUnsupported = catalog?.supported === false;
  const isEmpty = catalog?.supported === true && !loading && !error && models.length === 0;

  if (isUnsupported) {
    return null;
  }

  if (loading && models.length === 0) {
    return variant === 'pill' ? (
      <span className="text-[11px] text-content-tertiary px-1.5">加载模型…</span>
    ) : (
      <div className="text-xs text-content-tertiary">正在加载模型列表…</div>
    );
  }

  if (error && models.length === 0) {
    if (variant === 'pill') {
      return (
        <span role="alert" className="inline-flex items-center gap-1 text-[11px] text-danger px-1.5 min-w-0">
          <span className="truncate max-w-[140px]" title={error}>
            模型加载失败
          </span>
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-0.5 text-content-secondary hover:text-content-primary underline shrink-0"
            title={error}
          >
            <RefreshCw className="w-3 h-3" />
            <span>重试</span>
          </button>
        </span>
      );
    }
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-2 rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5 text-[11px] text-danger"
      >
        <span className="min-w-0 truncate" title={error}>
          模型列表加载失败（将使用默认模型）：{error}
        </span>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-primary hover:bg-surface-subtle shrink-0"
        >
          <RefreshCw className="w-3 h-3" />
          <span>重试</span>
        </button>
      </div>
    );
  }

  if (isEmpty) {
    if (variant === 'pill') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] text-content-tertiary px-1.5">
          <span>未发现可用模型</span>
          <button
            type="button"
            onClick={onRetry}
            className="text-content-secondary hover:text-content-primary underline"
          >
            刷新
          </button>
        </span>
      );
    }
    return (
      <div className="flex items-center justify-between gap-2 rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5 text-[11px] text-content-secondary">
        <span>未发现可用模型，将使用 Agent 默认模型</span>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-primary hover:bg-surface-subtle shrink-0"
        >
          <RefreshCw className="w-3 h-3" />
          <span>刷新</span>
        </button>
      </div>
    );
  }

  if (models.length === 0) {
    return null;
  }

  const defaultModel = models.find((m) => m.isDefault) ?? models[0];
  const matchedModel = modelValue ? models.find((m) => m.id === modelValue) : undefined;
  const effectiveModel = matchedModel ?? defaultModel;
  const efforts = effectiveModel?.supportedReasoningEfforts ?? [];
  const matchedEffort = effortValue ? efforts.find((ef) => ef.id === effortValue) : undefined;
  const effectiveEffort =
    matchedEffort ??
    efforts.find((ef) => ef.id === effectiveModel?.defaultReasoningEffort) ??
    efforts[0];

  const modelDisplayLabel = modelValue
    ? (matchedModel?.displayName ?? modelValue)
    : (defaultModel?.displayName ?? (variant === 'pill' ? '默认模型' : '默认'));

  const effortDisplayLabel = effortValue
    ? (matchedEffort?.label ?? effortValue)
    : (effectiveEffort?.label ?? '默认');

  const handleModelSelect = (nextModelId: string) => {
    const nextModelObj =
      (nextModelId ? models.find((m) => m.id === nextModelId) : undefined) ?? defaultModel;
    const supported = nextModelObj?.supportedReasoningEfforts ?? [];
    const resetEffort = Boolean(effortValue && !supported.some((ef) => ef.id === effortValue));
    onModelChange(nextModelId, resetEffort);
  };

  const modelOptions = [
    {
      value: '',
      label: '跟随默认',
      badge: defaultModel?.displayName,
    },
    ...models.map((m) => ({
      value: m.id,
      label: m.displayName,
      badge: m.isDefault ? '默认' : undefined,
    })),
  ];

  const effortOptions = [
    {
      value: '',
      label: '跟随默认',
      badge: efforts.find((ef) => ef.id === effectiveModel?.defaultReasoningEffort)?.label,
    },
    ...efforts.map((ef) => ({
      value: ef.id,
      label: ef.label,
      description: ef.description,
    })),
  ];

  if (variant === 'pill') {
    return (
      <>
        <span className="w-px h-3.5 bg-divider/90 mx-0.5 hidden sm:inline-block" />
        <CompactSelect
          ariaLabel={modelAriaLabel}
          variant="pill"
          placement={placement}
          menuMinWidth="min-w-[220px]"
          icon={<Cpu className="w-3.5 h-3.5" />}
          value={modelValue}
          displayLabel={modelDisplayLabel}
          title={
            modelValue
              ? `当前模型：${modelDisplayLabel}`
              : `默认模型：${defaultModel?.displayName ?? '自动'}`
          }
          options={modelOptions}
          onChange={handleModelSelect}
        />
        {efforts.length > 0 ? (
          <CompactSelect
            ariaLabel={effortAriaLabel}
            variant="pill"
            placement={placement}
            menuMinWidth="min-w-[200px]"
            icon={<Brain className="w-3.5 h-3.5" />}
            value={effortValue}
            displayLabel={effortDisplayLabel}
            title={
              effortValue
                ? `思考档位：${effortDisplayLabel}`
                : `默认思考档位：${effectiveEffort?.label ?? '自动'}`
            }
            options={effortOptions}
            onChange={onEffortChange}
          />
        ) : null}
      </>
    );
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div className="flex flex-col gap-1">
        <label className="text-xs text-content-secondary">模型</label>
        <CompactSelect
          ariaLabel={modelAriaLabel}
          variant="field"
          placement={placement}
          menuMinWidth="w-full"
          icon={<Cpu className="w-3.5 h-3.5" />}
          value={modelValue}
          displayLabel={modelDisplayLabel}
          options={modelOptions}
          onChange={handleModelSelect}
        />
      </div>
      {efforts.length > 0 ? (
        <div className="flex flex-col gap-1">
          <label className="text-xs text-content-secondary">思考档位</label>
          <CompactSelect
            ariaLabel={effortAriaLabel}
            variant="field"
            placement={placement}
            menuMinWidth="w-full"
            icon={<Brain className="w-3.5 h-3.5" />}
            value={effortValue}
            displayLabel={effortDisplayLabel}
            options={effortOptions}
            onChange={onEffortChange}
          />
        </div>
      ) : null}
    </div>
  );
}
