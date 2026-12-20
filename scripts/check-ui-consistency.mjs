#!/usr/bin/env node
/**
 * Lightweight static UI consistency check for Quest Web (`apps/web/src`).
 *
 * Rule: ui.semantic-color-tokens (v1.1.0)
 * Enforces semantic theme tokens (defined in apps/web/src/index.css and
 * apps/web/tailwind.config.js) instead of raw Tailwind palette/black/white
 * classes or hardcoded hex/rgb/hsl color literals in TS/TSX components.
 *
 * Scope & boundaries (zero external AST dependencies):
 * - Scans Tailwind class strings inside JSX `className` attributes (string
 *   literals and `{...}` expressions) and `*Class`/`*ClassName`/`cls`
 *   variable/property string literals. Plain JSX prose text is ignored.
 * - Scans inline `style={{ ... }}` / CSS color property string literals.
 * - Allows `text-white` only when paired with `bg-brand` in the same class
 *   expression.
 * - Does not evaluate arbitrary runtime/dynamic class builders across files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULE_ID = 'ui.semantic-color-tokens';
export const RULE_VERSION = '1.1.1';

const DEFAULT_SCAN_ROOT = 'apps/web/src';

/**
 * Narrowly scoped pre-existing violations explicitly baselined to avoid
 * blocking unrelated changes. Each entry binds to the exact legacy alert
 * context so new violations (including `hover:text-red-600` or `text-red-600`
 * on another element) are still flagged, and fixing legacy lines always passes.
 */
export const DEFAULT_LEGACY_BASELINE = [
  {
    file: 'apps/web/src/components/TaskPanel.tsx',
    rawToken: 'text-red-600',
    lineIncludes: 'controlError && <div role="alert" className="text-xs text-red-600">',
    maxCount: 1,
    reason: 'Legacy controlError alert in TaskPanel; migrate to text-danger when modifying this area.',
  },
  {
    file: 'apps/web/src/components/TaskPanel.tsx',
    rawToken: 'text-red-600',
    lineEquals: '<div role="alert" className="text-xs text-red-600">',
    maxCount: 1,
    reason: 'Legacy session error alert in TaskPanel; migrate to text-danger when modifying this area.',
  },
];

const COLOR_UTILITY_PREFIX =
  '(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|outline|divide|fill|stroke|from|via|to|decoration|accent|caret|shadow)';

const TAILWIND_PALETTE_NAMES =
  '(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)';

const TAILWIND_SHADES = '(?:50|100|200|300|400|500|600|700|800|900|950)';

const RAW_TW_PALETTE_RE = new RegExp(
  `(?<![\\w-])(((?:[a-z0-9-]+:)*)(${COLOR_UTILITY_PREFIX}-(?:${TAILWIND_PALETTE_NAMES}-${TAILWIND_SHADES}|black|white)))(?:\\/(?:\\d+|\\[[^\\]]+\\]))?(?![\\w-])`,
  'g',
);

const ARBITRARY_TW_COLOR_RE = new RegExp(
  `(?<![\\w-])((?:[a-z0-9-]+:)*(${COLOR_UTILITY_PREFIX}-\\[\\s*(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\\([^\\]]+\\))\\s*\\]))`,
  'g',
);

const BG_BRAND_TOKEN_RE = /(?<![\w-])((?:[a-z0-9-]+:)*)bg-brand(?:\/(?:\d+|\[[^\]]+\]))?(?![\w-])/g;

const INLINE_STYLE_PROP_RE =
  /\b(?:color|background|backgroundColor|border|borderTop|borderRight|borderBottom|borderLeft|borderColor|borderTopColor|borderRightColor|borderBottomColor|borderLeftColor|outline|outlineColor|fill|stroke|boxShadow|textDecorationColor|caretColor|accentColor)\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

const CSS_COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?)\([^)]+\)/g;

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

    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < len && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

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

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, column: offset - lineStarts[lineIdx] + 1 };
}

/**
 * Reads a balanced `{ ... }` block starting at `openBraceIdx`, returning the
 * index of the matching `}` (or -1 if unbalanced).
 */
function findMatchingBrace(text, openBraceIdx) {
  let depth = 0;
  let i = openBraceIdx;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '$' && text[i + 1] === '{') {
          const endExpr = findMatchingBrace(text, i + 1);
          if (endExpr === -1) return -1;
          i = endExpr + 1;
          continue;
        }
        if (text[i] === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Extracts string literal / template literal static segments from a JS expression
 * slice, preserving their exact character offset in the original source.
 */
function extractStringSegments(text, startIdx, endIdx) {
  const segments = [];
  let i = startIdx;

  while (i < endIdx) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const contentStart = i + 1;
      i += 1;
      while (i < endIdx) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === quote) break;
        i += 1;
      }
      segments.push({ text: text.slice(contentStart, i), offset: contentStart });
      i += 1;
      continue;
    }
    if (ch === '`') {
      i += 1;
      let segStart = i;
      while (i < endIdx) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '$' && text[i + 1] === '{') {
          if (i > segStart) {
            segments.push({ text: text.slice(segStart, i), offset: segStart });
          }
          const closeBrace = findMatchingBrace(text, i + 1);
          if (closeBrace === -1 || closeBrace >= endIdx) {
            return segments;
          }
          segments.push(...extractStringSegments(text, i + 2, closeBrace));
          i = closeBrace + 1;
          segStart = i;
          continue;
        }
        if (text[i] === '`') {
          if (i > segStart) {
            segments.push({ text: text.slice(segStart, i), offset: segStart });
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }

  return segments;
}

/**
 * Extracts class-bearing regions from cleaned TS/TSX source:
 * 1. JSX `className="..."`, `className='...'`, and `className={...}` attributes.
 * 2. Assignments/properties to identifiers named `cls`, `className`, `classNames`,
 *    or ending in `Class` / `Classes` / `ClassName`.
 */
function extractClassContexts(cleaned) {
  const contexts = [];
  const seenOffsets = new Set();

  // 1. JSX className attributes
  const attrRe = /\bclassName\s*=\s*/g;
  for (const m of cleaned.matchAll(attrRe)) {
    const valStart = (m.index ?? 0) + m[0].length;
    const ch = cleaned[valStart];
    if (ch === '"' || ch === "'") {
      const segs = extractStringSegments(cleaned, valStart, cleaned.length);
      if (segs.length > 0) {
        const first = segs[0];
        if (!seenOffsets.has(first.offset)) {
          seenOffsets.add(first.offset);
          contexts.push({ segments: [first] });
        }
      }
    } else if (ch === '{') {
      const closeIdx = findMatchingBrace(cleaned, valStart);
      if (closeIdx !== -1) {
        const segs = extractStringSegments(cleaned, valStart + 1, closeIdx);
        const fresh = segs.filter((s) => !seenOffsets.has(s.offset));
        for (const s of fresh) seenOffsets.add(s.offset);
        if (fresh.length > 0) contexts.push({ segments: fresh });
      }
    }
  }

  // 2. Class-named variables or object properties (e.g. dotClass, triggerClass, cls)
  const classVarRe =
    /\b(?:[A-Za-z0-9_]*(?:Class|Classes|ClassName)|cls)\s*(?:=|:)\s*/g;
  for (const m of cleaned.matchAll(classVarRe)) {
    // Skip `className=` already handled above
    if (/^className\s*=/.test(m[0])) continue;
    const valStart = (m.index ?? 0) + m[0].length;
    // Scan up to statement end (`;`, `,`, `}`, or newline when single-line)
    let endIdx = valStart;
    while (endIdx < cleaned.length) {
      const c = cleaned[endIdx];
      if (c === ';' || c === '\n') {
        // Keep scanning if multi-line expression continues via ternary/concat
        if (c === ';') break;
        const rest = cleaned.slice(endIdx + 1).trimStart();
        if (!rest.startsWith('?') && !rest.startsWith(':') && !rest.startsWith('+')) {
          break;
        }
      }
      if (c === ',' || c === '}') break;
      if (c === "'" || c === '"' || c === '`') {
        const quote = c;
        endIdx += 1;
        while (endIdx < cleaned.length) {
          if (cleaned[endIdx] === '\\') {
            endIdx += 2;
            continue;
          }
          if (cleaned[endIdx] === quote) {
            endIdx += 1;
            break;
          }
          endIdx += 1;
        }
        continue;
      }
      endIdx += 1;
    }
    const segs = extractStringSegments(cleaned, valStart, endIdx);
    const fresh = segs.filter((s) => !seenOffsets.has(s.offset));
    for (const s of fresh) seenOffsets.add(s.offset);
    if (fresh.length > 0) contexts.push({ segments: fresh });
  }

  return contexts;
}

/**
 * Extracts inline style object slices from JSX `style={...}` attributes and
 * `*Style`/`style`/`styles` object literal assignments, ignoring plain JSX prose.
 */
function extractStyleBlocks(cleaned) {
  const blocks = [];
  const seenStarts = new Set();

  const styleRe = /\b(?:style|[A-Za-z0-9_]*Style|styles)\s*=\s*\{/g;
  for (const m of cleaned.matchAll(styleRe)) {
    const braceStart = (m.index ?? 0) + m[0].length - 1;
    if (seenStarts.has(braceStart)) continue;
    const closeIdx = findMatchingBrace(cleaned, braceStart);
    if (closeIdx !== -1) {
      seenStarts.add(braceStart);
      blocks.push({ text: cleaned.slice(braceStart, closeIdx + 1), offset: braceStart });
    }
  }

  return blocks;
}

function getBgBrandVariants(segmentText) {
  const variants = new Set();
  BG_BRAND_TOKEN_RE.lastIndex = 0;
  for (const m of segmentText.matchAll(BG_BRAND_TOKEN_RE)) {
    variants.add(m[1]);
  }
  return variants;
}

/**
 * Checks a single TS/TSX source string and returns all raw findings (before baseline filtering).
 */
export function scanSource(source, relPath) {
  const normalizedPath = toPosixPath(relPath);
  const cleaned = stripCommentsPreserveLines(source);
  const rawLines = source.split(/\r?\n/);
  const lineStarts = buildLineStarts(cleaned);
  const findings = [];

  // 1. Scan Tailwind class contexts (ignores plain JSX prose text)
  const contexts = extractClassContexts(cleaned);
  for (const ctx of contexts) {
    for (const seg of ctx.segments) {
      const bgBrandVariants = getBgBrandVariants(seg.text);

      RAW_TW_PALETTE_RE.lastIndex = 0;
      for (const match of seg.text.matchAll(RAW_TW_PALETTE_RE)) {
        const rawToken = match[1];
        const variantPrefix = match[2];
        const baseToken = match[3];
        // Allow `text-white` only in the same static segment with matching `bg-brand` state
        if (
          baseToken === 'text-white' &&
          (bgBrandVariants.has('') || (variantPrefix !== '' && bgBrandVariants.has(variantPrefix)))
        ) {
          continue;
        }

        const absOffset = seg.offset + (match.index ?? 0);
        const { line, column } = offsetToLineCol(lineStarts, absOffset);
        findings.push({
          ruleId: RULE_ID,
          file: normalizedPath,
          line,
          column,
          token: baseToken,
          rawToken,
          lineText: rawLines[line - 1] ?? '',
          kind: 'raw-tailwind-palette',
          message: `Raw Tailwind color "${rawToken}" bypasses Quest theme tokens; use a semantic token from apps/web/tailwind.config.js.`,
        });
      }

      ARBITRARY_TW_COLOR_RE.lastIndex = 0;
      for (const match of seg.text.matchAll(ARBITRARY_TW_COLOR_RE)) {
        const rawToken = match[1];
        const baseToken = match[2];
        // Allow CSS variable references like bg-[rgb(var(--surface-panel))]
        if (/\bvar\s*\(--/.test(rawToken)) continue;

        const absOffset = seg.offset + (match.index ?? 0);
        const { line, column } = offsetToLineCol(lineStarts, absOffset);
        findings.push({
          ruleId: RULE_ID,
          file: normalizedPath,
          line,
          column,
          token: baseToken,
          rawToken,
          lineText: rawLines[line - 1] ?? '',
          kind: 'arbitrary-color-utility',
          message: `Arbitrary color utility "${rawToken}" bypasses Quest theme tokens; use a semantic token from apps/web/tailwind.config.js.`,
        });
      }
    }
  }

  // 2. Scan inline CSS color literals only inside style={...} / *Style={...} blocks
  const styleBlocks = extractStyleBlocks(cleaned);
  for (const block of styleBlocks) {
    INLINE_STYLE_PROP_RE.lastIndex = 0;
    for (const propMatch of block.text.matchAll(INLINE_STYLE_PROP_RE)) {
      const valStr = propMatch[2];
      const valOffset = block.offset + (propMatch.index ?? 0) + propMatch[0].indexOf(propMatch[1]) + 1;
      CSS_COLOR_LITERAL_RE.lastIndex = 0;
      for (const colorMatch of valStr.matchAll(CSS_COLOR_LITERAL_RE)) {
        if (/\bvar\s*\(--/.test(colorMatch[0])) continue;
        const absOffset = valOffset + (colorMatch.index ?? 0);
        const { line, column } = offsetToLineCol(lineStarts, absOffset);
        findings.push({
          ruleId: RULE_ID,
          file: normalizedPath,
          line,
          column,
          token: colorMatch[0],
          rawToken: colorMatch[0],
          lineText: rawLines[line - 1] ?? '',
          kind: 'inline-style-color',
          message: `Hardcoded inline style color "${colorMatch[0]}" bypasses Quest theme tokens; use CSS variables or Tailwind semantic classes.`,
        });
      }
    }
  }

  findings.sort((a, b) => a.line - b.line || a.column - b.column);
  return findings;
}

function matchesBaselineEntry(finding, entry) {
  if (toPosixPath(entry.file) !== finding.file) return false;
  if (entry.rawToken && entry.rawToken !== finding.rawToken) return false;
  if (entry.token && entry.token !== finding.token) return false;
  const trimmedLine = (finding.lineText ?? '').trim();
  if (entry.lineEquals !== undefined && trimmedLine !== entry.lineEquals) return false;
  if (entry.lineIncludes !== undefined && !trimmedLine.includes(entry.lineIncludes)) return false;
  return true;
}

/**
 * Applies the narrow legacy baseline so existing untouched debt does not cause
 * false positives, while any new or altered violation is reported and fixing
 * legacy debt always passes.
 */
export function applyBaseline(findings, baseline = DEFAULT_LEGACY_BASELINE) {
  const remainingByIndex = baseline.map((entry) => entry.maxCount ?? 1);
  const violations = [];
  const baselined = [];

  for (const finding of findings) {
    let matchedIdx = -1;
    for (let i = 0; i < baseline.length; i += 1) {
      if (remainingByIndex[i] > 0 && matchesBaselineEntry(finding, baseline[i])) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx !== -1) {
      remainingByIndex[matchedIdx] -= 1;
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
