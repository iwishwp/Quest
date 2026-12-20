import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_LEGACY_BASELINE,
  applyBaseline,
  checkTargets,
  scanSource,
} from './check-ui-consistency.mjs';

test('positive: allows Quest semantic color tokens and bg-brand text-white', () => {
  const sample = `
    export function Card() {
      return (
        <div className="bg-surface-card border border-divider rounded-card text-content-primary">
          <span className="text-content-secondary bg-brand-subtle text-danger bg-danger-light">
            #102 Task · https://example.com/#section
          </span>
          <button className="bg-brand text-white hover:opacity-90">新任务</button>
          <span className="bg-info text-success border-accent" />
        </div>
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/Sample.tsx');
  assert.equal(findings.length, 0);
});

test('positive: ignores color-like tokens inside single-line and block comments', () => {
  const sample = `
    // Avoid bg-gray-100 or text-red-600 or bg-[#141414]
    /*
     * Legacy example: color: '#ff0000', border-slate-200
     */
    export const label = 'text-content-primary';
  `;
  const findings = scanSource(sample, 'apps/web/src/components/Commented.tsx');
  assert.equal(findings.length, 0);
});

test('negative: flags raw Tailwind palette color classes with and without variants', () => {
  const sample = `
    export function Bad() {
      return (
        <div className="bg-gray-100 hover:bg-slate-200/80 dark:border-zinc-800">
          <span className="text-red-600">Error</span>
        </div>
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/Bad.tsx');
  assert.deepEqual(
    findings.map((f) => ({ token: f.token, kind: f.kind })),
    [
      { token: 'bg-gray-100', kind: 'raw-tailwind-palette' },
      { token: 'bg-slate-200', kind: 'raw-tailwind-palette' },
      { token: 'border-zinc-800', kind: 'raw-tailwind-palette' },
      { token: 'text-red-600', kind: 'raw-tailwind-palette' },
    ],
  );
});

test('negative: flags arbitrary color utilities and inline style color literals', () => {
  const sample = `
    export function Hardcoded() {
      return (
        <div
          className="bg-[#141414] text-[rgb(255,0,0)]"
          style={{ color: '#212529', backgroundColor: 'rgba(0, 0, 0, 0.5)' }}
        />
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/Hardcoded.tsx');
  assert.deepEqual(
    findings.map((f) => ({ token: f.token, kind: f.kind })),
    [
      { token: 'bg-[#141414]', kind: 'arbitrary-color-utility' },
      { token: 'text-[rgb(255,0,0)]', kind: 'arbitrary-color-utility' },
      { token: '#212529', kind: 'inline-style-color' },
      { token: 'rgba(0, 0, 0, 0.5)', kind: 'inline-style-color' },
    ],
  );
});

test('baseline: allows existing TaskPanel legacy occurrences but fails on any additional one', () => {
  const sample = `
    const a = <div className="text-red-600" />;
    const b = <div className="text-red-600" />;
    const c = <div className="text-red-600" />;
  `;
  const findings = scanSource(sample, 'apps/web/src/components/TaskPanel.tsx');
  assert.equal(findings.length, 3);

  const { violations, baselined } = applyBaseline(findings, DEFAULT_LEGACY_BASELINE);
  assert.equal(baselined.length, 2);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].line, 4);
});

test('repo check: current apps/web/src passes with zero violations', () => {
  const result = checkTargets(['apps/web/src']);
  assert.ok(result.scannedFiles >= 9, `expected >= 9 web files, got ${result.scannedFiles}`);
  assert.equal(result.violations.length, 0);
  assert.equal(result.baselined.length, 2);
});

test('cli: exits 0 on valid file and exits 1 on violating file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-ui-check-'));
  try {
    const goodFile = path.join(tmpDir, 'Good.tsx');
    const badFile = path.join(tmpDir, 'Bad.tsx');
    fs.writeFileSync(goodFile, 'export const Ok = () => <div className="bg-surface-bg text-content-primary" />;\n');
    fs.writeFileSync(badFile, 'export const Bad = () => <div className="bg-blue-500" />;\n');

    const goodRun = spawnSync(process.execPath, ['scripts/check-ui-consistency.mjs', goodFile], {
      encoding: 'utf8',
    });
    assert.equal(goodRun.status, 0, goodRun.stderr);
    assert.match(goodRun.stdout, /PASS/);

    const badRun = spawnSync(process.execPath, ['scripts/check-ui-consistency.mjs', badFile], {
      encoding: 'utf8',
    });
    assert.equal(badRun.status, 1);
    assert.match(badRun.stderr, /FAIL/);
    assert.match(badRun.stderr, /bg-blue-500/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
