import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentProfileRuntimeKind, AssistantRuntimeCapability } from '@quest/protocol';

export const PERSONAL_ASSISTANT_PROFILE_ID = 'profile-personal-assistant';
export const PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID = 'assistant-default';
export const PERSONAL_ASSISTANT_DEFAULT_NAME = '个人助理';
export const PERSONAL_ASSISTANT_DEFAULT_TITLE = '默认对话';

const ASSISTANT_RUNTIME_CAPABILITIES: readonly AssistantRuntimeCapability[] = [
  {
    runtimeKind: 'codex',
    supported: true,
    enforcedRestrictions: [
      'disabled_shell_tool',
      'disabled_unified_exec',
      'read_only_sandbox',
      'never_approval_policy',
      'disabled_inherited_mcp_and_plugins',
      'isolated_cwd',
    ],
  },
  {
    runtimeKind: 'acp',
    supported: false,
    enforcedRestrictions: [],
    disabledReason:
      'Antigravity (ACP) 当前缺少可由运行时强制校验的禁用 Shell 与禁止写入模式；为避免依赖提示词或降级为无限制 Agent，已安全禁用。',
  },
  {
    runtimeKind: 'pi-rpc',
    supported: false,
    enforcedRestrictions: [],
    disabledReason:
      'Pi (RPC) 当前缺少可由运行时强制校验的禁用 Shell 与禁止写入模式；为避免依赖提示词或降级为无限制 Agent，已安全禁用。',
  },
];

export function getAssistantRuntimeCapabilities(): AssistantRuntimeCapability[] {
  return ASSISTANT_RUNTIME_CAPABILITIES.map((item) => ({
    ...item,
    enforcedRestrictions: [...item.enforcedRestrictions],
  }));
}

export function getAssistantRuntimeCapability(
  runtimeKind: string,
): AssistantRuntimeCapability | undefined {
  return ASSISTANT_RUNTIME_CAPABILITIES.find((item) => item.runtimeKind === runtimeKind);
}

export function isAssistantRuntimeSupported(runtimeKind: string): runtimeKind is AgentProfileRuntimeKind {
  return Boolean(getAssistantRuntimeCapability(runtimeKind)?.supported);
}

export function assertAssistantRuntimeSupported(runtimeKind: string): AgentProfileRuntimeKind {
  const cap = getAssistantRuntimeCapability(runtimeKind);
  if (!cap) {
    throw new Error(
      `assistant_runtime_invalid: 不支持的基座类型「${runtimeKind}」，仅允许经运行时安全校验的 BaseAgent`,
    );
  }
  if (!cap.supported) {
    throw new Error(
      `assistant_runtime_unsupported: ${cap.disabledReason ?? `基座 ${runtimeKind} 暂不支持个人助理受限模式`}`,
    );
  }
  return cap.runtimeKind;
}

/**
 * Creates and returns a dedicated, non-project working directory for Personal Assistant sessions.
 * Never points to any business project root or task worktree.
 */
export function resolveAssistantIsolatedCwd(dbPath: string): string {
  const baseDir =
    dbPath && dbPath !== ':memory:'
      ? path.dirname(path.resolve(dbPath))
      : path.join(os.tmpdir(), 'quest-assistant-mem');
  const isolatedDir = path.join(baseDir, 'assistant-workspace');
  fs.mkdirSync(isolatedDir, { recursive: true });
  return isolatedDir;
}
