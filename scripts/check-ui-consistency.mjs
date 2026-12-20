#!/usr/bin/env node
/**
 * Lightweight static UI consistency check for Quest Web (`apps/web/src`).
 *
 * Rule: ui.semantic-color-tokens (v1.0.0)
 * Enforces semantic theme tokens (defined in apps/web/src/index.css and
 * apps/web/tailwind.config.js) instead of raw Tailwind palette colors or
 * hardcoded hex/rgb/hsl literals in TS/TSX components.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULE_ID = 'ui.semantic-color-tokens';
export const RULE_VERSION = '1.0.0';

const DEFAULT_SCAN_ROOT = 'apps/web/src';

/**
 * Known pre-existing violations explicitly baselined to avoid blocking
 * unrelated changes. Any new occurrence beyond `maxCount` fails the check.
 */
export const DEFAULT_LEGACY_BASELINE = [
  {
    file: 'apps/web/src/components/TaskPanel.tsx',
    token: 'text-red-600',
    maxCount: 2,
    reason: 'Legacy error text; migrate to text-danger when modifying this area.',
  },
];

const COLOR_UTILITY_PREFIX =
  '(?:bg|text|border|ring|outline|divide|fill|stroke|from|via|to|decoration|accent|caret|shadow)';

const TAILWIND_PALETTE_NAMES =
  '(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)';

const TAILWIND_SHADES = '(?:50|100|200|300|400|500|600|700|800|900|950)';

const RAW_TW_PALETTE_RE = new RegExp(
  `(?<![\\w-])(?:[a-z0-9-]+:)*(${COLOR_UTILITY_PREFIX}-${TAILWIND_PALETTE_NAMES}-${TAILWIND_SHADES})(?:\\/(?:\\d+|\\[[^\\]]+\\]))?(?![\\w-])`,
  'g',
);

const ARBITRARY_TW_COLOR_RE = new RegExp(
  `(?<![\\w-])(?:[a-z0-9-]+:)*(${COLOR_UTILITY_PREFIX}-\\[\\s*(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\\([^\\]]+\\))\\s*\\])`,
  'g',
);

const INLINE_STYLE_COLOR_RE =
  /\b(?:color|backgroundColor|borderColor|fill|stroke|outlineColor)\s*:\s*(['"`])\s*(#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\([^)]+\))\s*\1/g;

/**
 * Replaces JS/TS comments with spaces while preserving line breaks and string literals.
 */
export function stripCommentsPreserveLines(source) {
  let out = '';
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // String literals: single, double, or template
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }

    // Single-line comment
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < len && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function toPosixPath(filePath) {
  return filePath.split(path.sep).join('/');
}

/**
 * Checks a single TS/TSX source string and returns all raw findings (before baseline filtering).
 */
export function scanSource(source, relPath) {
  const normalizedPath = toPosixPath(relPath);
  const cleaned = stripCommentsPreserveLines(source);
  const lines = cleaned.split(/\r?\n/);
  const findings = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNum = idx + 1;

    RAW_TW_PALETTE_RE.lastIndex = 0;
    for (const match of line.matchAll(RAW_TW_PALETTE_RE)) {
      findings.push({
        ruleId: RULE_ID,
        file: normalizedPath,
        line: lineNum,
        column: (match.index ?? 0) + 1,
        token: match[1],
        kind: 'raw-tailwind-palette',
        message: `Raw Tailwind palette color "${match[1]}" bypasses Quest theme tokens; use a semantic token from apps/web/tailwind.config.js.`,
      });
    }

    ARBITRARY_TW_COLOR_RE.lastIndex = 0;
    for (const match of line.matchAll(ARBITRARY_TW_COLOR_RE)) {
      findings.push({
        ruleId: RULE_ID,
        file: normalizedPath,
        line: lineNum,
        column: (match.index ?? 0) + 1,
        token: match[1],
        kind: 'arbitrary-color-utility',
        message: `Arbitrary color utility "${match[1]}" bypasses Quest theme tokens; use a semantic token from apps/web/tailwind.config.js.`,
      });
    }

    INLINE_STYLE_COLOR_RE.lastIndex = 0;
    for (const match of line.matchAll(INLINE_STYLE_COLOR_RE)) {
      findings.push({
        ruleId: RULE_ID,
        file: normalizedPath,
        line: lineNum,
        column: (match.index ?? 0) + 1,
        token: match[2],
        kind: 'inline-style-color',
        message: `Hardcoded inline style color "${match[2]}" bypasses Quest theme tokens; use CSS variables or Tailwind semantic classes.`,
      });
    }
  }

  return findings;
}

/**
 * Applies the legacy baseline so existing untouched debt does not cause false positives,
 * while any new occurrence beyond `maxCount` is reported as a violation.
 */
export function applyBaseline(findings, baseline = DEFAULT_LEGACY_BASELINE) {
  const budget = new Map();
  for (const entry of baseline) {
    const key = `${toPosixPath(entry.file)}::${entry.token}`;
    budget.set(key, (budget.get(key) ?? 0) + entry.maxCount);
  }

  const violations = [];
  const baselined = [];

  for (const finding of findings) {
    const key = `${finding.file}::${finding.token}`;
    const remaining = budget.get(key) ?? 0;
    if (remaining > 0) {
      budget.set(key, remaining - 1);
      baselined.push(finding);
    } else {
      violations.push(finding);
    }
  }

  return { violations, baselined };
}

function collectTargetFiles(targetPath) {
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    return isCheckableFile(targetPath) ? [targetPath] : [];
  }
  const results = [];
  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTargetFiles(full));
    } else if (entry.isFile() && isCheckableFile(full)) {
      results.push(full);
    }
  }
  return results.sort();
}

function isCheckableFile(filePath) {
  const base = path.basename(filePath);
  if (base.endsWith('.d.ts') || base.endsWith('.test.ts') || base.endsWith('.test.tsx')) {
    return false;
  }
  return base.endsWith('.ts') || base.endsWith('.tsx');
}

export function checkTargets(targets, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const baseline = options.baseline ?? DEFAULT_LEGACY_BASELINE;
  const files = [];

  for (const t of targets) {
    const resolved = path.resolve(cwd, t);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Target path does not exist: ${t}`);
    }
    files.push(...collectTargetFiles(resolved));
  }

  const allFindings = [];
  for (const absFile of files) {
    const rel = toPosixPath(path.relative(cwd, absFile));
    const source = fs.readFileSync(absFile, 'utf8');
    allFindings.push(...scanSource(source, rel));
  }

  const { violations, baselined } = applyBaseline(allFindings, baseline);
  return {
    ruleId: RULE_ID,
    ruleVersion: RULE_VERSION,
    scannedFiles: files.length,
    violations,
    baselined,
  };
}

function main() {
  const args = process.argv.slice(2);
  const jsonOutput = args.includes('--json');
  const positional = args.filter((a) => !a.startsWith('--'));
  const targets = positional.length > 0 ? positional : [DEFAULT_SCAN_ROOT];

  const result = checkTargets(targets);

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.violations.length === 0) {
    console.log(
      `[check:ui] PASS (${result.ruleId}@${result.ruleVersion}): scanned ${result.scannedFiles} files, 0 violations` +
        (result.baselined.length > 0 ? ` (${result.baselined.length} legacy baselined)` : ''),
    );
  } else {
    console.error(
      `[check:ui] FAIL (${result.ruleId}@${result.ruleVersion}): ${result.violations.length} violation(s) in ${result.scannedFiles} scanned files:`,
    );
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}:${v.column}  ${v.message}`);
    }
  }

  process.exit(result.violations.length === 0 ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
