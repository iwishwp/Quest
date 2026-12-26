import { createHash } from 'node:crypto';
import type {
  AgentRole,
  AgentSession,
  ChannelMessageQuote,
  Task,
} from '@quest/protocol';
import type { ChannelToolsMode } from '../runtime/types.js';

export function buildQuoteExcerpt(content: string, maxLen = 240): string {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

interface MemberSummary {
  roleId: string;
  name: string;
  responsibility: string;
}

function collectTaskMembers(
  task: Task,
  sessions: AgentSession[],
  roles: AgentRole[],
): MemberSummary[] {
  const pinnedMap = new Map((task.memberProfiles ?? []).map((p) => [p.id, p]));
  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const memberMap = new Map<string, MemberSummary>();

  for (const s of sessions) {
    if (s.taskId !== task.id) continue;
    const pinned = pinnedMap.get(s.roleId);
    const role = roleMap.get(s.roleId);
    memberMap.set(s.roleId, {
      roleId: s.roleId,
      name: pinned?.name ?? role?.name ?? s.roleName,
      responsibility: s.responsibility?.trim() ?? '',
    });
  }

  for (const p of task.participants) {
    if (p.type !== 'agent_role') continue;
    const pinned = pinnedMap.get(p.id);
    const role = roleMap.get(p.id);
    const existing = memberMap.get(p.id);
    const resp = existing?.responsibility || p.responsibility?.trim() || '';
    memberMap.set(p.id, {
      roleId: p.id,
      name: pinned?.name ?? role?.name ?? existing?.name ?? p.name,
      responsibility: resp,
    });
  }

  return [...memberMap.values()].sort((a, b) => a.roleId.localeCompare(b.roleId));
}

export function computeTaskContextHash(
  task: Task,
  sessions: AgentSession[],
  roles: AgentRole[],
): string {
  const payload = {
    code: task.code,
    title: task.title,
    description: task.description,
    members: collectTaskMembers(task, sessions, roles),
    steps: task.steps.map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      ownerRoleId: s.ownerRoleId ?? null,
      collaboratorRoleIds: s.collaboratorRoleIds ?? [],
    })),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function formatStepsBlock(task: Task, members: MemberSummary[]): string {
  if (task.steps.length === 0) return '（暂无步骤）';
  const memberById = new Map(members.map((m) => [m.roleId, m]));
  return task.steps
    .map((s) => {
      const owner = s.ownerRoleId ? memberById.get(s.ownerRoleId) : undefined;
      const ownerText = owner ? `负责人：${owner.name} (${owner.roleId})` : '负责人：未指定（需人工处理）';
      return `- [${s.status}] ${s.title} | ${ownerText}`;
    })
    .join('\n');
}

function formatQuotesBlock(quotes: ChannelMessageQuote[]): string {
  const lines = quotes.map((q) => `- [${q.authorName}]: ${q.excerpt}`);
  return `[引用消息]\n${lines.join('\n')}`;
}

function formatMembersBlock(
  members: MemberSummary[],
  recipientRoleId: string,
): string {
  if (members.length === 0) return '（无其他成员）';
  return members
    .map((m) => {
      const selfMark = m.roleId === recipientRoleId ? '（当前为你）' : '';
      const resp = m.responsibility ? ` - 负责：${m.responsibility}` : '';
      return `- ${m.name}${selfMark}${resp}`;
    })
    .join('\n');
}

export interface BuildDeliveryPromptParams {
  task: Task;
  recipientRole: AgentRole;
  session: AgentSession;
  sessions: AgentSession[];
  roles: AgentRole[];
  messageContent: string;
  quotes?: ChannelMessageQuote[];
  isSteer?: boolean;
  channelToolsMode?: ChannelToolsMode;
}

/**
 * Builds the minimal context prompt required by docs/specs/task-channel.md:
 * - First wake-up: task goal, members & responsibilities, explicit same-task quotes, directed content.
 * - Subsequent wake-ups: only task context delta (if changed), explicit same-task quotes, directed content.
 * - Never injects unquoted channel messages, record-only notes, or any data from other Tasks.
 */
export function buildDeliveryPrompt(params: BuildDeliveryPromptParams): {
  prompt: string;
  contextHash: string;
} {
  const {
    task,
    recipientRole,
    session,
    sessions,
    roles,
    messageContent,
    quotes,
    isSteer,
    channelToolsMode = 'none',
  } = params;
  const contextHash = computeTaskContextHash(task, sessions, roles);
  const validQuotes = (quotes ?? []).filter((q) => Boolean(q.excerpt));

  if (isSteer) {
    if (validQuotes.length === 0) {
      return { prompt: messageContent, contextHash };
    }
    return {
      prompt: `${formatQuotesBlock(validQuotes)}\n\n[追加指令]\n${messageContent}`,
      contextHash,
    };
  }

  const members = collectTaskMembers(task, sessions, roles);
  const sections: string[] = [];

  if (!session.contextInitialized) {
    sections.push(
      [
        '[任务目标]',
        `任务：${task.code} ${task.title}`,
        `说明：${task.description || '（无补充描述）'}`,
        '',
        '[任务成员与分工]',
        formatMembersBlock(members, recipientRole.id),
        '',
        '[当前步骤与负责人]',
        formatStepsBlock(task, members),
        '',
        '[频道工具说明]',
        channelToolsMode === 'mcp' || channelToolsMode === 'controlled_adapter'
          ? '你可通过 Quest 频道工具（quest_get_task_context / quest_get_step_owners / quest_read_messages / quest_send_message）按需读取当前任务历史、查询实际步骤负责人并发送定向交接；若目标步骤未指定负责人，请直接提示人工处理。'
          : '当前运行时未接入 Quest 频道工具，无法自动读取未引用历史或发起自动交接；如需补充上下文或交接给其他成员，请直接回复说明并提示人工处理。',
      ].join('\n'),
    );
  } else if (session.lastTaskContextHash && session.lastTaskContextHash !== contextHash) {
    sections.push(
      [
        '[任务变化]',
        `任务：${task.code} ${task.title}`,
        `说明：${task.description || '（无补充描述）'}`,
        '成员与分工：',
        formatMembersBlock(members, recipientRole.id),
        '步骤与负责人：',
        formatStepsBlock(task, members),
      ].join('\n'),
    );
  }

  if (validQuotes.length > 0) {
    sections.push(formatQuotesBlock(validQuotes));
  }

  if (sections.length === 0) {
    return { prompt: messageContent, contextHash };
  }

  sections.push(`[本次定向消息]\n${messageContent}`);
  return { prompt: sections.join('\n\n'), contextHash };
}
