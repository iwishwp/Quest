import type { AgentRuntimeKind } from '@quest/protocol';
import { Bot } from 'lucide-react';

interface AgentIconProps {
  roleId?: string;
  runtimeKind?: AgentRuntimeKind;
  className?: string;
}

export function AgentIcon({ roleId, runtimeKind, className = 'w-3.5 h-3.5' }: AgentIconProps) {
  const kind =
    runtimeKind ??
    (roleId === 'role-codex'
      ? 'codex'
      : roleId === 'role-agy-coder'
        ? 'acp'
        : roleId === 'role-pi-reviewer'
          ? 'pi-rpc'
          : roleId === 'role-demo-bot'
            ? 'mock'
            : undefined);

  if (kind === 'codex') {
    // OpenAI / Codex interlocking 6-petal blossom knot
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        <path d="M12 3.2c1.9 0 3.5 1.3 3.9 3.1a4 4 0 0 1 4.2 5.4 4 4 0 0 1-2.2 6.5 4 4 0 0 1-5.9 2.6 4 4 0 0 1-6.2-1.9 4 4 0 0 1-1.9-6.2 4 4 0 0 1 4.2-6.4A4 4 0 0 1 12 3.2Z" />
        <path d="M12 8.2v7.6M8.7 10.1l6.6 3.8M15.3 10.1l-6.6 3.8" strokeWidth="1.45" />
      </svg>
    );
  }

  if (kind === 'acp') {
    // Google Antigravity floating arch / weightless A-peak mark
    return (
      <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
        <defs>
          <linearGradient id="agy-brand-grad" x1="3" y1="20" x2="21" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="40%" stopColor="#34A853" />
            <stop offset="72%" stopColor="#FBBC05" />
            <stop offset="100%" stopColor="#EA4335" />
          </linearGradient>
        </defs>
        <path
          d="M5.2 19.2C7.4 13.6 9.7 5.2 12 5.2s4.6 8.4 6.8 14c.4 1-.6 1.7-1.5 1.1-1.7-1.1-3.4-2.1-5.3-2.1s-3.6 1-5.3 2.1c-.9.6-1.9-.1-1.5-1.1Z"
          stroke="url(#agy-brand-grad)"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (kind === 'pi-rpc') {
    // Pi coding agent minimal geometric π mark
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        <path d="M4.5 7.5h15" />
        <path d="M9 7.5v10.5c0 .8-.5 1.5-1.3 1.5" />
        <path d="M15.2 7.5v9.2c0 1.6.9 2.6 2.3 2.6.6 0 1.1-.2 1.5-.5" />
      </svg>
    );
  }

  return <Bot className={className} aria-hidden="true" />;
}
