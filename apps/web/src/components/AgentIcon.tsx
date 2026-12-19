import type { AgentRuntimeKind } from '@quest/protocol';
import { Bot } from 'lucide-react';
import antigravityLogo from '../assets/agents/antigravity.svg';
import codexLogoRaw from '../assets/agents/codex.svg?raw';
import piLogo from '../assets/agents/pi.svg';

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
    return (
      <span
        aria-hidden="true"
        className={`${className} inline-flex items-center justify-center shrink-0`}
        dangerouslySetInnerHTML={{ __html: codexLogoRaw }}
      />
    );
  }

  if (kind === 'acp') {
    return (
      <img
        src={antigravityLogo}
        alt=""
        aria-hidden="true"
        className={`${className} inline-block shrink-0 object-contain`}
      />
    );
  }

  if (kind === 'pi-rpc') {
    return (
      <img
        src={piLogo}
        alt=""
        aria-hidden="true"
        className={`${className} inline-block shrink-0 object-contain`}
      />
    );
  }

  return <Bot className={className} aria-hidden="true" />;
}
