import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH,
  describeLinuxBrokerClientConfigStatus,
  loadLinuxBrokerClientConfig,
  type BrokerClientPathStat,
  type LoadLinuxBrokerClientConfigOptions,
} from './client-config.js';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function dirStat(uid = 0, mode = 0o755, isSymbolicLink = false): BrokerClientPathStat {
  return {
    isFile: false,
    isDirectory: !isSymbolicLink,
    isSymbolicLink,
    isSocket: false,
    mode,
    uid,
    size: 4096,
  };
}

function fileStat(uid = 0, mode = 0o644, size = 256, isSymbolicLink = false): BrokerClientPathStat {
  return {
    isFile: !isSymbolicLink,
    isDirectory: false,
    isSymbolicLink,
    isSocket: false,
    mode,
    uid,
    size,
  };
}

function sockStat(uid = 998, mode = 0o660, isSymbolicLink = false): BrokerClientPathStat {
  return {
    isFile: false,
    isDirectory: false,
    isSymbolicLink,
    isSocket: !isSymbolicLink,
    mode,
    uid,
    size: 0,
  };
}

function createValidMockFs(overrides?: {
  configObj?: Record<string, unknown>;
  rawConfig?: string;
  stats?: Record<string, BrokerClientPathStat | { readonly missing: true }>;
  binaryMagic?: Buffer;
  currentUid?: number;
}): LoadLinuxBrokerClientConfigOptions {
  const configObj = overrides?.configObj ?? {
    version: 1,
    brokerUid: 998,
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
    changeSocketPath: '/run/quest-broker/change.sock',
    decisionSocketPath: '/run/quest-broker/decision.sock',
  };
  const rawConfig = overrides?.rawConfig ?? JSON.stringify(configObj);
  const baseStats: Record<string, BrokerClientPathStat | { readonly missing: true }> = {
    '/': dirStat(0, 0o755),
    '/etc': dirStat(0, 0o755),
    '/etc/quest': dirStat(0, 0o755),
    '/etc/quest/broker-client.json': fileStat(0, 0o644, Buffer.byteLength(rawConfig, 'utf8')),
    '/usr': dirStat(0, 0o755),
    '/usr/libexec': dirStat(0, 0o755),
    '/usr/libexec/quest': dirStat(0, 0o755),
    '/usr/libexec/quest/linux-peercred-helper': fileStat(0, 0o755, 16384),
    '/run': dirStat(0, 0o755),
    '/run/quest-broker': dirStat(998, 0o755),
    '/run/quest-broker/auth.sock': sockStat(998, 0o660),
    '/run/quest-broker/bot.sock': sockStat(998, 0o660),
    '/run/quest-broker/change.sock': sockStat(998, 0o660),
    '/run/quest-broker/decision.sock': sockStat(998, 0o660),
    ...overrides?.stats,
  };

  return {
    platform: 'linux',
    currentUid: overrides?.currentUid ?? 1000,
    statPath: (targetPath) => {
      const entry = baseStats[targetPath];
      if (!entry || 'missing' in entry) {
        return { ok: false, code: 'ENOENT' };
      }
      return { ok: true, stat: entry };
    },
    readConfigFile: (targetPath) => {
      if (targetPath !== DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH) {
        return { ok: false, code: 'ENOENT' };
      }
      return { ok: true, content: rawConfig };
    },
    readBinaryMagic: () => overrides?.binaryMagic ?? ELF_MAGIC,
  };
}

test('client-config: disables cleanly on Windows, macOS, and other non-Linux platforms without reading Linux config', () => {
  let statCalled = false;
  for (const platform of ['win32', 'darwin', 'freebsd']) {
    const res = loadLinuxBrokerClientConfig({
      platform,
      statPath: () => {
        statCalled = true;
        return { ok: false, code: 'ENOENT' };
      },
    });
    assert.equal(res.status, 'disabled_platform');
    assert.equal(res.platform, platform);
    assert.equal(res.reason, 'platform_not_isolated');
    assert.match(describeLinuxBrokerClientConfigStatus(res), /disabled/);
  }
  assert.equal(statCalled, false);
});

test('client-config: returns missing when /etc/quest or /etc/quest/broker-client.json is absent', () => {
  const missingFile = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/etc/quest/broker-client.json': { missing: true } },
    }),
  );
  assert.equal(missingFile.status, 'missing');
  assert.equal(missingFile.reason, 'config_missing');

  const missingDir = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/etc/quest': { missing: true } },
    }),
  );
  assert.equal(missingDir.status, 'missing');
  assert.equal(missingDir.reason, 'config_missing');
});

test('client-config (M1): treats file disappearing after stat and untrusted /etc/quest with missing file as invalid (never missing)', () => {
  // Scenario 1: Initial stat observes /etc/quest/broker-client.json, subsequent read returns ENOENT
  const disappeared = loadLinuxBrokerClientConfig({
    ...createValidMockFs(),
    readConfigFile: () => ({ ok: false, code: 'ENOENT' }),
  });
  assert.equal(disappeared.status, 'invalid');
  assert.equal(disappeared.reason, 'config_read_failed');

  // Scenario 2a: /etc/quest exists with 0777 mode and config file is absent
  const writableDedicatedDir = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: {
        '/etc/quest': dirStat(0, 0o777),
        '/etc/quest/broker-client.json': { missing: true },
      },
    }),
  );
  assert.equal(writableDedicatedDir.status, 'invalid');
  assert.equal(writableDedicatedDir.reason, 'untrusted_config_parent_dir');

  // Scenario 2b: /etc/quest exists with non-root owner and config file is absent
  const nonRootDedicatedDir = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: {
        '/etc/quest': dirStat(1000, 0o755),
        '/etc/quest/broker-client.json': { missing: true },
      },
    }),
  );
  assert.equal(nonRootDedicatedDir.status, 'invalid');
  assert.equal(nonRootDedicatedDir.reason, 'untrusted_config_parent_dir');
});

test('client-config: accepts valid admin-provisioned Linux config with and without optional changeSocketPath', () => {
  const withChange = loadLinuxBrokerClientConfig(createValidMockFs());
  assert.equal(withChange.status, 'enabled');
  assert.equal(withChange.config.version, 1);
  assert.equal(withChange.config.brokerUid, 998);
  assert.equal(withChange.config.helperBinaryPath, '/usr/libexec/quest/linux-peercred-helper');
  assert.equal(withChange.config.authSocketPath, '/run/quest-broker/auth.sock');
  assert.equal(withChange.config.botSocketPath, '/run/quest-broker/bot.sock');
  assert.equal(withChange.config.changeSocketPath, '/run/quest-broker/change.sock');
  assert.equal(withChange.config.decisionSocketPath, '/run/quest-broker/decision.sock');
  assert.match(describeLinuxBrokerClientConfigStatus(withChange), /enabled/);

  const withoutOptional = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 1,
        brokerUid: 998,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/run/quest-broker/auth.sock',
        botSocketPath: '/run/quest-broker/bot.sock',
      },
    }),
  );
  assert.equal(withoutOptional.status, 'enabled');
  assert.equal(withoutOptional.config.changeSocketPath, undefined);
  assert.equal(withoutOptional.config.decisionSocketPath, undefined);
});

test('client-config: stays enabled when broker sockets or RuntimeDirectory are temporarily absent (stopped service must not fall back)', () => {
  const stoppedService = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: {
        '/run/quest-broker': { missing: true },
        '/run/quest-broker/auth.sock': { missing: true },
        '/run/quest-broker/bot.sock': { missing: true },
        '/run/quest-broker/change.sock': { missing: true },
      },
    }),
  );
  assert.equal(stoppedService.status, 'enabled');
  assert.equal(stoppedService.config.brokerUid, 998);
});

test('client-config: rejects symlinks, non-root ownership, and group/world-writable config or parent directories', () => {
  // Symlinked config file
  const symlinkConfig = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/etc/quest/broker-client.json': fileStat(0, 0o644, 256, true) },
    }),
  );
  assert.equal(symlinkConfig.status, 'invalid');
  assert.equal(symlinkConfig.reason, 'untrusted_config_file');

  // Symlinked /etc/quest dir
  const symlinkDir = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/etc/quest': dirStat(0, 0o755, true) },
    }),
  );
  assert.equal(symlinkDir.status, 'invalid');
  assert.equal(symlinkDir.reason, 'untrusted_config_parent_dir');

  // Non-root config file
  const nonRootFile = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/etc/quest/broker-client.json': fileStat(1000, 0o644, 256) },
    }),
  );
  assert.equal(nonRootFile.status, 'invalid');
  assert.equal(nonRootFile.reason, 'untrusted_config_file');

  // Group-writable config file
  const groupWritableFile = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/etc/quest/broker-client.json': fileStat(0, 0o664, 256) },
    }),
  );
  assert.equal(groupWritableFile.status, 'invalid');
  assert.equal(groupWritableFile.reason, 'untrusted_config_file');

  // World-writable /etc/quest dir
  const writableDir = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/etc/quest': dirStat(0, 0o777) },
    }),
  );
  assert.equal(writableDir.status, 'invalid');
  assert.equal(writableDir.reason, 'untrusted_config_parent_dir');
});

test('client-config: rejects same-UID broker and root broker UID', () => {
  const sameUid = loadLinuxBrokerClientConfig(
    createValidMockFs({
      currentUid: 998,
    }),
  );
  assert.equal(sameUid.status, 'invalid');
  assert.equal(sameUid.reason, 'same_uid_not_isolated');

  const rootBroker = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 1,
        brokerUid: 0,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/run/quest-broker/auth.sock',
        botSocketPath: '/run/quest-broker/bot.sock',
      },
    }),
  );
  assert.equal(rootBroker.status, 'invalid');
  assert.equal(rootBroker.reason, 'broker_uid_must_be_non_root');
});

test('client-config: rejects generic Node, shells, scripts, dev paths, symlinks, setuid, and non-ELF helperBinaryPath', () => {
  const badHelpers = [
    '/usr/bin/node',
    '/usr/bin/electron',
    '/usr/bin/sh',
    '/usr/bin/env',
    '/usr/libexec/quest/helper.js',
    '/usr/libexec/quest/helper.sh',
    '/tmp/linux-peercred-helper',
    '/home/demon/linux-peercred-helper',
    '/opt/quest/node_modules/helper/bin',
    '/opt/quest/dist/linux-peercred-helper',
  ];

  for (const helperBinaryPath of badHelpers) {
    const res = loadLinuxBrokerClientConfig(
      createValidMockFs({
        configObj: {
          version: 1,
          brokerUid: 998,
          helperBinaryPath,
          authSocketPath: '/run/quest-broker/auth.sock',
          botSocketPath: '/run/quest-broker/bot.sock',
        },
        stats: {
          [helperBinaryPath]: fileStat(0, 0o755, 16384),
        },
      }),
    );
    assert.equal(res.status, 'invalid', `expected rejection for ${helperBinaryPath}`);
    assert.equal(res.reason, 'generic_or_dev_helper_rejected', `wrong reason for ${helperBinaryPath}`);
  }

  // Shebang script masquerading as binary name
  const shebangRes = loadLinuxBrokerClientConfig(
    createValidMockFs({
      binaryMagic: Buffer.from('#!/b'),
    }),
  );
  assert.equal(shebangRes.status, 'invalid');
  assert.equal(shebangRes.reason, 'generic_or_dev_helper_rejected');

  // Symlinked helper binary
  const symlinkHelper = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/usr/libexec/quest/linux-peercred-helper': fileStat(0, 0o755, 16384, true) },
    }),
  );
  assert.equal(symlinkHelper.status, 'invalid');
  assert.equal(symlinkHelper.reason, 'untrusted_helper_binary');

  // Setuid helper binary
  const setuidHelper = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/usr/libexec/quest/linux-peercred-helper': fileStat(0, 0o4755, 16384) },
    }),
  );
  assert.equal(setuidHelper.status, 'invalid');
  assert.equal(setuidHelper.reason, 'untrusted_helper_binary');

  // Non-root helper binary
  const userOwnedHelper = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/usr/libexec/quest/linux-peercred-helper': fileStat(1000, 0o755, 16384) },
    }),
  );
  assert.equal(userOwnedHelper.status, 'invalid');
  assert.equal(userOwnedHelper.reason, 'untrusted_helper_binary');
});

test('client-config: rejects untrusted, symlinked, duplicate, traversal, or oversized socket paths', () => {
  // Duplicate auth and bot socket
  const dup = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 1,
        brokerUid: 998,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/run/quest-broker/auth.sock',
        botSocketPath: '/run/quest-broker/auth.sock',
      },
    }),
  );
  assert.equal(dup.status, 'invalid');
  assert.equal(dup.reason, 'duplicate_socket_path');

  // decisionSocketPath colliding with changeSocketPath / authSocketPath / botSocketPath
  for (const collidePath of [
    '/run/quest-broker/change.sock',
    '/run/quest-broker/auth.sock',
    '/run/quest-broker/bot.sock',
  ]) {
    const dupDecision = loadLinuxBrokerClientConfig(
      createValidMockFs({
        configObj: {
          version: 1,
          brokerUid: 998,
          helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
          authSocketPath: '/run/quest-broker/auth.sock',
          botSocketPath: '/run/quest-broker/bot.sock',
          changeSocketPath: '/run/quest-broker/change.sock',
          decisionSocketPath: collidePath,
        },
      }),
    );
    assert.equal(dupDecision.status, 'invalid');
    assert.equal(dupDecision.reason, 'duplicate_socket_path');
  }

  // Path traversal
  const traversal = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 1,
        brokerUid: 998,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/run/quest-broker/../tmp/auth.sock',
        botSocketPath: '/run/quest-broker/bot.sock',
      },
    }),
  );
  assert.equal(traversal.status, 'invalid');
  assert.equal(traversal.reason, 'invalid_socket_path');

  // Socket in /tmp
  const tmpSock = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 1,
        brokerUid: 998,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/tmp/auth.sock',
        botSocketPath: '/run/quest-broker/bot.sock',
      },
    }),
  );
  assert.equal(tmpSock.status, 'invalid');
  assert.equal(tmpSock.reason, 'untrusted_socket_path');

  // Symlinked socket
  const symlinkSock = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/run/quest-broker/auth.sock': sockStat(998, 0o660, true) },
    }),
  );
  assert.equal(symlinkSock.status, 'invalid');
  assert.equal(symlinkSock.reason, 'untrusted_socket_path');

  // Socket owned by wrong UID (current user)
  const wrongUidSock = loadLinuxBrokerClientConfig(
    createValidMockFs({
      stats: { '/run/quest-broker/bot.sock': sockStat(1000, 0o660) },
    }),
  );
  assert.equal(wrongUidSock.status, 'invalid');
  assert.equal(wrongUidSock.reason, 'untrusted_socket_path');

  // Socket path > 107 bytes
  const longSock = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 1,
        brokerUid: 998,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: `/run/quest-broker/${'a'.repeat(100)}.sock`,
        botSocketPath: '/run/quest-broker/bot.sock',
      },
    }),
  );
  assert.equal(longSock.status, 'invalid');
  assert.equal(longSock.reason, 'invalid_socket_path');
});

test('client-config: rejects unsupported version, unexpected fields, invalid JSON, and secret content', () => {
  const badVer = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 2,
        brokerUid: 998,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/run/quest-broker/auth.sock',
        botSocketPath: '/run/quest-broker/bot.sock',
      },
    }),
  );
  assert.equal(badVer.status, 'invalid');
  assert.equal(badVer.reason, 'unsupported_version');

  const extraKey = loadLinuxBrokerClientConfig(
    createValidMockFs({
      configObj: {
        version: 1,
        brokerUid: 998,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/run/quest-broker/auth.sock',
        botSocketPath: '/run/quest-broker/bot.sock',
        privateKey: 'nope',
      },
    }),
  );
  assert.equal(extraKey.status, 'invalid');
  assert.equal(extraKey.reason, 'unexpected_fields');

  const syntheticSecret = ['ghp', 'syntheticTestMarker987654'].join('_');
  const secretContent = loadLinuxBrokerClientConfig(
    createValidMockFs({
      rawConfig: JSON.stringify({ version: 1, note: syntheticSecret }),
    }),
  );
  assert.equal(secretContent.status, 'invalid');
  assert.equal(secretContent.reason, 'secret_content_detected');

  const badJson = loadLinuxBrokerClientConfig(
    createValidMockFs({
      rawConfig: '{not-json',
    }),
  );
  assert.equal(badJson.status, 'invalid');
  assert.equal(badJson.reason, 'invalid_json');
});

test('client-config: real filesystem check rejects non-root config and real symlink via O_NOFOLLOW', { skip: process.platform !== 'linux' }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-client-config-test-'));
  try {
    const realFile = path.join(tmpDir, 'real.json');
    const linkFile = path.join(tmpDir, 'broker-client.json');
    fs.writeFileSync(
      realFile,
      JSON.stringify({
        version: 1,
        brokerUid: (process.getuid?.() ?? 1000) + 1,
        helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
        authSocketPath: '/run/quest-broker/auth.sock',
        botSocketPath: '/run/quest-broker/bot.sock',
      }),
      { mode: 0o644 },
    );
    fs.symlinkSync(realFile, linkFile);

    // Under default root-only policy, user-owned temp dir is immediately rejected.
    const rejectedNonRoot = loadLinuxBrokerClientConfig({
      platform: 'linux',
      configPath: realFile,
    });
    assert.equal(rejectedNonRoot.status, 'invalid');
    assert.equal(rejectedNonRoot.reason, 'untrusted_config_parent_dir');

    // Even if symlink itself is reached, O_NOFOLLOW rejects symlinked config.
    const rejectedSymlink = loadLinuxBrokerClientConfig({
      platform: 'linux',
      configPath: linkFile,
      trustedConfigOwnerUids: [0, process.getuid?.() ?? 1000],
    });
    assert.equal(rejectedSymlink.status, 'invalid');
    assert.ok(
      rejectedSymlink.reason === 'untrusted_config_parent_dir'
      || rejectedSymlink.reason === 'untrusted_config_file',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
