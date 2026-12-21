import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveGitleaksBinary, resolveWatchlistPath, RULES } from './config.mjs';
import { buildDedupeKey, sanitizeReasonCode } from './logger.mjs';

function sanitizeId(value) {
  return String(value ?? 'unknown')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 64) || 'unknown';
}

export function loadWatchlist(options = {}) {
  const watchlistPath = options.watchlistPath ?? resolveWatchlistPath(options.env);
  if (!fs.existsSync(watchlistPath)) {
    return {
      ok: false,
      status: 'error',
      reasonCode: 'WATCHLIST_MISSING',
      message: 'External private watchlist is missing. Configure QUEST_GUARDS_WATCHLIST before committing or pushing.',
    };
  }

  let parsed;
  try {
    const raw = fs.readFileSync(watchlistPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      status: 'error',
      reasonCode: 'WATCHLIST_INVALID',
      message: 'External private watchlist could not be read or is not valid JSON.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.terms)) {
    return {
      ok: false,
      status: 'error',
      reasonCode: 'WATCHLIST_INVALID',
      message: 'External private watchlist must be a JSON object with a "terms" array.',
    };
  }

  if (parsed.terms.length === 0) {
    return {
      ok: false,
      status: 'error',
      reasonCode: 'WATCHLIST_EMPTY',
      message: 'External private watchlist must contain at least one term.',
    };
  }

  const compiledTerms = [];
  for (let i = 0; i < parsed.terms.length; i += 1) {
    const entry = parsed.terms[i];
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id.trim()) {
      return {
        ok: false,
        status: 'error',
        reasonCode: 'WATCHLIST_INVALID',
        message: `Watchlist entry #${i + 1} must have a non-empty string "id".`,
      };
    }

    const id = sanitizeId(entry.id);
    if (typeof entry.value === 'string' && entry.value.length > 0) {
      compiledTerms.push({
        id,
        kind: 'literal',
        value: entry.value,
        caseSensitive: Boolean(entry.caseSensitive),
      });
      continue;
    }

    if (typeof entry.pattern === 'string' && entry.pattern.length > 0) {
      const rawFlags = typeof entry.flags === 'string' ? entry.flags : '';
      const safeFlags = rawFlags.replace(/[^gimsuy]/g, '');
      try {
        const regex = new RegExp(entry.pattern, safeFlags);
        compiledTerms.push({
          id,
          kind: 'regex',
          regex,
        });
      } catch {
        return {
          ok: false,
          status: 'error',
          reasonCode: 'WATCHLIST_INVALID',
          message: `Watchlist regex failed to compile for entry #${i + 1}.`,
        };
      }
      continue;
    }

    return {
      ok: false,
      status: 'error',
      reasonCode: 'WATCHLIST_INVALID',
      message: `Watchlist entry #${i + 1} must define a non-empty "value" or "pattern".`,
    };
  }

  return {
    ok: true,
    version: typeof parsed.version === 'number' ? parsed.version : 1,
    terms: compiledTerms,
  };
}

function findLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function matchTermsAgainstText(text, terms) {
  if (!text) {
    return [];
  }
  const lowerText = text.toLowerCase();
  const matches = [];

  for (const term of terms) {
    let matchIndex = -1;
    if (term.kind === 'literal') {
      const haystack = term.caseSensitive ? text : lowerText;
      const needle = term.caseSensitive ? term.value : term.value.toLowerCase();
      matchIndex = haystack.indexOf(needle);
    } else {
      term.regex.lastIndex = 0;
      const match = term.regex.exec(text);
      if (match) {
        matchIndex = match.index;
      }
    }

    if (matchIndex !== -1) {
      matches.push({ term, matchIndex });
    }
  }

  return matches;
}

export function scanEntriesWithWatchlist(entries, options = {}) {
  const startedAt = Date.now();
  const loaded = options.watchlist ?? loadWatchlist(options);
  if (!loaded.ok) {
    return {
      rule: RULES.WATCHLIST,
      status: 'error',
      durationMs: Date.now() - startedAt,
      reasonCodes: [loaded.reasonCode],
      findings: [],
      dedupeKeys: [],
      message: loaded.message,
    };
  }

  const findings = [];
  const seenKeys = new Set();

  for (const item of entries) {
    // 1. Scan file path / name if present (B4).
    if (typeof item.targetPath === 'string' && item.targetPath.length > 0) {
      const pathMatches = matchTermsAgainstText(item.targetPath, loaded.terms);
      for (const { term } of pathMatches) {
        const pathKind = `${item.targetKind}:path`;
        const dedupeKey = buildDedupeKey(
          RULES.WATCHLIST.id,
          'WATCHLIST_PATH_MATCH',
          `${pathKind}:${item.targetLabel}:${term.id}:0`,
        );
        if (!seenKeys.has(dedupeKey)) {
          seenKeys.add(dedupeKey);
          findings.push({
            ruleId: RULES.WATCHLIST.id,
            termId: term.id,
            targetKind: pathKind,
            targetLabel: item.targetLabel,
            commitShortSha: item.commitShortSha ?? null,
            line: 0,
            reasonCode: 'WATCHLIST_PATH_MATCH',
            dedupeKey,
          });
        }
      }
    }

    // 2. Scan entry content.
    const text = Buffer.isBuffer(item.content)
      ? item.content.toString('utf8')
      : String(item.content ?? '');
    if (!text) {
      continue;
    }

    const contentMatches = matchTermsAgainstText(text, loaded.terms);
    for (const { term, matchIndex } of contentMatches) {
      const line = findLineNumber(text, matchIndex);
      const dedupeKey = buildDedupeKey(
        RULES.WATCHLIST.id,
        'WATCHLIST_MATCH',
        `${item.targetKind}:${item.targetLabel}:${term.id}:${line}`,
      );
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        findings.push({
          ruleId: RULES.WATCHLIST.id,
          termId: term.id,
          targetKind: item.targetKind,
          targetLabel: item.targetLabel,
          commitShortSha: item.commitShortSha ?? null,
          line,
          reasonCode: 'WATCHLIST_MATCH',
          dedupeKey,
        });
      }
    }
  }

  const reasonCodes = Array.from(new Set(findings.map((f) => f.reasonCode)));

  return {
    rule: RULES.WATCHLIST,
    status: findings.length > 0 ? 'fail' : 'pass',
    durationMs: Date.now() - startedAt,
    reasonCodes,
    findings,
    dedupeKeys: findings.map((f) => f.dedupeKey),
    message:
      findings.length > 0
        ? `Private watchlist matched ${findings.length} item(s). Details are redacted.`
        : 'Private watchlist scan passed.',
  };
}

export function runGitleaksOnDir(targetDir, options = {}) {
  const startedAt = Date.now();
  const binary = options.gitleaksBin ?? resolveGitleaksBinary(options.env);
  const configPath = typeof options.configPath === 'string' && options.configPath.trim()
    ? options.configPath.trim()
    : null;

  if (configPath && !fs.existsSync(configPath)) {
    return {
      rule: RULES.GITLEAKS,
      status: 'error',
      durationMs: Date.now() - startedAt,
      reasonCodes: ['GITLEAKS_CONFIG_MISSING'],
      findings: [],
      dedupeKeys: [],
      message: 'Configured Gitleaks baseline config file is missing.',
    };
  }

  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-gitleaks-report-'));
  const reportPath = path.join(reportDir, 'report.json');

  try {
    const useShell =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
    const args = [
      'detect',
      '--no-git',
      '--source',
      targetDir,
      '--no-banner',
      '--redact',
      '--ignore-gitleaks-allow',
      '--exit-code',
      '2',
      '--report-format',
      'json',
      '--report-path',
      reportPath,
    ];
    if (configPath) {
      args.push('--config', configPath);
    }

    const result = spawnSync(binary, args, {
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 60_000,
      shell: useShell,
      windowsHide: true,
    });

    if (result.error) {
      const code = result.error.code === 'ENOENT'
        ? 'GITLEAKS_UNAVAILABLE'
        : 'GITLEAKS_EXEC_ERROR';
      return {
        rule: RULES.GITLEAKS,
        status: 'error',
        durationMs: Date.now() - startedAt,
        reasonCodes: [code],
        findings: [],
        dedupeKeys: [],
        message:
          code === 'GITLEAKS_UNAVAILABLE'
            ? 'Gitleaks executable not found. Install gitleaks or set QUEST_GITLEAKS_BIN.'
            : 'Gitleaks failed to execute.',
      };
    }

    if (result.status === 0) {
      return {
        rule: RULES.GITLEAKS,
        status: 'pass',
        durationMs: Date.now() - startedAt,
        reasonCodes: [],
        findings: [],
        dedupeKeys: [],
        message: 'Gitleaks scan passed.',
      };
    }

    if (result.status === 2) {
      const findings = [];
      const seenKeys = new Set();
      if (fs.existsSync(reportPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              const gitleaksRule = sanitizeId(item?.RuleID ?? 'secret');
              const rawFile = typeof item?.File === 'string' ? item.File : 'unknown';
              const relFile = path.isAbsolute(rawFile)
                ? path.relative(targetDir, rawFile)
                : rawFile;
              const normalizedFile = relFile.split(path.sep).join('/');
              const line = Number.isInteger(item?.StartLine) ? item.StartLine : 0;
              const dedupeKey = buildDedupeKey(
                RULES.GITLEAKS.id,
                'SECRET_DETECTED',
                `${normalizedFile}:${gitleaksRule}:${line}`,
              );
              if (!seenKeys.has(dedupeKey)) {
                seenKeys.add(dedupeKey);
                findings.push({
                  ruleId: RULES.GITLEAKS.id,
                  gitleaksRule,
                  targetKind: 'gitleaks-target',
                  targetLabel: normalizedFile,
                  line,
                  reasonCode: 'SECRET_DETECTED',
                  dedupeKey,
                });
              }
            }
          }
        } catch {
          // Still block with redacted generic finding if report JSON was malformed.
        }
      }

      if (findings.length === 0) {
        const fallbackKey = buildDedupeKey(RULES.GITLEAKS.id, 'SECRET_DETECTED', 'unknown');
        findings.push({
          ruleId: RULES.GITLEAKS.id,
          gitleaksRule: 'secret',
          targetKind: 'gitleaks-target',
          targetLabel: 'redacted',
          line: 0,
          reasonCode: 'SECRET_DETECTED',
          dedupeKey: fallbackKey,
        });
      }

      return {
        rule: RULES.GITLEAKS,
        status: 'fail',
        durationMs: Date.now() - startedAt,
        reasonCodes: ['SECRET_DETECTED'],
        findings,
        dedupeKeys: findings.map((f) => f.dedupeKey),
        message: `Gitleaks detected ${findings.length} potential secret(s). Matched values are redacted.`,
      };
    }

    const reasonCode = sanitizeReasonCode(
      result.signal ? 'GITLEAKS_TIMEOUT_OR_SIGNAL' : 'GITLEAKS_EXEC_ERROR',
    );
    return {
      rule: RULES.GITLEAKS,
      status: 'error',
      durationMs: Date.now() - startedAt,
      reasonCodes: [reasonCode],
      findings: [],
      dedupeKeys: [],
      message: 'Gitleaks exited unexpectedly; operation blocked for safety.',
    };
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}
