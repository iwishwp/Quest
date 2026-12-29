import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
  evaluateLinuxPeerIsolation,
  sendLinuxPeerCredRequest,
  startLinuxPeerCredServer,
} from './linux-peercred.js';
import { parseBrokerIpcRequest, serializeBrokerIpcMessage } from './protocol.js';

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

test('B1: Linux helper rejects occupied paths (regular file, symlink, listening socket) and untrusted parent dirs without unlinking them', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-peercred-b1-'));
  chmodSync(dir, 0o700);

  try {
    // 1. Pre-existing regular sentinel file MUST be rejected and preserved intact.
    const sentinelPath = path.join(dir, 'sentinel.sock');
    writeFileSync(sentinelPath, 'DO_NOT_DELETE_SENTINEL', 'utf8');
    await assert.rejects(
      () =>
        startLinuxPeerCredServer({
          socketPath: sentinelPath,
          helperBinaryPath: compiled.binaryPath,
          onRequest: () => '{"version":1,"ok":false,"code":"failed"}',
        }),
      /socket_path_occupied/,
    );
    assert.equal(existsSync(sentinelPath), true, 'sentinel file must still exist');
    assert.equal(readFileSync(sentinelPath, 'utf8'), 'DO_NOT_DELETE_SENTINEL');

    // 2. Pre-existing symlink MUST be rejected and preserved intact.
    const symlinkTarget = path.join(dir, 'target.txt');
    const symlinkPath = path.join(dir, 'link.sock');
    writeFileSync(symlinkTarget, 'SYMLINK_TARGET_INTACT', 'utf8');
    symlinkSync(symlinkTarget, symlinkPath);
    await assert.rejects(
      () =>
        startLinuxPeerCredServer({
          socketPath: symlinkPath,
          helperBinaryPath: compiled.binaryPath,
          onRequest: () => '{"version":1,"ok":false,"code":"failed"}',
        }),
      /socket_path_occupied/,
    );
    assert.equal(existsSync(symlinkPath), true, 'symlink must not be unlinked');
    assert.equal(readFileSync(symlinkTarget, 'utf8'), 'SYMLINK_TARGET_INTACT');

    // 3. Pre-existing listening socket MUST reject second bind and remain live.
    const activeSocketPath = path.join(dir, 'active.sock');
    const firstServer = await startLinuxPeerCredServer({
      socketPath: activeSocketPath,
      helperBinaryPath: compiled.binaryPath,
      onRequest: () =>
        serializeBrokerIpcMessage({
          version: 1,
          ok: true,
          method: 'github_auth.get_status',
          status: {
            platform: 'linux',
            state: 'unavailable',
            reason: 'isolation_unverified',
            repositories: [],
          },
        }),
    });
    try {
      await assert.rejects(
        () =>
          startLinuxPeerCredServer({
            socketPath: activeSocketPath,
            helperBinaryPath: compiled.binaryPath,
            onRequest: () => '{"version":1,"ok":false,"code":"failed"}',
          }),
        /socket_path_occupied/,
      );
      // First server must still be reachable after second bind rejection.
      const ping = await sendLinuxPeerCredRequest({
        socketPath: activeSocketPath,
        helperBinaryPath: compiled.binaryPath,
        forbidSameUid: false,
        payload: serializeBrokerIpcMessage({ version: 1, method: 'github_auth.get_status' }),
      });
      assert.equal(ping.ok, true);
    } finally {
      await firstServer.close();
      assert.equal(existsSync(activeSocketPath), false, 'owned socket cleaned up on close');
    }

    // 4. Group/world-writable parent directory MUST be rejected.
    const unsafeDir = path.join(dir, 'unsafe-parent');
    mkdtempSync(path.join(dir, 'dummy-'));
    const groupWritableDir = mkdtempSync(path.join(tmpdir(), 'quest-peercred-unsafe-'));
    chmodSync(groupWritableDir, 0o770);
    try {
      await assert.rejects(
        () =>
          startLinuxPeerCredServer({
            socketPath: path.join(groupWritableDir, 'broker.sock'),
            helperBinaryPath: compiled.binaryPath,
            onRequest: () => '{"version":1,"ok":false,"code":"failed"}',
          }),
        /untrusted_parent_dir/,
      );
      assert.equal(existsSync(unsafeDir), false);
    } finally {
      rmSync(groupWritableDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Linux native helper verifies bidirectional kernel SO_PEERCRED and client requires pinned expectServerUid by default', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-peercred-test-'));
  chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'broker.sock');
  const expectedUid = process.getuid!();
  const expectedGid = process.getgid!();

  let observedServerSidePeer: { pid: number; uid: number; gid: number; exe?: string | null } | undefined;
  let observedServerSelf: { pid: number; uid: number; gid: number } | undefined;

  const server = await startLinuxPeerCredServer({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    onRequest({ payload, peerCred, selfCred }) {
      observedServerSidePeer = peerCred;
      observedServerSelf = selfCred;
      const parsed = parseBrokerIpcRequest(payload);
      assert.equal(parsed.ok, true);
      return serializeBrokerIpcMessage({
        version: 1,
        ok: true,
        method: 'github_auth.get_status',
        status: {
          platform: 'linux',
          state: 'unavailable',
          reason: 'isolation_unverified',
          repositories: [],
        },
      });
    },
  });

  try {
    // 1. Missing helperBinaryPath MUST fail closed (never auto-compiles from PATH).
    const noHelper = await sendLinuxPeerCredRequest({
      socketPath,
      expectServerUid: expectedUid + 1,
      payload: serializeBrokerIpcMessage({ version: 1, method: 'github_auth.get_status' }),
    });
    assert.equal(noHelper.ok, false);
    assert.equal(noHelper.code, 'helper_unavailable');

    // 2. Missing expectServerUid in default strict mode MUST fail closed before connecting.
    const missingExpectedUid = await sendLinuxPeerCredRequest({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      payload: serializeBrokerIpcMessage({ version: 1, method: 'github_auth.get_status' }),
    });
    assert.equal(missingExpectedUid.ok, false);
    assert.equal(missingExpectedUid.code, 'missing_expected_server_uid');
    assert.equal(observedServerSidePeer, undefined);

    // 3. Default strict client with pinned different expectServerUid MUST reject same-UID server before sending bytes.
    const strictResult = await sendLinuxPeerCredRequest({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      expectServerUid: expectedUid + 1,
      payload: serializeBrokerIpcMessage({ version: 1, method: 'github_auth.get_status' }),
    });
    assert.equal(strictResult.ok, false);
    assert.equal(strictResult.code, 'same_uid_not_isolated');
    assert.equal(strictResult.serverCred?.pid, server.selfCred.pid);
    assert.equal(strictResult.serverCred?.uid, expectedUid);
    assert.equal(strictResult.serverCred?.gid, expectedGid);
    assert.equal(observedServerSidePeer, undefined, 'strict client must close before sending payload');

    // 4. Test-only inspect mode (forbidSameUid: false) verifies exact bidirectional kernel PID/UID/GID.
    const inspectResult = await sendLinuxPeerCredRequest({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
      payload: serializeBrokerIpcMessage({ version: 1, method: 'github_auth.get_status' }),
    });
    assert.equal(inspectResult.ok, true);
    assert.equal(inspectResult.serverCred?.pid, server.selfCred.pid);
    assert.equal(inspectResult.serverCred?.uid, expectedUid);
    assert.equal(inspectResult.selfCred?.uid, expectedUid);
    const peer = observedServerSidePeer as { pid: number; uid: number; gid: number; exe?: string | null } | undefined;
    const self = observedServerSelf as { pid: number; uid: number; gid: number } | undefined;
    assert.ok(peer);
    assert.equal(peer.pid, inspectResult.selfCred?.pid);
    assert.equal(peer.uid, expectedUid);
    assert.equal(peer.gid, expectedGid);
    assert.equal(self?.pid, server.selfCred.pid);

    // 5. Expected server UID mismatch is rejected before sending payload.
    const wrongUidResult = await sendLinuxPeerCredRequest({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
      expectServerUid: expectedUid + 1,
      payload: serializeBrokerIpcMessage({ version: 1, method: 'github_auth.get_status' }),
    });
    assert.equal(wrongUidResult.ok, false);
    assert.equal(wrongUidResult.code, 'unexpected_server_uid');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B2: evaluateLinuxPeerIsolation requires positive evidence for all fields and rejects missing evidence', () => {
  const isolatedSecretDirStat = () => ({
    isDirectory: true,
    isSymbolicLink: false,
    mode: 0o40700,
    uid: 998,
  });

  // 1. Two distinct UIDs + humanVerificationVerified: true, but missing expectedBrokerUid/trustedClient/secretStoreDir/trustedHostAttested -> MUST REJECT!
  const missingEvidence = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 998, gid: 998 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000, exe: '/opt/quest/helper' },
    humanVerificationVerified: true,
  });
  assert.equal(missingEvidence.decision.allowed, false);
  assert.equal(missingEvidence.decision.reason, 'isolation_unverified');
  assert.equal(missingEvidence.coreCheck.allowed, false);

  // 2. Missing trustedHostAttested (helper SO_PEERCRED alone is NOT Electron attestation) -> MUST REJECT!
  const missingHostAttestation = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 998, gid: 998 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000, exe: '/opt/quest/linux-peercred-helper' },
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/opt/quest/linux-peercred-helper'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
    statSecretStoreDir: isolatedSecretDirStat,
    trustedHostAttested: false,
    humanVerificationVerified: true,
  });
  assert.equal(missingHostAttestation.decision.allowed, false);
  assert.equal(missingHostAttestation.decision.reason, 'peer_untrusted');
  assert.equal(missingHostAttestation.coreCheck.allowed, false);

  // 3. Same UID -> always rejected as isolation_unverified
  const sameUid = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 1000, gid: 1000 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000, exe: '/opt/quest/linux-peercred-helper' },
    expectedBrokerUid: 1000,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/opt/quest/linux-peercred-helper'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
    statSecretStoreDir: () => ({ isDirectory: true, isSymbolicLink: false, mode: 0o40700, uid: 1000 }),
    trustedHostAttested: true,
    humanVerificationVerified: true,
  });
  assert.equal(sameUid.decision.allowed, false);
  assert.equal(sameUid.decision.reason, 'isolation_unverified');

  // 4. All positive isolation evidence present, missing human verification -> human_verification_required
  const missingHuman = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 998, gid: 998 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000, exe: '/opt/quest/linux-peercred-helper' },
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/opt/quest/linux-peercred-helper'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
    statSecretStoreDir: isolatedSecretDirStat,
    trustedHostAttested: true,
    humanVerificationVerified: false,
  });
  assert.equal(missingHuman.decision.allowed, false);
  assert.equal(missingHuman.decision.reason, 'human_verification_required');
  assert.equal(missingHuman.coreCheck.allowed, true);

  // 5. All positive isolation evidence + trustedHostAttested + verified human -> allowed
  const verified = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 998, gid: 998 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000, exe: '/opt/quest/linux-peercred-helper' },
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/opt/quest/linux-peercred-helper'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
    statSecretStoreDir: isolatedSecretDirStat,
    trustedHostAttested: true,
    humanVerificationVerified: true,
  });
  assert.equal(verified.decision.allowed, true);
  assert.equal(verified.decision.reason, 'ok');
  assert.equal(verified.coreCheck.allowed, true);
});

test('parseBrokerIpcRequest rejects generic commands, secrets, and forged identity fields', () => {
  assert.equal(parseBrokerIpcRequest('{"version":1,"method":"exec","cmd":"whoami"}').ok, false);
  assert.equal(parseBrokerIpcRequest('{"version":1,"method":"export_pem"}').ok, false);
  assert.equal(parseBrokerIpcRequest('{"version":1,"method":"github_auth.get_status","uid":998,"trustedHost":true}').ok, false);
  assert.equal(parseBrokerIpcRequest('{"version":1,"method":"github_auth.request_authorization","action":"connect","humanVerified":true}').ok, false);
  assert.equal(parseBrokerIpcRequest('{"version":1,"method":"github_auth.request_authorization","action":"import_bot"}').ok, false);

  const okStatus = parseBrokerIpcRequest('{"version":1,"method":"github_auth.get_status"}');
  assert.equal(okStatus.ok, true);
  const okConnect = parseBrokerIpcRequest('{"version":1,"method":"github_auth.request_authorization","action":"connect"}');
  assert.equal(okConnect.ok, true);
});
