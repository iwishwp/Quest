import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessSameUidSpoofingRisk,
  createLinuxDesktopSessionAttestor,
  extractLogindSessionIdFromCgroup,
  inspectLinuxProcessSnapshot,
  parseLoginctlShowOutput,
  parseProcStat,
  parseProcStatus,
  type LinuxDesktopSessionInfo,
  type LinuxProcessSnapshot,
  type ProcFileReader,
} from './linux-session-attestation.js';

const BROKER_CRED = { pid: 100, uid: 998, gid: 998, exe: '/usr/lib/quest/linux-peercred-helper' };
const CLIENT_CRED = { pid: 2222, uid: 1000, gid: 1000, exe: '/usr/lib/quest/linux-peercred-helper' };

const VALID_SNAP: LinuxProcessSnapshot = {
  pid: 2222,
  ppid: 2000,
  uid: 1000,
  startTimeTicks: '987654',
  tracerPid: 0,
  exe: '/usr/lib/quest/linux-peercred-helper',
  parentExe: '/usr/lib/quest/quest-desktop',
  parentStartTimeTicks: '900000',
  cgroup: '0::/user.slice/user-1000.slice/session-2.scope',
  loginUid: 1000,
};

const VALID_SESSION: LinuxDesktopSessionInfo = {
  sessionId: '2',
  uid: 1000,
  user: 'alice',
  state: 'active',
  type: 'wayland',
  class: 'user',
  remote: false,
  active: true,
  lockedHint: false,
  seat: 'seat0',
};

test('parseProcStat handles process names containing spaces and parentheses', () => {
  const line = '2222 (Quest (Desktop) Helper) S 2000 2000 2000 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 4 0 987654 12345 100';
  const parsed = parseProcStat(line);
  assert.deepEqual(parsed, { ppid: 2000, startTimeTicks: '987654' });
});

test('parseProcStatus extracts PPid, effective UID, and TracerPid', () => {
  const raw = [
    'Name:\tlinux-peercred',
    'PPid:\t2000',
    'TracerPid:\t0',
    'Uid:\t1000\t1000\t1000\t1000',
  ].join('\n');
  assert.deepEqual(parseProcStatus(raw), { ppid: 2000, euid: 1000, tracerPid: 0 });
});

test('parseLoginctlShowOutput and extractLogindSessionIdFromCgroup parse active Wayland session', () => {
  const raw = [
    'Id=2',
    'User=1000',
    'Name=alice',
    'State=active',
    'Type=wayland',
    'Class=user',
    'Remote=no',
    'Active=yes',
    'LockedHint=no',
    'Seat=seat0',
  ].join('\n');
  const parsed = parseLoginctlShowOutput(raw);
  assert.deepEqual(parsed, VALID_SESSION);
  assert.equal(extractLogindSessionIdFromCgroup('0::/user.slice/user-1000.slice/session-2.scope'), '2');
});

test('assessSameUidSpoofingRisk blocks same-UID broker, traced process, shell parent, agent cgroup, and locked/remote sessions', () => {
  const base = {
    selfCred: BROKER_CRED,
    peerCred: CLIENT_CRED,
    processSnapshot: VALID_SNAP,
    desktopSession: VALID_SESSION,
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    agentsRunUnderSeparateUid: true,
  };

  // 1. Mitigated when all positive checks pass and agents run under separate UID
  const mitigated = assessSameUidSpoofingRisk(base);
  assert.equal(mitigated.riskLevel, 'mitigated');
  assert.equal(mitigated.trusted, true);
  assert.equal(mitigated.requiresOsHumanVerification, false);

  // 2. Same UID as broker is always blocked
  const sameBrokerUid = assessSameUidSpoofingRisk({
    ...base,
    peerCred: { ...CLIENT_CRED, uid: 998 },
    processSnapshot: { ...VALID_SNAP, uid: 998 },
    desktopSession: { ...VALID_SESSION, uid: 998 },
  });
  assert.equal(sameBrokerUid.trusted, false);
  assert.ok(sameBrokerUid.findings.includes('same_uid_as_broker'));

  // 3. Traced process (ptrace) is blocked
  const traced = assessSameUidSpoofingRisk({
    ...base,
    processSnapshot: { ...VALID_SNAP, tracerPid: 9999 },
  });
  assert.equal(traced.trusted, false);
  assert.ok(traced.findings.includes('process_traced'));

  // 4. Shell parent (ordinary same-UID bash invoking helper) is blocked
  const shellParent = assessSameUidSpoofingRisk({
    ...base,
    processSnapshot: { ...VALID_SNAP, parentExe: '/usr/bin/bash' },
  });
  assert.equal(shellParent.trusted, false);
  assert.ok(shellParent.findings.includes('shell_parent_detected'));

  // 5. Forbidden agent/ssh cgroup slice is blocked
  const agentSlice = assessSameUidSpoofingRisk({
    ...base,
    processSnapshot: { ...VALID_SNAP, cgroup: '0::/user.slice/quest-agent.slice/task-1.scope' },
  });
  assert.equal(agentSlice.trusted, false);
  assert.ok(agentSlice.findings.includes('forbidden_cgroup_slice'));

  // 6. Locked / remote / tty session is blocked
  const locked = assessSameUidSpoofingRisk({
    ...base,
    desktopSession: { ...VALID_SESSION, lockedHint: true },
  });
  assert.equal(locked.trusted, false);
  assert.ok(locked.findings.includes('desktop_session_locked'));

  const remote = assessSameUidSpoofingRisk({
    ...base,
    desktopSession: { ...VALID_SESSION, remote: true },
  });
  assert.equal(remote.trusted, false);
  assert.ok(remote.findings.includes('desktop_session_remote'));

  const tty = assessSameUidSpoofingRisk({
    ...base,
    desktopSession: { ...VALID_SESSION, type: 'tty' },
  });
  assert.equal(tty.trusted, false);
  assert.ok(tty.findings.includes('desktop_session_non_graphical'));
});

test('assessSameUidSpoofingRisk stays disabled by default when agents share human UID, and requires OS human verification when elevated opt-in is set', () => {
  const sharedUidBase = {
    selfCred: BROKER_CRED,
    peerCred: CLIENT_CRED,
    processSnapshot: VALID_SNAP,
    desktopSession: VALID_SESSION,
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    agentsRunUnderSeparateUid: false,
  };

  // Default: fail-closed (trusted: false)
  const defaultRes = assessSameUidSpoofingRisk(sharedUidBase);
  assert.equal(defaultRes.riskLevel, 'elevated');
  assert.equal(defaultRes.trusted, false);
  assert.equal(defaultRes.requiresOsHumanVerification, true);
  assert.ok(defaultRes.findings.includes('same_uid_agent_residual_risk'));

  // Opt-in with OS human verification still flags requiresOsHumanVerification: true
  const optInRes = assessSameUidSpoofingRisk({
    ...sharedUidBase,
    allowElevatedWithOsHumanVerification: true,
  });
  assert.equal(optInRes.riskLevel, 'elevated');
  assert.equal(optInRes.trusted, true);
  assert.equal(optInRes.requiresOsHumanVerification, true);
});

test('createLinuxDesktopSessionAttestor attests synthetic peer via /proc + loginctl runner and fails closed on missing /proc', async () => {
  const procFiles = new Map<string, string>([
    ['/proc/2222/stat', '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0'],
    ['/proc/2222/status', 'PPid:\t2000\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n'],
    ['/proc/2222/cgroup', '0::/user.slice/user-1000.slice/session-2.scope\n'],
    ['/proc/2222/loginuid', '1000\n'],
    ['/proc/2000/stat', '2000 (quest-desktop) S 1 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 900000 0 0'],
  ]);
  const procLinks = new Map<string, string>([
    ['/proc/2222/exe', '/usr/lib/quest/linux-peercred-helper'],
    ['/proc/2000/exe', '/usr/lib/quest/quest-desktop'],
  ]);
  const procReader: ProcFileReader = {
    readFile: (p) => procFiles.get(p),
    readLink: (p) => procLinks.get(p),
  };

  const attestor = createLinuxDesktopSessionAttestor({
    loginctlPath: '/usr/bin/loginctl',
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    agentsRunUnderSeparateUid: true,
    procReader,
    commandRunner: async () => ({
      exitCode: 0,
      stdout: 'Id=2\nUser=1000\nName=alice\nState=active\nType=wayland\nClass=user\nRemote=no\nActive=yes\nLockedHint=no\nSeat=seat0\n',
      stderr: '',
    }),
  });

  const ok = await attestor.attestPeer({ selfCred: BROKER_CRED, peerCred: CLIENT_CRED });
  assert.equal(ok.attested, true);
  assert.equal(ok.session?.sessionId, 'linux-logind:1000:2');
  assert.equal(ok.session?.initiatorId, 'linux-user:1000:alice');
  assert.equal(ok.session?.startTimeTicks, '987654');
  assert.equal(ok.session?.subjectPid, 2000);
  assert.equal(ok.session?.subjectStartTimeTicks, '900000');

  // Subject liveness re-check after the ephemeral helper exits (used before Device Flow poll commits)
  procFiles.set('/proc/2000/status', 'PPid:\t1\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n');
  const liveInput = { subjectPid: 2000, subjectStartTimeTicks: '900000', uid: 1000, desktopSessionId: '2' };
  assert.equal(await attestor.verifySubjectLive(liveInput), true);
  // PID reuse (different start time) fails closed
  assert.equal(await attestor.verifySubjectLive({ ...liveInput, subjectStartTimeTicks: '900001' }), false);
  // Traced subject fails closed
  procFiles.set('/proc/2000/status', 'PPid:\t1\nTracerPid:\t31337\nUid:\t1000\t1000\t1000\t1000\n');
  assert.equal(await attestor.verifySubjectLive(liveInput), false);
  procFiles.set('/proc/2000/status', 'PPid:\t1\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n');
  // Unsafe session id fails closed without invoking loginctl
  assert.equal(await attestor.verifySubjectLive({ ...liveInput, desktopSessionId: '2; rm -rf /' }), false);

  // Unreadable parent /proc/<ppid>/stat fails closed (cannot pin verification subject)
  procFiles.delete('/proc/2000/stat');
  const noParent = await attestor.attestPeer({ selfCred: BROKER_CRED, peerCred: CLIENT_CRED });
  assert.equal(noParent.attested, false);
  assert.ok(noParent.assessment.findings.includes('parent_proc_unreadable'));

  // Unreadable /proc fails closed
  const hiddenSnap = inspectLinuxProcessSnapshot(99999, { procReader });
  assert.equal(hiddenSnap, undefined);
});
