import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadWatchlist, runGitleaksOnDir, scanEntriesWithWatchlist } from './scanners.mjs';

function wrapForWindows(dir, scriptPath, baseName) {
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  return scriptPath;
}

function createFakeGitleaks(dir, mode) {
  const baseName = `fake-gitleaks-${mode}`;
  const scriptPath = path.join(dir, `${baseName}.mjs`);
  const content = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const reportIdx = args.indexOf('--report-path');
const sourceIdx = args.indexOf('--source');
const reportPath = reportIdx !== -1 ? args[reportIdx + 1] : null;
const sourceDir = sourceIdx !== -1 ? args[sourceIdx + 1] : '';
const mode = ${JSON.stringify(mode)};
if (mode === 'clean') {
  if (reportPath) fs.writeFileSync(reportPath, '[]', 'utf8');
  process.exit(0);
}
if (mode === 'leak') {
  if (reportPath) {
    fs.writeFileSync(reportPath, JSON.stringify([
      {
        RuleID: 'generic-api-key',
        File: sourceDir + '/app.txt',
        StartLine: 3,
        Secret: 'FAKE_SECRET_DO_NOT_ECHO_12345',
        Match: 'token=FAKE_SECRET_DO_NOT_ECHO_12345'
      }
    ]), 'utf8');
  }
  process.exit(2);
}
process.exit(1);
`;
  fs.writeFileSync(scriptPath, content, { mode: 0o755 });
  return wrapForWindows(dir, scriptPath, baseName);
}

test('watchlist fails closed when file is missing or invalid JSON', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-watchlist-test-'));
  try {
    const missingRes = scanEntriesWithWatchlist([], {
      watchlistPath: path.join(tempDir, 'missing.json'),
    });
    assert.equal(missingRes.status, 'error');
    assert.deepEqual(missingRes.reasonCodes, ['WATCHLIST_MISSING']);

    const badJsonPath = path.join(tempDir, 'bad.json');
    fs.writeFileSync(badJsonPath, '{not json', 'utf8');
    const badRes = loadWatchlist({ watchlistPath: badJsonPath });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.reasonCode, 'WATCHLIST_INVALID');

    const badRegexPath = path.join(tempDir, 'bad-regex.json');
    fs.writeFileSync(
      badRegexPath,
      JSON.stringify({ version: 1, terms: [{ id: 'secret-host.example.invalid', pattern: '[unclosed' }] }),
      'utf8',
    );
    const badRegexRes = loadWatchlist({ watchlistPath: badRegexPath });
    assert.equal(badRegexRes.ok, false);
    assert.equal(badRegexRes.reasonCode, 'WATCHLIST_INVALID');
    assert.ok(!badRegexRes.message.includes('secret-host.example.invalid'));

    const emptyTermsPath = path.join(tempDir, 'empty-terms.json');
    fs.writeFileSync(emptyTermsPath, JSON.stringify({ version: 1, terms: [] }), 'utf8');
    const emptyRes = scanEntriesWithWatchlist([], { watchlistPath: emptyTermsPath });
    assert.equal(emptyRes.status, 'error');
    assert.deepEqual(emptyRes.reasonCodes, ['WATCHLIST_EMPTY']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('watchlist detects fictional private terms and never echoes sensitive values', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-watchlist-match-'));
  try {
    const wlPath = path.join(tempDir, 'watchlist.json');
    fs.writeFileSync(
      wlPath,
      JSON.stringify({
        version: 1,
        terms: [
          { id: 'internal-host', value: 'secret-host.example.invalid' },
          { id: 'corp-mail', pattern: '@corp\\.example\\.invalid\\b', flags: 'i' },
        ],
      }),
      'utf8',
    );

    const res = scanEntriesWithWatchlist(
      [
        {
          targetKind: 'staged-file',
          targetLabel: 'config.txt',
          content: 'line1\nendpoint = https://secret-host.example.invalid/api\nowner = dev@corp.example.invalid\n',
        },
      ],
      { watchlistPath: wlPath },
    );

    assert.equal(res.status, 'fail');
    assert.equal(res.findings.length, 2);
    assert.equal(res.findings[0].line, 2);
    assert.equal(res.findings[1].line, 3);
    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes('secret-host.example.invalid'));
    assert.ok(!serialized.includes('dev@corp.example.invalid'));

    // B4: Clean content with sensitive term in file path must still be detected.
    const pathRes = scanEntriesWithWatchlist(
      [
        {
          targetKind: 'staged-file',
          targetLabel: 'docs/secret-host.example.invalid/readme.txt',
          targetPath: 'docs/secret-host.example.invalid/readme.txt',
          content: 'completely clean content\n',
        },
      ],
      { watchlistPath: wlPath },
    );
    assert.equal(pathRes.status, 'fail');
    assert.deepEqual(pathRes.reasonCodes, ['WATCHLIST_PATH_MATCH']);
    assert.equal(pathRes.findings[0].line, 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('gitleaks runner handles pass, leak (redacted), missing binary, and execution error', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-gitleaks-test-'));
  const scanDir = path.join(tempDir, 'scan');
  fs.mkdirSync(scanDir);
  try {
    const missingRes = runGitleaksOnDir(scanDir, {
      gitleaksBin: path.join(tempDir, 'does-not-exist-gitleaks'),
    });
    assert.equal(missingRes.status, 'error');
    assert.deepEqual(missingRes.reasonCodes, ['GITLEAKS_UNAVAILABLE']);

    const cleanBin = createFakeGitleaks(tempDir, 'clean');
    const cleanRes = runGitleaksOnDir(scanDir, { gitleaksBin: cleanBin });
    assert.equal(cleanRes.status, 'pass');
    assert.equal(cleanRes.findings.length, 0);

    const leakBin = createFakeGitleaks(tempDir, 'leak');
    const leakRes = runGitleaksOnDir(scanDir, { gitleaksBin: leakBin });
    assert.equal(leakRes.status, 'fail');
    assert.equal(leakRes.findings.length, 1);
    assert.equal(leakRes.findings[0].gitleaksRule, 'generic-api-key');
    assert.equal(leakRes.findings[0].line, 3);
    const serialized = JSON.stringify(leakRes);
    assert.ok(!serialized.includes('FAKE_SECRET_DO_NOT_ECHO_12345'));

    const errBin = createFakeGitleaks(tempDir, 'error');
    const errRes = runGitleaksOnDir(scanDir, { gitleaksBin: errBin });
    assert.equal(errRes.status, 'error');
    assert.deepEqual(errRes.reasonCodes, ['GITLEAKS_EXEC_ERROR']);

    // Verify --ignore-gitleaks-allow is always passed to gitleaks.
    const argsCaptureScript = path.join(tempDir, 'capture-args-gitleaks.mjs');
    const argsOut = path.join(tempDir, 'captured-args.json');
    fs.writeFileSync(
      argsCaptureScript,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)), 'utf8');
process.exit(0);
`,
      { mode: 0o755 },
    );
    const argsCaptureBin = wrapForWindows(tempDir, argsCaptureScript, 'capture-args-gitleaks');
    const capRes = runGitleaksOnDir(scanDir, { gitleaksBin: argsCaptureBin });
    assert.equal(capRes.status, 'pass');
    const capturedArgs = JSON.parse(fs.readFileSync(argsOut, 'utf8'));
    assert.ok(capturedArgs.includes('--ignore-gitleaks-allow'));
    assert.ok(capturedArgs.includes('--redact'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
