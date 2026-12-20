import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ACTIONS, resolveLogDir, SEVERITIES, STATUSES } from './config.mjs';

const REASON_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_:-]{1,63}$/;

export function hashIdentifier(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

export function sanitizeReasonCode(code) {
  const normalized = String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  if (!normalized || !REASON_CODE_PATTERN.test(normalized)) {
    return 'UNSPECIFIED';
  }
  return normalized;
}

export function buildDedupeKey(ruleId, reasonCode, fingerprintSeed) {
  return hashIdentifier(`${ruleId}|${reasonCode}|${fingerprintSeed}`);
}

export function createChangeId() {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `chg_${stamp}_${rand}`;
}

export function getEventsFilePath(logDir) {
  return path.join(logDir, 'events.jsonl');
}

export function getStateFilePath(logDir, stateKey) {
  return path.join(logDir, 'state', `${hashIdentifier(stateKey ?? 'unknown')}.json`);
}

export function acquireActiveChangeState(stateKey, options = {}) {
  const logDir = options.logDir ?? resolveLogDir(options.env);
  const statePath = getStateFilePath(logDir, stateKey);

  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.changeId === 'string' && parsed.changeId.startsWith('chg_')) {
      return { changeId: parsed.changeId, ok: true, reasonCode: null };
    }
  } catch (err) {
    if (err && err.code && err.code !== 'ENOENT') {
      return { changeId: createChangeId(), ok: false, reasonCode: 'STATE_READ_FAILED' };
    }
    // ENOENT or corrupted JSON falls through to create a fresh state file.
  }

  const changeId = createChangeId();
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(
      statePath,
      JSON.stringify({ changeId, updatedAt: new Date().toISOString() }) + '\n',
      'utf8',
    );
    return { changeId, ok: true, reasonCode: null };
  } catch {
    return { changeId, ok: false, reasonCode: 'STATE_WRITE_FAILED' };
  }
}

export function consumeActiveChangeState(stateKey, options = {}) {
  const logDir = options.logDir ?? resolveLogDir(options.env);
  const statePath = getStateFilePath(logDir, stateKey);

  let parsedChangeId = null;
  let existed = false;

  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    existed = true;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.changeId === 'string' && parsed.changeId.startsWith('chg_')) {
      parsedChangeId = parsed.changeId;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        changeId: createChangeId(),
        linked: false,
        ok: true,
        reasonCode: 'CHANGE_STATE_MISSING',
      };
    }
    if (err && err.code) {
      return {
        changeId: createChangeId(),
        linked: false,
        ok: false,
        reasonCode: 'STATE_READ_FAILED',
      };
    }
    // Corrupted JSON; still try to remove it and report missing correlation evidence.
    existed = true;
  }

  if (existed) {
    try {
      fs.rmSync(statePath, { force: true });
    } catch {
      return {
        changeId: parsedChangeId ?? createChangeId(),
        linked: false,
        ok: false,
        reasonCode: 'STATE_CLEANUP_FAILED',
      };
    }
  }

  if (!parsedChangeId) {
    return {
      changeId: createChangeId(),
      linked: false,
      ok: true,
      reasonCode: 'CHANGE_STATE_INVALID',
    };
  }

  return {
    changeId: parsedChangeId,
    linked: true,
    ok: true,
    reasonCode: 'COMMIT_LINKED',
  };
}

export function getOrCreateActiveChangeId(stateKey, options = {}) {
  return acquireActiveChangeState(stateKey, options).changeId;
}

export function consumeActiveChangeId(stateKey, options = {}) {
  return consumeActiveChangeState(stateKey, options).changeId;
}

export function createSanitizedEvent(input) {
  const severity = SEVERITIES.includes(input.severity) ? input.severity : 'block';
  const status = STATUSES.includes(input.status) ? input.status : 'error';
  const action = ACTIONS.includes(input.action) ? input.action : 'block';

  const uniqueReasonCodes = Array.from(
    new Set((input.reasonCodes ?? []).map((code) => sanitizeReasonCode(code))),
  );
  const uniqueDedupeKeys = Array.from(
    new Set(
      (input.dedupeKeys ?? [])
        .filter((key) => typeof key === 'string' && /^[a-f0-9]{16}$/.test(key)),
    ),
  );

  const commitSha =
    typeof input.commitSha === 'string' && /^[a-f0-9]{7,40}$/i.test(input.commitSha)
      ? input.commitSha.toLowerCase()
      : null;

  return {
    schemaVersion: 1,
    timestamp: input.timestamp ?? new Date().toISOString(),
    repoId: hashIdentifier(input.repoId ?? 'unknown'),
    stage: String(input.stage ?? 'unknown').slice(0, 32),
    changeId: String(input.changeId ?? createChangeId()).slice(0, 64),
    commitSha,
    source: String(input.source ?? 'git-hook').slice(0, 32),
    ruleId: String(input.ruleId ?? 'unknown').slice(0, 64),
    ruleVersion: String(input.ruleVersion ?? '1.0.0').slice(0, 32),
    severity,
    status,
    action,
    durationMs: Math.max(0, Math.round(Number(input.durationMs) || 0)),
    reasonCodes: uniqueReasonCodes,
    findingCount: uniqueDedupeKeys.length > 0
      ? uniqueDedupeKeys.length
      : Math.max(0, Math.round(Number(input.findingCount) || 0)),
    dedupeKeys: uniqueDedupeKeys,
  };
}

export function appendGuardEvent(input, options = {}) {
  const logDir = options.logDir ?? resolveLogDir(options.env);
  const event = createSanitizedEvent(input);
  const eventsPath = getEventsFilePath(logDir);
  fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
  fs.appendFileSync(eventsPath, JSON.stringify(event) + '\n', 'utf8');
  return event;
}

export function readGuardEvents(options = {}) {
  const logDir = options.logDir ?? resolveLogDir(options.env);
  const eventsPath = getEventsFilePath(logDir);
  if (!fs.existsSync(eventsPath)) {
    return [];
  }
  const raw = fs.readFileSync(eventsPath, 'utf8');
  const events = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed lines without failing the reader.
    }
  }
  return events;
}
