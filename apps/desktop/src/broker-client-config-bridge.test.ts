import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDesktopBrokerServices,
  resolveBrokerClientConfigModulePath,
} from './broker-client-config-bridge.js';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function dirStat(uid = 0, mode = 0o755) {
  return {
    isFile: false,
    isDirectory: true,
    isSymbolicLink: false,
    isSocket: false,
    mode,
    uid,
    size: 4096,
  };
}

function fileStat(uid = 0, mode = 0o644, size = 256) {
  return {
    isFile: true,
    isDirectory: false,
    isSymbolicLink: false,
    isSocket: false,
    mode,
    uid,
    size,
  };
}

test('resolveBrokerClientConfigModulePath never falls back to process.cwd() and rejects symlinks', () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-desktop-cfg-empty-'));
  const emptyDesktopDist = path.join(emptyRoot, 'apps', 'desktop', 'dist');
  fs.mkdirSync(emptyDesktopDist, { recursive: true });

  try {
    assert.equal(resolveBrokerClientConfigModulePath(emptyDesktopDist), undefined);

    const builtMod = resolveBrokerClientConfigModulePath();
    assert.ok(builtMod, 'expected built daemon client-config.js to exist');
    const symlinkDir = path.join(emptyRoot, 'apps', 'daemon', 'dist', 'credential-broker', 'host');
    fs.mkdirSync(symlinkDir, { recursive: true });
    fs.symlinkSync(builtMod, path.join(symlinkDir, 'client-config.js'));
    assert.equal(resolveBrokerClientConfigModulePath(emptyDesktopDist), undefined);
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('createDesktopBrokerServices keeps Windows and macOS disabled and fail-closed', async () => {
  for (const platform of ['win32', 'darwin']) {
    const res = await createDesktopBrokerServices({ platform });
    assert.equal(res.configResult.status, 'disabled_platform');
    assert.ok(res.authService);
    assert.ok(res.botService);

    const authStatus = (await res.authService.getStatus({
      platform,
      signal: new AbortController().signal,
    })) as {
      state: string;
      reason: string;
    };
    assert.equal(authStatus.state, 'unavailable');
    assert.equal(authStatus.reason, 'service_missing');

    const botStatus = (await res.botService.getStatus({ platform })) as {
      state: string;
      reason: string;
    };
    assert.equal(botStatus.state, 'unavailable');
    assert.equal(botStatus.reason, 'service_missing');
  }
});

test('createDesktopBrokerServices preserves service_missing when Linux config is absent', async () => {
  const res = await createDesktopBrokerServices({
    platform: 'linux',
    configOptions: {
      currentUid: 1000,
      statPath: (p: string) => {
        if (p === '/' || p === '/etc') return { ok: true, stat: dirStat(0, 0o755) };
        return { ok: false, code: 'ENOENT' };
      },
    },
  });

  assert.equal(res.configResult.status, 'missing');
  assert.ok(res.authService);
  assert.ok(res.botService);

  const authStatus = (await res.authService.getStatus({
    platform: 'linux',
    signal: new AbortController().signal,
  })) as {
    state: string;
    reason: string;
  };
  assert.equal(authStatus.state, 'unavailable');
  assert.equal(authStatus.reason, 'service_missing');

  const botStatus = (await res.botService.getStatus({ platform: 'linux' })) as {
    state: string;
    reason: string;
  };
  assert.equal(botStatus.state, 'unavailable');
  assert.equal(botStatus.reason, 'service_missing');
});

test('createDesktopBrokerServices rejects tampered/untrusted Linux config with isolation_unverified', async () => {
  const tamperedRaw = JSON.stringify({
    version: 1,
    brokerUid: 1000,
    helperBinaryPath: '/usr/bin/node',
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
  });

  const res = await createDesktopBrokerServices({
    platform: 'linux',
    configOptions: {
      currentUid: 1000,
      statPath: (p: string) => {
        if (p === '/' || p === '/etc' || p === '/etc/quest') return { ok: true, stat: dirStat(0, 0o755) };
        if (p === '/etc/quest/broker-client.json') return { ok: true, stat: fileStat(0, 0o644, tamperedRaw.length) };
        return { ok: false, code: 'ENOENT' };
      },
      readConfigFile: () => ({ ok: true, content: tamperedRaw }),
    },
  });

  assert.equal(res.configResult.status, 'invalid');
  assert.ok(res.authService);
  assert.ok(res.botService);

  const authStatus = (await res.authService.getStatus({
    platform: 'linux',
    signal: new AbortController().signal,
  })) as {
    state: string;
    reason: string;
  };
  assert.equal(authStatus.state, 'unavailable');
  assert.equal(authStatus.reason, 'isolation_unverified');

  const authAction = (await res.authService.requestAuthorization('connect', {
    requestId: 'req-1',
    sessionId: 'sess-1',
    platform: 'linux',
    signal: new AbortController().signal,
  })) as { status: string };
  assert.equal(authAction.status, 'unavailable');

  const botStatus = (await res.botService.getStatus({ platform: 'linux' })) as {
    state: string;
    reason: string;
  };
  assert.equal(botStatus.state, 'unavailable');
  assert.equal(botStatus.reason, 'isolation_unverified');

  const botImport = (await res.botService.importAndBind(
    {
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      repositories: ['acme/quest'],
      hostSelectedPemPath: '/tmp/never-used.pem',
    },
    { platform: 'linux' },
  )) as { status: string; code?: string };
  assert.equal(botImport.status, 'unavailable');
  assert.equal(botImport.code, 'isolation_unverified');
});

test('createDesktopBrokerServices wires valid Linux config into both auth and Bot bridges and fails closed when broker is unreachable', async () => {
  const validRaw = JSON.stringify({
    version: 1,
    brokerUid: 998,
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
    changeSocketPath: '/run/quest-broker/change.sock',
  });

  const res = await createDesktopBrokerServices({
    platform: 'linux',
    configOptions: {
      currentUid: 1000,
      statPath: (p: string) => {
        if (['/', '/etc', '/etc/quest', '/usr', '/usr/libexec', '/usr/libexec/quest', '/run'].includes(p)) {
          return { ok: true, stat: dirStat(0, 0o755) };
        }
        if (p === '/etc/quest/broker-client.json') return { ok: true, stat: fileStat(0, 0o644, validRaw.length) };
        if (p === '/usr/libexec/quest/linux-peercred-helper') return { ok: true, stat: fileStat(0, 0o755, 8192) };
        return { ok: false, code: 'ENOENT' };
      },
      readConfigFile: () => ({ ok: true, content: validRaw }),
      readBinaryMagic: () => ELF_MAGIC,
    },
  });

  assert.equal(res.configResult.status, 'enabled');
  if (res.configResult.status === 'enabled') {
    assert.equal(res.configResult.config.brokerUid, 998);
    assert.equal(res.configResult.config.authSocketPath, '/run/quest-broker/auth.sock');
    assert.equal(res.configResult.config.botSocketPath, '/run/quest-broker/bot.sock');
    assert.equal(res.configResult.config.changeSocketPath, '/run/quest-broker/change.sock');
  }
  assert.ok(res.authService);
  assert.ok(res.botService);

  // Since /usr/libexec/quest/linux-peercred-helper and /run/quest-broker/*.sock are not
  // deployed on this test machine, live calls must fail closed without falling back.
  const authStatus = (await res.authService.getStatus({
    platform: 'linux',
    signal: new AbortController().signal,
  })) as {
    state: string;
    reason: string;
  };
  assert.equal(authStatus.state, 'unavailable');
  assert.ok(
    authStatus.reason === 'isolation_unverified'
    || authStatus.reason === 'service_missing'
    || authStatus.reason === 'unreachable',
  );

  const botStatus = (await res.botService.getStatus({ platform: 'linux' })) as {
    state: string;
    reason: string;
  };
  assert.equal(botStatus.state, 'unavailable');
  assert.ok(
    botStatus.reason === 'isolation_unverified'
    || botStatus.reason === 'service_missing'
    || botStatus.reason === 'unreachable',
  );
});
