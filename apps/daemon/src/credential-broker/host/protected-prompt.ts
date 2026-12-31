import { spawn } from 'node:child_process';
import {
  validateVerificationUri,
  type DeviceFlowPromptPayload,
  type DeviceFlowPromptUpdate,
  type ProtectedPromptChannel,
} from '../github-user/index.js';
import { isTrustedSystemBinaryPath } from './linux-session-attestation.js';

const USER_CODE_PATTERN = /^[A-Za-z0-9-]{4,32}$/;
const DEFAULT_PROMPT_TIMEOUT_MS = 5_000;

export interface StdinHelperProtectedPromptOptions {
  readonly binaryPath: string;
  readonly allowedOwnerUids?: readonly number[];
  readonly timeoutMs?: number;
  /**
   * Optional test seam for invoking the prompt helper without spawning an external binary.
   */
  readonly deliverFrame?: (frameJson: string) => Promise<void>;
}

function validatePromptPayload(prompt: DeviceFlowPromptPayload): void {
  validateVerificationUri(prompt.verificationUri);
  if (!USER_CODE_PATTERN.test(prompt.userCode)) {
    throw new Error('protected_prompt_invalid_user_code');
  }
  if (!prompt.flowId || !prompt.sessionId || !prompt.initiatorId) {
    throw new Error('protected_prompt_invalid_context');
  }
}

function spawnProtectedPromptHelper(
  binaryPath: string,
  frameJson: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // Pass minimal sanitized env and zero secret argv; deliver JSON strictly via stdin pipe.
    const child = spawn(binaryPath, [], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        PATH: '/usr/bin:/bin',
      },
    });

    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error('protected_prompt_timeout'));
    }, timeoutMs);

    child.once('error', () => {
      finish(new Error('protected_prompt_spawn_failed'));
    });

    child.once('close', (code) => {
      if (code === 0) {
        finish();
      } else {
        finish(new Error('protected_prompt_delivery_failed'));
      }
    });

    child.stdin.once('error', () => {
      // Handled by close/error
    });
    child.stdin.write(`${frameJson.replace(/\r?\n/g, '')}\n`);
    child.stdin.end();
  });
}

/**
 * Protected prompt channel that delivers one-time GitHub Device Flow `userCode`
 * and `verificationUri` ONLY to a pre-provisioned trusted prompt binary via stdin.
 *
 * Security invariants:
 * - Never passes `userCode` or `verificationUri` via CLI arguments or environment variables.
 * - Rejects symlinks, non-executable, or group/world-writable prompt binaries.
 * - Validates `verificationUri` against `https://github.com/login/device*`.
 * - Never includes `userCode` or raw helper output in thrown errors.
 */
export function createStdinHelperProtectedPromptChannel(
  options: StdinHelperProtectedPromptOptions,
): ProtectedPromptChannel {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;

  async function sendFrame(frame: Record<string, unknown>): Promise<void> {
    const serialized = JSON.stringify(frame);
    if (options.deliverFrame) {
      await options.deliverFrame(serialized);
      return;
    }
    if (!isTrustedSystemBinaryPath(options.binaryPath, { allowedOwnerUids: options.allowedOwnerUids })) {
      throw new Error('protected_prompt_binary_untrusted');
    }
    await spawnProtectedPromptHelper(options.binaryPath, serialized, timeoutMs);
  }

  return {
    async open(prompt: DeviceFlowPromptPayload): Promise<void> {
      validatePromptPayload(prompt);
      await sendFrame({
        version: 1,
        type: 'open',
        purpose: prompt.purpose,
        sessionId: prompt.sessionId,
        initiatorId: prompt.initiatorId,
        userCode: prompt.userCode,
        verificationUri: prompt.verificationUri,
        expiresAt: prompt.expiresAt,
        intervalSeconds: prompt.intervalSeconds,
        expectedLogin: prompt.expectedLogin,
      });
    },

    async update(update: DeviceFlowPromptUpdate): Promise<void> {
      await sendFrame({
        version: 1,
        type: 'update',
        sessionId: update.sessionId,
        initiatorId: update.initiatorId,
        state: update.state,
        reason: update.reason,
        account: update.bindingRef?.humanLogin,
      });
    },
  };
}
