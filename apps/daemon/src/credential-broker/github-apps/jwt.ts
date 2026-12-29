import { sign, verify, type KeyObject } from 'node:crypto';
import { GitHubAppSecurityError } from './types.js';

const CLOCK_DRIFT_SECONDS = 60;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 540; // exp - iat <= 600s per GitHub App JWT specification

export interface SignGitHubAppJwtOptions {
  /** GitHub App Client ID (recommended) or numeric App ID string. */
  readonly issuer: string;
  readonly privateKey: KeyObject;
  readonly nowMs?: number;
  readonly ttlSeconds?: number;
}

/**
 * Internal-only GitHub App RS256 JWT signer using Node.js standard crypto.
 * Never expose a general-purpose signing endpoint to clients or Agents.
 */
export function signGitHubAppJwt(options: SignGitHubAppJwtOptions): string {
  const issuer = typeof options.issuer === 'string' ? options.issuer.trim() : '';
  if (!issuer) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '缺少有效的 GitHub App JWT iss 标识');
  }
  if (options.privateKey.type !== 'private' || options.privateKey.asymmetricKeyType !== 'rsa') {
    throw new GitHubAppSecurityError('INVALID_PEM', '签发 GitHub App JWT 需要有效 RSA 私钥');
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const requestedTtl = options.ttlSeconds ?? MAX_TTL_SECONDS;
  const ttl = Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, Math.floor(requestedTtl)));
  const iat = nowSec - CLOCK_DRIFT_SECONDS;
  const exp = nowSec + ttl;

  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iat, exp, iss: issuer }), 'utf8').toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), options.privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

export function verifyGitHubAppJwt(
  jwt: string,
  publicKey: KeyObject,
): {
  readonly valid: boolean;
  readonly header?: { readonly alg: string; readonly typ: string };
  readonly payload?: { readonly iat: number; readonly exp: number; readonly iss: string };
} {
  const parts = jwt.split('.');
  if (parts.length !== 3) return { valid: false };
  const [headerPart, payloadPart, signaturePart] = parts;
  const signingInput = `${headerPart}.${payloadPart}`;
  const sigBuf = Buffer.from(signaturePart, 'base64url');
  const ok = verify('RSA-SHA256', Buffer.from(signingInput, 'utf8'), publicKey, sigBuf);
  if (!ok) return { valid: false };

  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as {
      alg: string;
      typ: string;
    };
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
      iat: number;
      exp: number;
      iss: string;
    };
    return { valid: header.alg === 'RS256' && header.typ === 'JWT', header, payload };
  } catch {
    return { valid: false };
  }
}
