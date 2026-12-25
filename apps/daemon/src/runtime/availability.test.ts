import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AgentRole } from '@quest/protocol';
import { probeAgentAvailability, resolveExecutable } from './availability.js';

function writeExecutableScript(dir: string, name: string, scriptBody: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, scriptBody, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

test('resolveExecutable supports POSIX PATH/X_OK and Windows PATHEXT/quoted PATH', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-avail-resolve-'));
  try {
    const posixBin = path.join(tmpDir, 'posix bin');
    fs.mkdirSync(posixBin, { recursive: true });
    // Directory with same name must not match
    fs.mkdirSync(path.join(posixBin, 'codex'));
    // Non-executable file must not match on POSIX
    const nonExec = path.join(posixBin, 'agy');
    fs.writeFileSync(nonExec, '#!/bin/sh\necho hi\n', { mode: 0o644 });
    fs.chmodSync(nonExec, 0o644);
    // Real executable
    const execPi = writeExecutableScript(posixBin, 'pi', '#!/bin/sh\necho pi\n');

    assert.equal(resolveExecutable('codex', { PATH: posixBin }, 'linux'), null);
    assert.equal(resolveExecutable('agy', { PATH: posixBin }, 'linux'), null);
    assert.equal(resolveExecutable('pi', { PATH: posixBin }, 'linux'), execPi);

    // Windows simulation: case-insensitive Path, quoted directory, PATHEXT .CMD
    const winBin = path.join(tmpDir, 'win bin');
    fs.mkdirSync(winBin, { recursive: true });
    const fakeCmd = path.join(winBin, 'codex.CMD');
    fs.writeFileSync(fakeCmd, '@echo off\r\n');
    const resolvedWin = resolveExecutable(
      'codex',
      { Path: `"${winBin}";C:\\NonExistent`, PATHEXT: '.EXE;.CMD;.BAT' },
      'win32',
    );
    assert.equal(resolvedWin, path.join(winBin, 'codex.CMD'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('probeAgentAvailability distinguishes not_found, unavailable, unverified, available, recovery, and strips Quest secrets', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-avail-probe-'));
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const envLeakLog = path.join(tmpDir, 'env-leak.txt');

  const codexRole: AgentRole = {
    id: 'role-codex',
    name: 'Codex',
    runtimeKind: 'codex',
    command: 'codex',
    args: ['app-server'],
  };
  const acpRole: AgentRole = {
    id: 'role-agy-coder',
    name: 'Antigravity',
    runtimeKind: 'acp',
    command: 'agy',
    args: ['acp', '--stdio'],
  };
  const piRole: AgentRole = {
    id: 'role-pi-reviewer',
    name: 'Pi',
    runtimeKind: 'pi-rpc',
    command: 'pi',
    args: ['--mode', 'rpc'],
  };

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}`,
    HOME: tmpDir,
    QUEST_PAIRING_TOKEN: 'SECRET_PAIRING_SHOULD_NOT_LEAK',
    QUEST_TOOL_TOKEN: 'SECRET_TOOL_SHOULD_NOT_LEAK',
    QUEST_BOOTSTRAP_CODE: 'qboot_SHOULD_NOT_LEAK',
    QUEST_HUMAN_TOKEN: 'qhs_SHOULD_NOT_LEAK',
  };

  try {
    // 1. All missing -> not_found
    const missingCodex = await probeAgentAvailability(codexRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(missingCodex.status, 'not_found');
    assert.equal(missingCodex.reasonCode, 'binary_not_found');

    // 2. Broken binary (--version exits 1) -> unavailable
    writeExecutableScript(binDir, 'codex', '#!/bin/sh\nexit 1\n');
    const brokenCodex = await probeAgentAvailability(codexRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(brokenCodex.status, 'unavailable');
    assert.equal(brokenCodex.reasonCode, 'launch_failed');

    // 3. Codex exists and --version passes, but not logged in -> unverified (never equated with available!)
    writeExecutableScript(
      binDir,
      'codex',
      `#!${process.execPath}
const fs = require('node:fs');
const leaked = Object.keys(process.env).filter((k) => k.startsWith('QUEST_'));
fs.writeFileSync(${JSON.stringify(envLeakLog)}, leaked.join(','));
if (process.argv.includes('--version')) { console.log('codex-cli 0.99.0'); process.exit(0); }
if (process.argv.includes('login') && process.argv.includes('status')) {
  console.error('Not logged in');
  process.exit(1);
}
process.exit(0);
`,
    );
    const unauthCodex = await probeAgentAvailability(codexRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(unauthCodex.status, 'unverified');
    assert.equal(unauthCodex.reasonCode, 'auth_required');
    assert.equal(unauthCodex.version, 'codex-cli 0.99.0');
    assert.equal(fs.readFileSync(envLeakLog, 'utf8'), '', 'Quest secrets must never leak to probe env');

    // 4. Codex logs in -> recovery to available
    writeExecutableScript(
      binDir,
      'codex',
      `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('codex-cli 0.99.0'); process.exit(0); }
if (process.argv.includes('login') && process.argv.includes('status')) {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
process.exit(0);
`,
    );
    const readyCodex = await probeAgentAvailability(codexRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(readyCodex.status, 'available');
    assert.equal(readyCodex.version, 'codex-cli 0.99.0');

    // 5. ACP exists, --version passes, but session/new fails with auth error -> unverified
    writeExecutableScript(
      binDir,
      'agy',
      `#!${process.execPath}
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 1.2.3'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Unauthenticated: please login' } }));
  }
});
`,
    );
    const unauthAgy = await probeAgentAvailability(acpRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(unauthAgy.status, 'unverified');
    assert.equal(unauthAgy.reasonCode, 'auth_required');

    // 6. ACP ready (session/new returns sessionId + models) -> available
    writeExecutableScript(
      binDir,
      'agy',
      `#!${process.execPath}
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 1.2.3'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp-probe-1',
        configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-pro', options: [{ value: 'gemini-pro', name: 'Gemini Pro' }] }],
      },
    }));
  }
});
`,
    );
    const readyAgy = await probeAgentAvailability(acpRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(readyAgy.status, 'available');

    // 7. Non-Pi math utility `pi` fails on `--mode rpc` -> unavailable
    writeExecutableScript(
      binDir,
      'pi',
      `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('pi (CLN 1.3.7)'); process.exit(0); }
console.error('pi: unrecognized option --mode');
process.exit(1);
`,
    );
    const mathPi = await probeAgentAvailability(piRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(mathPi.status, 'unavailable');
    assert.equal(mathPi.reasonCode, 'runtime_start_failed');

    // 8. Real Pi RPC starts and responds to get_commands, but has 0 available models -> unverified
    writeExecutableScript(
      binDir,
      'pi',
      `#!${process.execPath}
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('pi 0.5.0'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_commands') {
    console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'get_commands', success: true, data: { commands: [] } }));
  } else if (msg.type === 'get_available_models') {
    console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'get_available_models', success: true, data: { models: [] } }));
  }
});
`,
    );
    const unauthPi = await probeAgentAvailability(piRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(unauthPi.status, 'unverified');
    assert.equal(unauthPi.reasonCode, 'auth_unverified');

    // 9. Real Pi RPC with configured models -> available
    writeExecutableScript(
      binDir,
      'pi',
      `#!${process.execPath}
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('pi 0.5.0'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_commands') {
    console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'get_commands', success: true, data: { commands: [] } }));
  } else if (msg.type === 'get_available_models') {
    console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'get_available_models', success: true, data: { models: [{ id: 'anthropic/claude-sonnet' }] } }));
  }
});
`,
    );
    const readyPi = await probeAgentAvailability(piRole, { env: baseEnv, timeoutMs: 2000 });
    assert.equal(readyPi.status, 'available');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
