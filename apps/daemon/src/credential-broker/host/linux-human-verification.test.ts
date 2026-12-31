import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLinuxHumanVerificationProvider,
  type LinuxHumanVerificationRequest,
} from './linux-human-verification.js';

const BASE_REQ: LinuxHumanVerificationRequest = {
  tier: 'routine',
  action: 'github_auth.get_status',
  peerCred: { pid: 2222, uid: 1000, gid: 1000, exe: '/usr/lib/quest/linux-peercred-helper' },
  startTimeTicks: '987654',
  sessionId: 'linux-logind:1000:2',
  allowUserInteraction: true,
};

test('disabled Linux human verification backend always fails closed', async () => {
  const provider = createLinuxHumanVerificationProvider({ backend: 'disabled' });
  const res = await provider.verify(BASE_REQ);
  assert.equal(res.verified, false);
  assert.equal(res.reason, 'disabled');
});

test('Polkit backend enforces startTimeTicks, caches routine grants with TTL/invalidation, and never caches high_risk', async () => {
  let nowMs = 1_000_000;
  const calls: Array<{ binary: string; args: readonly string[] }> = [];
  const provider = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    routineCacheTtlMs: 30_000,
    clock: () => nowMs,
    commandRunner: async (binary, args) => {
      calls.push({ binary, args });
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  // Missing startTimeTicks is rejected without invoking pkcheck
  const noStart = await provider.verify({ ...BASE_REQ, startTimeTicks: undefined });
  assert.equal(noStart.verified, false);
  assert.equal(noStart.reason, 'missing_process_start_time');
  assert.equal(calls.length, 0);

  // First routine verification invokes pkcheck with pid,startTime,uid
  const r1 = await provider.verify(BASE_REQ);
  assert.equal(r1.verified, true);
  assert.equal(r1.cached, false);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.args.includes('2222,987654,1000'));
  assert.ok(calls[0]!.args.includes('--allow-user-interaction'));

  // Second routine call within TTL hits cache
  nowMs += 10_000;
  const r2 = await provider.verify(BASE_REQ);
  assert.equal(r2.verified, true);
  assert.equal(r2.cached, true);
  assert.equal(calls.length, 1);

  // High-risk NEVER reuses routine cache and ALWAYS invokes pkcheck with high-risk action ID
  const hr1 = await provider.verify({
    ...BASE_REQ,
    tier: 'high_risk',
    action: 'bot.import_pem',
  });
  assert.equal(hr1.verified, true);
  assert.equal(hr1.cached, false);
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.args.includes('com.quest.credential-broker.high-risk'));

  // Second high-risk also invokes pkcheck (never cached)
  const hr2 = await provider.verify({
    ...BASE_REQ,
    tier: 'high_risk',
    action: 'bot.import_pem',
  });
  assert.equal(hr2.verified, true);
  assert.equal(calls.length, 3);

  // Invalidating session drops routine cache immediately
  provider.invalidateSession(BASE_REQ.sessionId);
  const r3 = await provider.verify({ ...BASE_REQ, allowUserInteraction: false });
  assert.equal(r3.verified, true);
  assert.equal(r3.cached, false);
  assert.equal(calls.length, 4);
  assert.ok(!calls[3]!.args.includes('--allow-user-interaction'));
});

test('Polkit and PAM backends map denied, cancelled, malformed stdout, and unavailable exit codes fail-closed', async () => {
  const polkitDenied = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    commandRunner: async () => ({ exitCode: 1, stdout: '', stderr: 'Not authorized' }),
  });
  assert.equal((await polkitDenied.verify(BASE_REQ)).reason, 'denied');

  const polkitInteraction = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    commandRunner: async () => ({ exitCode: 2, stdout: '', stderr: 'Interaction required' }),
  });
  assert.equal((await polkitInteraction.verify({ ...BASE_REQ, allowUserInteraction: false })).reason, 'interaction_required');

  const polkitCancelled = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    commandRunner: async () => ({ exitCode: 3, stdout: '', stderr: 'Dismissed' }),
  });
  assert.equal((await polkitCancelled.verify(BASE_REQ)).reason, 'cancelled');

  const polkitMissing = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    commandRunner: async () => ({ exitCode: 127, stdout: '', stderr: 'No agent' }),
  });
  assert.equal((await polkitMissing.verify(BASE_REQ)).reason, 'unavailable');

  // PAM requires exitCode 0 AND valid JSON `{ verified: true }`
  const pamOk = createLinuxHumanVerificationProvider({
    backend: 'pam',
    binaryPath: '/usr/lib/quest/quest-pam-verify',
    commandRunner: async () => ({ exitCode: 0, stdout: '{"verified":true}\n', stderr: '' }),
  });
  assert.equal((await pamOk.verify(BASE_REQ)).verified, true);

  const pamBadStdout = createLinuxHumanVerificationProvider({
    backend: 'pam',
    binaryPath: '/usr/lib/quest/quest-pam-verify',
    commandRunner: async () => ({ exitCode: 0, stdout: 'not-json', stderr: '' }),
  });
  assert.equal((await pamBadStdout.verify(BASE_REQ)).verified, false);
});
