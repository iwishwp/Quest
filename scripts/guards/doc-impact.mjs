import { RULES } from './config.mjs';
import { buildDedupeKey } from './logger.mjs';

const SCISSOR_LINE = /^# -+ >8 -+$/;
const MERGE_PREFIX = /^Merge (branch |pull request |remote-tracking branch )/i;
const DOC_IMPACT_LINE = /^\s*Doc-Impact\s*:\s*(.+?)\s*$/i;
const ENTRY_PATTERN = /^(Updated|Unaffected|Superseded)(?:\s*[:\-—]\s*|\s+)(.+)$/i;
const BARE_TYPE_PATTERN = /^(Updated|Unaffected|Superseded)\s*[:\-—]?\s*$/i;

export function stripGitComments(rawMessage) {
  const lines = String(rawMessage ?? '').replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  for (const line of lines) {
    if (SCISSOR_LINE.test(line)) {
      break;
    }
    if (line.startsWith('#')) {
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n').trim();
}

export function validateDocImpactMessage(rawMessage, options = {}) {
  const startedAt = Date.now();
  const allowMergeSkip = options.allowMergeSkip !== false;
  const message = stripGitComments(rawMessage);
  const firstLine = message.split('\n')[0]?.trim() ?? '';

  if (allowMergeSkip && MERGE_PREFIX.test(firstLine)) {
    return {
      rule: RULES.DOC_IMPACT,
      status: 'skip',
      durationMs: Date.now() - startedAt,
      reasonCodes: ['MERGE_COMMIT'],
      findings: [],
      dedupeKeys: [],
      declarations: [],
      message: 'Merge commit skipped for Doc-Impact validation.',
    };
  }

  const lines = message.split('\n');
  const matchedLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = DOC_IMPACT_LINE.exec(lines[i]);
    if (match) {
      matchedLines.push({ line: i + 1, value: match[1].trim() });
    }
  }

  if (matchedLines.length === 0) {
    const key = buildDedupeKey(RULES.DOC_IMPACT.id, 'DOC_IMPACT_MISSING', 'commit-msg');
    return {
      rule: RULES.DOC_IMPACT,
      status: 'fail',
      durationMs: Date.now() - startedAt,
      reasonCodes: ['DOC_IMPACT_MISSING'],
      findings: [{ reasonCode: 'DOC_IMPACT_MISSING', line: 0, dedupeKey: key }],
      dedupeKeys: [key],
      declarations: [],
      message:
        'Missing Doc-Impact declaration. Add at least one line: ' +
        '"Doc-Impact: Updated <doc> - <change>", "Doc-Impact: Unaffected - <reason>", or "Doc-Impact: Superseded <old> -> <new>".',
    };
  }

  const declarations = [];
  const findings = [];
  const reasonCodes = [];

  for (const entry of matchedLines) {
    const bareMatch = BARE_TYPE_PATTERN.exec(entry.value);
    if (bareMatch) {
      const kind = bareMatch[1].toLowerCase();
      const reasonCode =
        kind === 'unaffected'
          ? 'DOC_IMPACT_UNAFFECTED_NO_REASON'
          : kind === 'updated'
            ? 'DOC_IMPACT_UPDATED_NO_DETAIL'
            : 'DOC_IMPACT_SUPERSEDED_NO_DETAIL';
      const key = buildDedupeKey(RULES.DOC_IMPACT.id, reasonCode, `line:${entry.line}`);
      reasonCodes.push(reasonCode);
      findings.push({ reasonCode, line: entry.line, dedupeKey: key });
      continue;
    }

    const parsed = ENTRY_PATTERN.exec(entry.value);
    if (!parsed) {
      const reasonCode = 'DOC_IMPACT_INVALID_TYPE';
      const key = buildDedupeKey(RULES.DOC_IMPACT.id, reasonCode, `line:${entry.line}`);
      reasonCodes.push(reasonCode);
      findings.push({ reasonCode, line: entry.line, dedupeKey: key });
      continue;
    }

    const kind = parsed[1].toLowerCase();
    const detail = parsed[2].trim();
    if (detail.length < 2) {
      const reasonCode =
        kind === 'unaffected'
          ? 'DOC_IMPACT_UNAFFECTED_NO_REASON'
          : kind === 'updated'
            ? 'DOC_IMPACT_UPDATED_NO_DETAIL'
            : 'DOC_IMPACT_SUPERSEDED_NO_DETAIL';
      const key = buildDedupeKey(RULES.DOC_IMPACT.id, reasonCode, `line:${entry.line}`);
      reasonCodes.push(reasonCode);
      findings.push({ reasonCode, line: entry.line, dedupeKey: key });
      continue;
    }

    declarations.push({ kind, line: entry.line });
  }

  if (findings.length > 0) {
    return {
      rule: RULES.DOC_IMPACT,
      status: 'fail',
      durationMs: Date.now() - startedAt,
      reasonCodes: Array.from(new Set(reasonCodes)),
      findings,
      dedupeKeys: findings.map((f) => f.dedupeKey),
      declarations,
      message:
        'Invalid Doc-Impact declaration. Use Updated <doc> - <change>, Unaffected - <reason>, or Superseded <old> -> <new>.',
    };
  }

  return {
    rule: RULES.DOC_IMPACT,
    status: 'pass',
    durationMs: Date.now() - startedAt,
    reasonCodes: [],
    findings: [],
    dedupeKeys: [],
    declarations,
    message: 'Doc-Impact declaration is valid.',
  };
}
