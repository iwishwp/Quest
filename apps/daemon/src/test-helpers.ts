import type { AgentAvailability, AgentRole } from '@quest/protocol';
import {
  startDaemonServer,
  type DaemonServerOptions,
  type RunningDaemon,
} from './server.js';

/**
 * Deterministic in-memory availability probe for non-probe unit/integration tests.
 * Prevents standard `npm test` runs from spawning real host CLIs or depending on local login state.
 */
export async function deterministicTestAvailabilityProbe(
  role: AgentRole,
): Promise<AgentAvailability> {
  return {
    roleId: role.id,
    roleName: role.name,
    runtimeKind: role.runtimeKind,
    command: role.command,
    status: role.runtimeKind === 'mock' ? 'unavailable' : 'available',
    detail:
      role.runtimeKind === 'mock'
        ? '正式环境已禁用 Demo Bot / Mock 运行时'
        : `${role.name} (test stub) 就绪`,
    checkedAt: Date.now(),
  };
}

export function startTestDaemonServer(
  opts: DaemonServerOptions,
): Promise<RunningDaemon> {
  return startDaemonServer({
    probeAvailability: deterministicTestAvailabilityProbe,
    ...opts,
  });
}
