import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cleanupCachedLinuxPeerCredHelper,
  ensureLinuxPeerCredHelperBinary,
  evaluateLinuxPeerIsolation,
  sendLinuxPeerCredRequest,
  startLinuxPeerCredServer,
} from './linux-peercred.js';
import { parseBrokerIpcRequest, serializeBrokerIpcMessage } from './protocol.js';

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

test('Linux native helper verifies bidirectional kernel SO_PEERCRED between real OS processes', { skip: process.platform !== 'linux' }, async () => {
  const compiled = ensureLinuxPeerCredHelperBinary();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-peercred-test-'));
  const socketPath = path.join(dir, 'broker.sock');
  const expectedUid = process.getuid!();
  const expectedGid = process.getgid!();

  let observedServerSidePeer: { pid: number; uid: number; gid: number; exe?: string | null } | undefined;
  let observedServerSelf: { pid: number; uid: number; gid: number } | undefined;

  const server = await startLinuxPeerCredServer({
    socketPath,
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
    // 1. Default strict client MUST reject same-UID server before sending any request bytes.
    const strictResult = await sendLinuxPeerCredRequest({
      socketPath,
      payload: serializeBrokerIpcMessage({ version: 1, method: 'github_auth.get_status' }),
    });
    assert.equal(strictResult.ok, false);
    assert.equal(strictResult.code, 'same_uid_not_isolated');
    assert.equal(strictResult.serverCred?.pid, server.selfCred.pid);
    assert.equal(strictResult.serverCred?.uid, expectedUid);
    assert.equal(strictResult.serverCred?.gid, expectedGid);
    assert.equal(observedServerSidePeer, undefined, 'strict client must close before sending payload');

    // 2. When inspecting bidirectional kernel credentials (test-only forbidSameUid: false),
    // both server and client observe real kernel PID/UID/GID of the peer process.
    const inspectResult = await sendLinuxPeerCredRequest({
      socketPath,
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

    // 3. Expected server UID mismatch is rejected before sending payload.
    const wrongUidResult = await sendLinuxPeerCredRequest({
      socketPath,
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

test('evaluateLinuxPeerIsolation rejects same-UID ordinary client, untrusted peer, and missing human verification', () => {
  // Same UID -> always rejected as isolation_unverified (even if humanVerificationVerified is true)
  const sameUid = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 1000, gid: 1000 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000 },
    humanVerificationVerified: true,
  });
  assert.equal(sameUid.decision.allowed, false);
  assert.equal(sameUid.decision.reason, 'isolation_unverified');
  assert.equal(sameUid.coreCheck.allowed, false);

  // Distinct dedicated broker UID, but untrusted client UID -> rejected as peer_untrusted
  const untrustedPeer = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 998, gid: 998 },
    peerCred: { pid: 1002, uid: 1001, gid: 1001, exe: '/usr/bin/bash' },
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/opt/quest/quest-desktop'],
    humanVerificationVerified: true,
  });
  assert.equal(untrustedPeer.decision.allowed, false);
  assert.equal(untrustedPeer.decision.reason, 'peer_untrusted');
  assert.equal(untrustedPeer.coreCheck.allowed, false);

  // Distinct dedicated broker UID + trusted host, but missing human verification -> human_verification_required
  const missingHuman = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 998, gid: 998 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000, exe: '/opt/quest/quest-desktop' },
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/opt/quest/quest-desktop'],
    humanVerificationVerified: false,
  });
  assert.equal(missingHuman.decision.allowed, false);
  assert.equal(missingHuman.decision.reason, 'human_verification_required');
  assert.equal(missingHuman.coreCheck.allowed, true);

  // Distinct dedicated broker UID + trusted host + verified human -> allowed
  const verified = evaluateLinuxPeerIsolation({
    platform: 'linux',
    selfCred: { pid: 1001, uid: 998, gid: 998 },
    peerCred: { pid: 1002, uid: 1000, gid: 1000, exe: '/opt/quest/quest-desktop' },
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/opt/quest/quest-desktop'],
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
