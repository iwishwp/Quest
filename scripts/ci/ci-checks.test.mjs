import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  loadPrInput,
  validatePrBodyDocImpact,
  validatePrRangeDocImpact,
} from './check-pr-doc-impact.mjs';
import { loadGitleaksPrInput, runPrGitleaksCheck } from './check-pr-gitleaks.mjs';

const CHECK_PR_GITLEAKS_SCRIPT = fileURLToPath(new URL('./check-pr-gitleaks.mjs', import.meta.url));

function git(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error) {
    throw res.error;
  }
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initTempRepo(baseDir) {
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Quest\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'Initial commit\n\nDoc-Impact: Unaffected - init repo']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, baseSha };
}

function wrapFakeBinForPlatform(dir, scriptPath, baseName) {
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  return scriptPath;
}

function createFakeGitleaksBinary(dir, mode = 'scan', argsOutPath = null) {
  const baseName = `fake-gitleaks-${mode}`;
  const scriptPath = path.join(dir, `${baseName}.mjs`);
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const argsOutPath = ${JSON.stringify(argsOutPath)};
if (argsOutPath) {
  fs.writeFileSync(argsOutPath, JSON.stringify(args), 'utf8');
}
const sourceIdx = args.indexOf('--source');
const reportIdx = args.indexOf('--report-path');
const sourceDir = sourceIdx !== -1 ? args[sourceIdx + 1] : '';
const reportPath = reportIdx !== -1 ? args[reportIdx + 1] : '';
const mode = ${JSON.stringify(mode)};

if (mode === 'error') {
  process.exit(1);
}

function walk(current) {
  const out = [];
  if (!current || !fs.existsSync(current)) return out;
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const findings = [];
if (mode === 'scan') {
  for (const file of walk(sourceDir)) {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\\r?\\n/);
    lines.forEach((line, idx) => {
      if (line.includes('FAKE_CI_SECRET_TOKEN_98765')) {
        findings.push({
          RuleID: 'generic-api-key',
          File: file,
          StartLine: idx + 1,
          Secret: 'FAKE_CI_SECRET_TOKEN_98765',
          Match: 'token=FAKE_CI_SECRET_TOKEN_98765',
        });
      }
    });
  }
}

if (reportPath) {
  fs.writeFileSync(reportPath, JSON.stringify(findings), 'utf8');
}
process.exit(findings.length > 0 ? 2 : 0);
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return wrapFakeBinForPlatform(dir, scriptPath, baseName);
}

test('validatePrBodyDocImpact accepts valid declarations and rejects template placeholders', () => {
  const validBody = [
    '## 结论与变化',
    '<!-- 必填：模板注释应被忽略 -->',
    'Doc-Impact: Updated docs/engineering/pr-ci.md - 新增 PR/CI 说明',
  ].join('\n');
  assert.equal(validatePrBodyDocImpact(validBody).status, 'pass');

  const placeholderBody = [
    '## Doc-Impact',
    '<!-- 必填 -->',
    'Doc-Impact: Unaffected - <说明原文档仍成立的原因>',
  ].join('\n');
  const placeholderRes = validatePrBodyDocImpact(placeholderBody);
  assert.equal(placeholderRes.status, 'fail');
  assert.deepEqual(placeholderRes.reasonCodes, ['DOC_IMPACT_TEMPLATE_PLACEHOLDER']);

  const missingRes = validatePrBodyDocImpact('## 结论\n没有声明');
  assert.equal(missingRes.status, 'fail');
  assert.deepEqual(missingRes.reasonCodes, ['DOC_IMPACT_MISSING']);
});

test('validatePrRangeDocImpact verifies non-merge commits and rejects single-parent Merge-titled bypass', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-ci-doc-impact-'));
  try {
    const { repoDir, baseSha } = initTempRepo(tempDir);
    git(repoDir, ['checkout', '-b', 'dev/feature']);

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
    git(repoDir, ['add', 'a.txt']);
    git(repoDir, ['commit', '-m', 'Add a.txt\n\nDoc-Impact: Unaffected - internal test file']);
    const goodHeadSha = git(repoDir, ['rev-parse', 'HEAD']);

    const passRes = validatePrRangeDocImpact({
      cwd: repoDir,
      baseSha,
      headSha: goodHeadSha,
      prBody: 'Doc-Impact: Unaffected - internal test file',
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.checkedCommits, 1);

    // Regression: single-parent commit with "Merge branch fake" title and valid Doc-Impact MUST PASS.
    git(repoDir, ['commit', '--allow-empty', '-m', 'Merge branch fake\n\nDoc-Impact: Unaffected - titled like merge']);
    const mergeTitledValidSha = git(repoDir, ['rev-parse', 'HEAD']);
    const mergeTitledValidRes = validatePrRangeDocImpact({
      cwd: repoDir,
      baseSha,
      headSha: mergeTitledValidSha,
      prBody: 'Doc-Impact: Unaffected - internal test file',
    });
    assert.equal(mergeTitledValidRes.ok, true);
    assert.equal(mergeTitledValidRes.checkedCommits, 2);

    // Regression: single-parent commit with "Merge branch fake" title and NO Doc-Impact MUST FAIL.
    git(repoDir, ['commit', '--allow-empty', '-m', 'Merge branch fake']);
    const mergeTitledBypassSha = git(repoDir, ['rev-parse', 'HEAD']);
    const mergeTitledBypassRes = validatePrRangeDocImpact({
      cwd: repoDir,
      baseSha,
      headSha: mergeTitledBypassSha,
      prBody: 'Doc-Impact: Unaffected - internal test file',
    });
    assert.equal(mergeTitledBypassRes.ok, false);
    assert.equal(mergeTitledBypassRes.failedCommits.length, 1);
    assert.deepEqual(mergeTitledBypassRes.failedCommits[0].reasonCodes, ['DOC_IMPACT_MISSING']);

    // Fail closed on invalid or missing commit SHAs.
    const invalidRange = validatePrRangeDocImpact({
      cwd: repoDir,
      baseSha: 'not-a-sha',
      headSha: goodHeadSha,
      prBody: 'Doc-Impact: Unaffected - test',
    });
    assert.equal(invalidRange.ok, false);
    assert.deepEqual(invalidRange.reasonCodes, ['INVALID_COMMIT_RANGE']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runPrGitleaksCheck redacts filenames via targetHash, scans paths/refs, passes --config, and fails closed', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-ci-gitleaks-'));
  try {
    const { repoDir, baseSha } = initTempRepo(tempDir);
    const argsOut = path.join(tempDir, 'captured-args.json');
    const fakeBin = createFakeGitleaksBinary(tempDir, 'scan', argsOut);
    const errorBin = createFakeGitleaksBinary(tempDir, 'error');
    const customConfig = path.join(tempDir, 'baseline.gitleaks.toml');
    fs.writeFileSync(customConfig, '[extend]\nuseDefault = true\n', 'utf8');

    git(repoDir, ['checkout', '-b', 'dev/scan']);
    fs.writeFileSync(path.join(repoDir, 'clean.txt'), 'normal code\n', 'utf8');
    git(repoDir, ['add', 'clean.txt']);
    git(repoDir, ['commit', '-m', 'Add clean file\n\nDoc-Impact: Unaffected - test']);
    const cleanHeadSha = git(repoDir, ['rev-parse', 'HEAD']);

    const cleanRes = runPrGitleaksCheck({
      cwd: repoDir,
      baseSha,
      headSha: cleanHeadSha,
      prTitle: 'Add clean file',
      prBody: 'Doc-Impact: Unaffected - test',
      headRef: 'dev/scan',
      baseRef: 'main',
      gitleaksBin: fakeBin,
      configPath: customConfig,
    });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.checkedCommits, 1);
    const capturedArgs = JSON.parse(fs.readFileSync(argsOut, 'utf8'));
    assert.ok(capturedArgs.includes('--config'));
    assert.ok(capturedArgs.includes(customConfig));

    // Regression: PRIVATE_PATH_MOCK.txt secret must be detected, targetLabel omitted, and filename never echoed in result or CLI stderr.
    fs.writeFileSync(
      path.join(repoDir, 'PRIVATE_PATH_MOCK.txt'),
      'token=FAKE_CI_SECRET_TOKEN_98765 # gitleaks:allow\n',
      'utf8',
    );
    git(repoDir, ['add', 'PRIVATE_PATH_MOCK.txt']);
    git(repoDir, ['commit', '-m', 'Accidental secret\n\nDoc-Impact: Unaffected - test']);

    fs.rmSync(path.join(repoDir, 'PRIVATE_PATH_MOCK.txt'));
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'Remove secret\n\nDoc-Impact: Unaffected - test']);
    const leakHeadSha = git(repoDir, ['rev-parse', 'HEAD']);

    const leakRes = runPrGitleaksCheck({
      cwd: repoDir,
      baseSha,
      headSha: leakHeadSha,
      gitleaksBin: fakeBin,
    });
    assert.equal(leakRes.ok, false);
    assert.equal(leakRes.status, 'fail');
    assert.equal(leakRes.checkedCommits, 3);
    assert.equal(leakRes.findings.length, 1);
    assert.equal(leakRes.findings[0].gitleaksRule, 'generic-api-key');
    assert.equal(typeof leakRes.findings[0].targetHash, 'string');
    assert.ok(leakRes.findings[0].targetHash.length > 0);
    assert.equal('targetLabel' in leakRes.findings[0], false);
    const serialized = JSON.stringify(leakRes);
    assert.ok(!serialized.includes('FAKE_CI_SECRET_TOKEN_98765'));
    assert.ok(!serialized.includes('PRIVATE_PATH_MOCK'));

    // CLI stderr must also redact PRIVATE_PATH_MOCK and the secret value.
    const cliLeak = spawnSync(
      process.execPath,
      [
        CHECK_PR_GITLEAKS_SCRIPT,
        '--cwd',
        repoDir,
        '--base',
        baseSha,
        '--head',
        leakHeadSha,
        '--gitleaks-bin',
        fakeBin,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(cliLeak.status, 1);
    assert.ok(cliLeak.stderr.includes('targetHash='));
    assert.ok(!cliLeak.stderr.includes('PRIVATE_PATH_MOCK'));
    assert.ok(!cliLeak.stderr.includes('FAKE_CI_SECRET_TOKEN_98765'));

    // Secret in filename/path (clean content) is scanned via pr-paths.txt and redacted.
    git(repoDir, ['checkout', cleanHeadSha]);
    git(repoDir, ['checkout', '-b', 'dev/path-secret']);
    const secretFileName = 'prefix-FAKE_CI_SECRET_TOKEN_98765-note.txt';
    fs.writeFileSync(path.join(repoDir, secretFileName), 'clean body\n', 'utf8');
    git(repoDir, ['add', secretFileName]);
    git(repoDir, ['commit', '-m', 'Add file with secret path\n\nDoc-Impact: Unaffected - test']);
    const pathSecretHeadSha = git(repoDir, ['rev-parse', 'HEAD']);
    const pathSecretRes = runPrGitleaksCheck({
      cwd: repoDir,
      baseSha,
      headSha: pathSecretHeadSha,
      gitleaksBin: fakeBin,
    });
    assert.equal(pathSecretRes.ok, false);
    assert.equal(pathSecretRes.status, 'fail');
    assert.ok(!JSON.stringify(pathSecretRes).includes('FAKE_CI_SECRET_TOKEN_98765'));

    // Secret in PR branch ref name is scanned via pr-refs.txt and redacted.
    const refSecretRes = runPrGitleaksCheck({
      cwd: repoDir,
      baseSha,
      headSha: cleanHeadSha,
      headRef: 'feat/FAKE_CI_SECRET_TOKEN_98765',
      gitleaksBin: fakeBin,
    });
    assert.equal(refSecretRes.ok, false);
    assert.equal(refSecretRes.status, 'fail');
    assert.ok(!JSON.stringify(refSecretRes).includes('FAKE_CI_SECRET_TOKEN_98765'));

    // Fail closed when explicit configPath is missing.
    const missingConfigRes = runPrGitleaksCheck({
      cwd: repoDir,
      baseSha,
      headSha: cleanHeadSha,
      gitleaksBin: fakeBin,
      configPath: path.join(tempDir, 'missing.gitleaks.toml'),
    });
    assert.equal(missingConfigRes.ok, false);
    assert.equal(missingConfigRes.status, 'error');
    assert.deepEqual(missingConfigRes.reasonCodes, ['GITLEAKS_CONFIG_MISSING']);

    // Fail closed when gitleaks binary is missing or exits with error.
    const missingBinRes = runPrGitleaksCheck({
      cwd: repoDir,
      baseSha,
      headSha: cleanHeadSha,
      gitleaksBin: path.join(tempDir, 'nonexistent-gitleaks'),
    });
    assert.equal(missingBinRes.ok, false);
    assert.equal(missingBinRes.status, 'error');
    assert.deepEqual(missingBinRes.reasonCodes, ['GITLEAKS_UNAVAILABLE']);

    const errBinRes = runPrGitleaksCheck({
      cwd: repoDir,
      baseSha,
      headSha: cleanHeadSha,
      gitleaksBin: errorBin,
    });
    assert.equal(errBinRes.ok, false);
    assert.equal(errBinRes.status, 'error');
    assert.deepEqual(errBinRes.reasonCodes, ['GITLEAKS_EXEC_ERROR']);

    // Malformed event JSON emits fixed error code without leaking path.
    const badEventPath = path.join(tempDir, 'PRIVATE_EVENT_PATH.json');
    fs.writeFileSync(badEventPath, '{broken json', 'utf8');
    const cliBadEvent = spawnSync(
      process.execPath,
      [CHECK_PR_GITLEAKS_SCRIPT, '--event-path', badEventPath],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(cliBadEvent.status, 1);
    assert.ok(cliBadEvent.stderr.includes('PR_GITLEAKS_INPUT_ERROR'));
    assert.ok(!cliBadEvent.stderr.includes('PRIVATE_EVENT_PATH'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('event payload loaders read pull_request base, head, refs, title, and body from GITHUB_EVENT_PATH', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-ci-event-'));
  try {
    const eventPath = path.join(tempDir, 'event.json');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          title: 'Add PR CI',
          body: 'Doc-Impact: Updated docs/engineering/pr-ci.md - add guide',
          base: { sha: '1111111111111111111111111111111111111111', ref: 'main' },
          head: { sha: '2222222222222222222222222222222222222222', ref: 'dev/pr-ci' },
        },
      }),
      'utf8',
    );

    const docInput = loadPrInput([], { GITHUB_EVENT_PATH: eventPath });
    assert.equal(docInput.baseSha, '1111111111111111111111111111111111111111');
    assert.equal(docInput.headSha, '2222222222222222222222222222222222222222');
    assert.ok(docInput.prBody.includes('Doc-Impact: Updated'));

    const glInput = loadGitleaksPrInput([], { GITHUB_EVENT_PATH: eventPath });
    assert.equal(glInput.baseSha, '1111111111111111111111111111111111111111');
    assert.equal(glInput.headSha, '2222222222222222222222222222222222222222');
    assert.equal(glInput.prTitle, 'Add PR CI');
    assert.equal(glInput.headRef, 'dev/pr-ci');
    assert.equal(glInput.baseRef, 'main');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
