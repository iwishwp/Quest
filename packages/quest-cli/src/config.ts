import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CliError, EXIT_CODES, type PendingRequestReceipt } from './types.js';

export const DEFAULT_QUEST_URL = 'http://127.0.0.1:4317';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const SENSITIVE_KEY_PATTERN =
  /(token|pat|secret|password|passwd|authorization|apikey|api_key|credential|private[_-]?key|bootstrap[_-]?code|cookie|session[_-]?key)/i;

export function scrubSecrets(input: string, secrets: readonly string[] = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(https?:\/\/|ssh:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(?:qag|qhs|qboot)_[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]');
  out = out.replace(/\b(?:glpat|ghp|gho|ghs|sk)-[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]');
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

  return token;
}

function containsSensitiveKey(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsSensitiveKey(item, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      return key;
    }
    const hit = containsSensitiveKey(val, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}

export async function savePendingReceipt(
  filePath: string,
  receipt: PendingRequestReceipt,
  cwd: string,
): Promise<string> {
  const sensitiveKey = containsSensitiveKey(receipt.params);
  if (sensitiveKey) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'receipt_sensitive_field_forbidden',
      message: `Refusing to write request receipt containing sensitive parameter "${sensitiveKey}".`,
    });
  }
  const resolved = path.resolve(cwd, filePath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, `${JSON.stringify(receipt, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_receipt',
      message: `Request receipt "${filePath}" must be a JSON object.`,
    });
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.operationId !== 'string' || !obj.operationId.trim()) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_receipt',
      message: `Request receipt "${filePath}" is missing version=1 or operationId.`,
    });
  }
  if (obj.params !== undefined && (typeof obj.params !== 'object' || obj.params === null || Array.isArray(obj.params))) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_receipt',
      message: `Request receipt "${filePath}" has invalid params field.`,
    });
  }
  return {
    version: 1,
    operationId: obj.operationId.trim(),
    ...(typeof obj.targetId === 'string' && obj.targetId.trim() ? { targetId: obj.targetId.trim() } : {}),
    params: (obj.params as Record<string, unknown> | undefined) ?? {},
    ...(typeof obj.idempotencyKey === 'string' && obj.idempotencyKey.trim()
      ? { idempotencyKey: obj.idempotencyKey.trim() }
      : {}),
    ...(typeof obj.approvalId === 'string' && obj.approvalId.trim()
      ? { approvalId: obj.approvalId.trim() }
      : {}),
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
  };
}
