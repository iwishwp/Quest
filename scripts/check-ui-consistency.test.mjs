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

test('positive: allows Quest semantic tokens, bg-brand text-white, and CSS var styles', () => {
  const sample = `
    export function Card({ active }: { active: boolean }) {
      const dotClass = active ? 'bg-info' : 'bg-content-tertiary';
      return (
        <div
          className="bg-surface-card border border-divider rounded-card text-content-primary"
          style={{ color: 'rgb(var(--content-primary))', background: 'transparent' }}
        >
          <span className={\`text-content-secondary bg-brand-subtle text-danger bg-danger-light \${dotClass}\`}>
            #102 Task · https://example.com/#section
          </span>
          <button className="bg-brand text-white hover:opacity-90">新任务</button>
          <button className="hover:bg-brand hover:text-white">悬浮品牌态</button>
          <div className="bg-[rgb(var(--surface-panel))] text-[rgb(var(--content-primary)/0.8)]" />
          <span className="bg-info text-success border-accent" />
        </div>
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/Sample.tsx');
  assert.equal(findings.length, 0);
});

test('positive: ignores color-like class names in plain JSX prose and comments', () => {
  const sample = `
    // Avoid bg-gray-100, text-red-600, bg-black, or bg-[#141414]
    /*
     * Legacy example: background: '#ff0000', border-t-red-500
     */
    export function GuideNote() {
      return (
        <div className="text-content-secondary">
          <p>比如 bg-red-500、border-t-red-500 或 bg-black text-white 都不应出现在样式里</p>
          <p>示例 color: "#fff" 与 background: "#123456" 属于说明正文</p>
        </div>
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/GuideNote.tsx');
  assert.equal(findings.length, 0);
});

test('negative: flags bg-black, unpaired text-white, directional borders, and variant classes', () => {
  const sample = `
    export function Bad() {
      const badgeClass = 'border-t-red-500 ring-offset-white';
      return (
        <div className="bg-black text-white hover:bg-slate-200/80 dark:border-zinc-800">
          <span className={badgeClass}>Error</span>
        </div>
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/Bad.tsx');
  assert.deepEqual(
    findings.map((f) => ({ rawToken: f.rawToken, kind: f.kind })),
    [
      { rawToken: 'border-t-red-500', kind: 'raw-tailwind-palette' },
      { rawToken: 'ring-offset-white', kind: 'raw-tailwind-palette' },
      { rawToken: 'bg-black', kind: 'raw-tailwind-palette' },
      { rawToken: 'text-white', kind: 'raw-tailwind-palette' },
      { rawToken: 'hover:bg-slate-200', kind: 'raw-tailwind-palette' },
      { rawToken: 'dark:border-zinc-800', kind: 'raw-tailwind-palette' },
    ],
  );
});

test('negative: flags text-white when bg-brand is only on hover or in a mutually exclusive branch', () => {
  const sample = `
    export function MismatchedBrand({ active }: { active: boolean }) {
      return (
        <>
          <div className="hover:bg-brand text-white" />
          <div className={active ? 'bg-brand' : 'text-white'} />
        </>
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/MismatchedBrand.tsx');
  assert.deepEqual(
    findings.map((f) => ({ rawToken: f.rawToken, line: f.line })),
    [
      { rawToken: 'text-white', line: 5 },
      { rawToken: 'text-white', line: 6 },
    ],
  );
});

test('negative: flags arbitrary color utilities and inline style shorthand/color literals', () => {
  const sample = `
    export function Hardcoded() {
      return (
        <div
          className="bg-[#141414] border-t-[#abcdef] text-[rgb(255,0,0)]"
          style={{
            background: '#123456',
            border: '1px solid #cccccc',
            color: '#212529',
            backgroundColor: 'rgba(0, 0, 0, 0.5)',
          }}
        />
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/Hardcoded.tsx');
  assert.deepEqual(
    findings.map((f) => ({ rawToken: f.rawToken, kind: f.kind })),
    [
      { rawToken: 'bg-[#141414]', kind: 'arbitrary-color-utility' },
      { rawToken: 'border-t-[#abcdef]', kind: 'arbitrary-color-utility' },
      { rawToken: 'text-[rgb(255,0,0)]', kind: 'arbitrary-color-utility' },
      { rawToken: '#123456', kind: 'inline-style-color' },
      { rawToken: '#cccccc', kind: 'inline-style-color' },
      { rawToken: '#212529', kind: 'inline-style-color' },
      { rawToken: 'rgba(0, 0, 0, 0.5)', kind: 'inline-style-color' },
    ],
  );
});

test('baseline: rejects new hover:text-red-600 or unrelated text-red-600 even if legacy count drops', () => {
  const sample = `
    export function PartialFix() {
      return (
        <div>
          {controlError && <div role="alert" className="text-xs text-red-600">{controlError}</div>}
          <button className="hover:text-red-600">Danger</button>
          <button className="text-red-600">Other</button>
        </div>
      );
    }
  `;
  const findings = scanSource(sample, 'apps/web/src/components/TaskPanel.tsx');
  const { violations, baselined } = applyBaseline(findings, DEFAULT_LEGACY_BASELINE);

  assert.equal(baselined.length, 1);
  assert.deepEqual(
    violations.map((v) => v.rawToken),
    ['hover:text-red-600', 'text-red-600'],
  );
});

test('baseline: passes when one or both legacy TaskPanel alerts are fixed', () => {
  const oneFixed = `
    export function OneFixed() {
      return (
        <div>
          {controlError && <div role="alert" className="text-xs text-danger">{controlError}</div>}
          <div role="alert" className="text-xs text-red-600">err</div>
        </div>
      );
    }
  `;
  // Exact trimmed line match for the second legacy alert
  const oneFixedExact = oneFixed.replace(
    '<div role="alert" className="text-xs text-red-600">err</div>',
    '<div role="alert" className="text-xs text-red-600">\n            err\n          </div>',
  );
  const resOne = applyBaseline(
    scanSource(oneFixedExact, 'apps/web/src/components/TaskPanel.tsx'),
    DEFAULT_LEGACY_BASELINE,
  );
  assert.equal(resOne.violations.length, 0);
  assert.equal(resOne.baselined.length, 1);

  const bothFixed = `
    export function BothFixed() {
      return (
        <div>
          {controlError && <div role="alert" className="text-xs text-danger">{controlError}</div>}
          <div role="alert" className="text-xs text-danger">err</div>
        </div>
      );
    }
  `;
  const resBoth = applyBaseline(
    scanSource(bothFixed, 'apps/web/src/components/TaskPanel.tsx'),
    DEFAULT_LEGACY_BASELINE,
  );
  assert.equal(resBoth.violations.length, 0);
  assert.equal(resBoth.baselined.length, 0);
});

test('repo check: current apps/web/src passes with zero violations and does not lock legacy count', () => {
  const result = checkTargets(['apps/web/src']);
  assert.ok(result.scannedFiles > 0, 'expected at least one web file to be scanned');
  assert.equal(result.violations.length, 0);
  assert.ok(
    result.baselined.length <= DEFAULT_LEGACY_BASELINE.length,
    `expected baselined count <= ${DEFAULT_LEGACY_BASELINE.length}, got ${result.baselined.length}`,
  );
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
