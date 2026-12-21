import { createHash } from 'node:crypto';
import type {
  AgentRole,
  AgentSession,
  ChannelMessageQuote,
  Task,
} from '@quest/protocol';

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
  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const memberMap = new Map<string, MemberSummary>();

  for (const s of sessions) {
    if (s.taskId !== task.id) continue;
    const role = roleMap.get(s.roleId);
    memberMap.set(s.roleId, {
      roleId: s.roleId,
      name: role?.name ?? s.roleName,
      responsibility: s.responsibility?.trim() ?? '',
    });
  }

  for (const p of task.participants) {
    if (p.type !== 'agent_role') continue;
    const role = roleMap.get(p.id);
    const existing = memberMap.get(p.id);
    const resp = existing?.responsibility || p.responsibility?.trim() || '';
    memberMap.set(p.id, {
      roleId: p.id,
      name: role?.name ?? existing?.name ?? p.name,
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
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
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
  const { task, recipientRole, session, sessions, roles, messageContent, quotes, isSteer } = params;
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
