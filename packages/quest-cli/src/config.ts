import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CliError, EXIT_CODES, type PendingRequestReceipt } from './types.js';

export const DEFAULT_QUEST_URL = 'http://127.0.0.1:4317';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const AGENT_GRANT_TOKEN_PATTERN = /^qag_[A-Za-z0-9_-]{8,}$/;

const SENSITIVE_KEY_WORDS = new Set([
  'token',
  'tokens',
  'pat',
  'pats',
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'authorization',
  'apikey',
  'credential',
  'credentials',
  'cookie',
  'cookies',
]);

const SENSITIVE_KEY_PHRASES = [
  ['api', 'key'],
  ['private', 'key'],
  ['bootstrap', 'code'],
  ['session', 'key'],
  ['session', 'id'],
  ['access', 'key'],
  ['auth', 'header'],
  ['auth', 'token'],
  ['pairing', 'token'],
  ['client', 'secret'],
];

const SENSITIVE_VALUE_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: 'bearer_token', pattern: /\bBearer\s+\S+/i },
  { code: 'basic_auth', pattern: /\bBasic\s+[A-Za-z0-9+/=]{4,}/i },
  { code: 'quest_credential', pattern: /\b(?:qag|qhs|qboot)_[A-Za-z0-9_-]{4,}\b/ },
  { code: 'provider_token', pattern: /\b(?:glpat|ghp|gho|ghs|ghu|github_pat|sk)[_-][A-Za-z0-9_-]{6,}\b/i },
  { code: 'http_url_credentials', pattern: /\bhttps?:\/\/[^@\s/]+@/i },
  { code: 'git_url_password', pattern: /\b(?:ssh|git|ftp):\/\/[^@\s/:]+:[^@\s/]*@/i },
  { code: 'private_key_pem', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

export function scrubSecrets(input: string, secrets: readonly string[] = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(https?:\/\/|ssh:\/\/|git:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@');
  out = out.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, 'Basic [REDACTED]');
  out = out.replace(/\b(?:qag|qhs|qboot)_[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]');
  out = out.replace(/\b(?:glpat|ghp|gho|ghs|ghu|github_pat|sk)[_-][A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]');
  return out;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

export function validateBaseUrl(rawUrl: string | undefined, allowedHostsEnv?: string): string {
  const candidate = (rawUrl?.trim() || DEFAULT_QUEST_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_url',
      message: `Invalid Quest Daemon URL: ${scrubSecrets(candidate)}`,
      hint: `Use a local loopback URL such as ${DEFAULT_QUEST_URL}.`,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'untrusted_url_scheme',
      message: `Unsupported URL scheme "${parsed.protocol}". Only http:// (loopback) and https:// (allowlisted remote) are allowed.`,
    });
  }

  if (parsed.username || parsed.password) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'url_embedded_credentials_forbidden',
      message: 'Quest Daemon URL must not contain embedded username or password.',
      hint: 'Pass Agent tokens via QUEST_AGENT_TOKEN, --token-file, or --token-stdin.',
    });
  }

  if (parsed.search || parsed.hash) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_url',
      message: 'Quest Daemon URL must not contain query parameters or fragments.',
    });
  }

  const host = parsed.hostname.toLowerCase();
  if (!isLoopbackHostname(host)) {
    const allowedHosts = new Set(
      (allowedHostsEnv ?? '')
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    );
    if (parsed.protocol !== 'https:' || !allowedHosts.has(host)) {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'untrusted_url',
        message: `Refusing to send Agent credentials to untrusted non-loopback host "${host}".`,
        hint: 'By default, quest only connects to local loopback URLs (127.0.0.1 / localhost / [::1]). For a trusted remote host, use https:// and explicitly list the hostname in QUEST_ALLOWED_HOSTS.',
      });
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

async function readStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    if (typeof chunk === 'string') {
      chunks.push(Buffer.from(chunk, 'utf8'));
    } else {
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function resolveAgentToken(opts: {
  tokenFile?: string;
  tokenStdin?: boolean;
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin: NodeJS.ReadableStream;
}): Promise<string> {
  if (opts.tokenFile && opts.tokenStdin) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'conflicting_token_sources',
      message: 'Cannot specify both --token-file and --token-stdin.',
    });
  }

  let token = '';
  if (opts.tokenStdin) {
    token = (await readStreamUtf8(opts.stdin)).trim();
  } else if (opts.tokenFile) {
    const resolved = path.resolve(opts.cwd, opts.tokenFile);
    try {
      token = (await readFile(resolved, 'utf8')).trim();
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_CODES.AUTH,
        code: 'token_file_unreadable',
        message: `Failed to read token file "${opts.tokenFile}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    token = (opts.env.QUEST_AGENT_TOKEN ?? '').trim();
  }

  if (!token) {
    throw new CliError({
      exitCode: EXIT_CODES.AUTH,
      code: 'missing_token',
      message: 'Missing Quest Agent Grant token.',
      hint: 'Set QUEST_AGENT_TOKEN, or pass --token-file <path> or --token-stdin. Do not pass tokens as CLI arguments.',
    });
  }

  if (/[\r\n]/.test(token)) {
    throw new CliError({
      exitCode: EXIT_CODES.AUTH,
      code: 'invalid_token_format',
      message: 'Quest Agent token must be a single-line value without newline characters.',
    });
  }

  if (token.startsWith('qhs_')) {
    throw new CliError({
      exitCode: EXIT_CODES.AUTH,
      code: 'human_session_token_forbidden',
      message: 'Quest CLI is an Agent-only entry and refuses human session tokens.',
      hint: 'Issue and provide a revocable Agent Grant token (qag_...) via QUEST_AGENT_TOKEN, --token-file, or --token-stdin.',
    });
  }

  if (token.startsWith('qboot_')) {
    throw new CliError({
      exitCode: EXIT_CODES.AUTH,
      code: 'bootstrap_code_forbidden',
      message: 'Quest CLI refuses one-time bootstrap codes.',
      hint: 'Provide a revocable Agent Grant token (qag_...) via QUEST_AGENT_TOKEN, --token-file, or --token-stdin.',
    });
  }

  if (!AGENT_GRANT_TOKEN_PATTERN.test(token)) {
    throw new CliError({
      exitCode: EXIT_CODES.AUTH,
      code: 'non_agent_grant_token_forbidden',
      message: 'Quest CLI only accepts revocable Agent Grant tokens (qag_...). Pairing tokens and other credentials are rejected.',
      hint: 'Provide a revocable Agent Grant token (qag_...) via QUEST_AGENT_TOKEN, --token-file, or --token-stdin.',
    });
  }

  return token;
}

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isSensitiveKeyName(key: string): boolean {
  const words = splitKeyWords(key);
  for (const word of words) {
    if (SENSITIVE_KEY_WORDS.has(word)) {
      return true;
    }
  }
  for (const phrase of SENSITIVE_KEY_PHRASES) {
    for (let i = 0; i <= words.length - phrase.length; i += 1) {
      let match = true;
      for (let j = 0; j < phrase.length; j += 1) {
        if (words[i + j] !== phrase[j]) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
  }
  return false;
}

function detectSensitiveStringValue(value: string): string | undefined {
  for (const rule of SENSITIVE_VALUE_PATTERNS) {
    if (rule.pattern.test(value)) {
      return rule.code;
    }
  }
  return undefined;
}

function findSensitiveInParams(
  value: unknown,
  fieldPath: string,
  depth = 0,
): { fieldPath: string; reason: string } | undefined {
  if (depth > 12 || value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    const valueReason = detectSensitiveStringValue(value);
    if (valueReason) {
      return { fieldPath, reason: valueReason };
    }
    return undefined;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findSensitiveInParams(value[i], `${fieldPath}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = fieldPath ? `${fieldPath}.${key}` : key;
    if (isSensitiveKeyName(key)) {
      return { fieldPath: nextPath, reason: 'sensitive_field_name' };
    }
    const hit = findSensitiveInParams(val, nextPath, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}

export function assertNoSensitiveParams(params: Record<string, unknown>): void {
  const hit = findSensitiveInParams(params, '');
  if (hit) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'sensitive_param_forbidden',
      message: `Refusing to send sensitive credential material in parameter "${hit.fieldPath || 'params'}" (${hit.reason}).`,
      hint: 'Remove credentials, tokens, or URL-embedded passwords from operation parameters; Quest CLI blocks sensitive values before sending.',
    });
  }
}

function isValidReceiptObject(parsed: unknown): parsed is PendingRequestReceipt {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.operationId !== 'string' || !obj.operationId.trim()) {
    return false;
  }
  if (
    obj.kind !== undefined &&
    obj.kind !== 'quest-cli-pending-receipt'
  ) {
    return false;
  }
  if (
    obj.params !== undefined &&
    (typeof obj.params !== 'object' || obj.params === null || Array.isArray(obj.params))
  ) {
    return false;
  }
  return true;
}

export async function preflightSaveRequestPath(filePath: string, cwd: string): Promise<string> {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_receipt_path',
      message: 'Option --save-request requires a non-empty file path.',
    });
  }
  const resolved = path.resolve(cwd, trimmed);

  try {
    const stat = await lstat(resolved);
    if (stat.isSymbolicLink()) {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'receipt_target_symlink_forbidden',
        message: `Refusing to write request receipt to symbolic link "${filePath}".`,
        hint: 'Choose a new regular file path or an existing Quest CLI receipt file.',
      });
    }
    if (!stat.isFile()) {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'receipt_target_not_regular_file',
        message: `Refusing to write request receipt to non-file path "${filePath}".`,
      });
    }
    let existingRaw: string;
    try {
      existingRaw = await readFile(resolved, 'utf8');
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'receipt_target_unreadable',
        message: `Existing file "${filePath}" cannot be inspected before overwriting: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    let existingParsed: unknown;
    try {
      existingParsed = JSON.parse(existingRaw);
    } catch {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'receipt_target_exists_non_receipt',
        message: `Refusing to overwrite existing non-receipt file "${filePath}".`,
        hint: 'Choose a new path for --save-request or point to an existing Quest CLI receipt file.',
      });
    }
    if (!isValidReceiptObject(existingParsed) || existingParsed.kind !== 'quest-cli-pending-receipt') {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'receipt_target_exists_non_receipt',
        message: `Refusing to overwrite existing JSON file "${filePath}" because it is not a Quest CLI request receipt.`,
        hint: 'Choose a new path for --save-request.',
      });
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'receipt_target_inaccessible',
        message: `Cannot access --save-request path "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return resolved;
}

export async function savePendingReceipt(
  filePath: string,
  receipt: PendingRequestReceipt,
  cwd: string,
): Promise<string> {
  assertNoSensitiveParams(receipt.params);
  const resolved = await preflightSaveRequestPath(filePath, cwd);
  await mkdir(path.dirname(resolved), { recursive: true });

  const fullReceipt: PendingRequestReceipt = {
    kind: 'quest-cli-pending-receipt',
    ...receipt,
  };
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  const handle = await open(resolved, flags, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(fullReceipt, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
  return resolved;
}

export async function loadPendingReceipt(
  filePath: string,
  cwd: string,
): Promise<PendingRequestReceipt> {
  const resolved = path.resolve(cwd, filePath);
  let raw: string;
  try {
    raw = await readFile(resolved, 'utf8');
  } catch (err) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'receipt_unreadable',
      message: `Failed to read request receipt "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_receipt_json',
      message: `Request receipt "${filePath}" is not valid JSON.`,
    });
  }
  if (!isValidReceiptObject(parsed)) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_receipt',
      message: `Request receipt "${filePath}" is missing version=1, operationId, or valid params.`,
    });
  }
  const obj = parsed as PendingRequestReceipt;
  const params = obj.params ?? {};
  assertNoSensitiveParams(params);
  return {
    kind: 'quest-cli-pending-receipt',
    version: 1,
    operationId: obj.operationId.trim(),
    ...(typeof obj.targetId === 'string' && obj.targetId.trim() ? { targetId: obj.targetId.trim() } : {}),
    params,
    ...(typeof obj.idempotencyKey === 'string' && obj.idempotencyKey.trim()
      ? { idempotencyKey: obj.idempotencyKey.trim() }
      : {}),
    ...(typeof obj.approvalId === 'string' && obj.approvalId.trim()
      ? { approvalId: obj.approvalId.trim() }
      : {}),
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
  };
}
