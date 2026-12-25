import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExecuteOperationResponse, OperationDefinition } from '@quest/protocol';
import { QuestCliClient } from './client.js';
import {
  loadPendingReceipt,
  resolveAgentToken,
  savePendingReceipt,
  scrubSecrets,
  validateBaseUrl,
} from './config.js';
import { getCliVersion, getCommandHelp, getRootHelp } from './help.js';
import {
  CliError,
  EXIT_CODES,
  type CliErrorOutput,
  type CliPendingApprovalOutput,
  type CliRuntimeIO,
  type CliSuccessOutput,
  type ExitCode,
} from './types.js';

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'h',
  'version',
  'V',
  'token-stdin',
  'clear',
]);

const OPERATIONS_REQUIRING_IDEMPOTENCY = new Set([
  'project.bind',
  'project.clone',
  'project.remove',
  'task.create',
  'task.send_message',
  'worktree.create',
  'worktree.archive',
]);

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (arg === '--token' || arg.startsWith('--token=')) {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'insecure_token_flag',
        message: 'Passing --token on the command line is forbidden to prevent secret leakage into process lists and shell history.',
        hint: 'Set QUEST_AGENT_TOKEN, or use --token-file <path> or --token-stdin.',
      });
    }

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags.set(key, val);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags.set(key, true);
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            throw new CliError({
              exitCode: EXIT_CODES.USAGE,
              code: 'missing_flag_value',
              message: `Option --${key} requires a value.`,
            });
          }
          flags.set(key, next);
          i += 1;
        }
      }
      continue;
    }

    if (arg.startsWith('-') && arg.length > 1) {
      const shortKey = arg.slice(1);
      if (BOOLEAN_FLAGS.has(shortKey)) {
        flags.set(shortKey, true);
        continue;
      }
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unknown_option',
        message: `Unknown short option: ${arg}`,
      });
    }

    positionals.push(arg);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  if (typeof val === 'string') return val;
  return undefined;
}

function getBoolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function requireStringFlag(flags: Map<string, string | boolean>, name: string): string {
  const val = getStringFlag(flags, name)?.trim();
  if (!val) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'missing_required_option',
      message: `Missing required option: --${name}`,
    });
  }
  return val;
}

function requirePositional(positionals: string[], index: number, label: string): string {
  const val = positionals[index]?.trim();
  if (!val) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'missing_required_argument',
      message: `Missing required argument: <${label}>`,
    });
  }
  return val;
}

async function parseJsonObjectOption(
  flags: Map<string, string | boolean>,
  inlineFlag: string,
  fileFlag: string,
  cwd: string,
): Promise<Record<string, unknown> | undefined> {
  const inline = getStringFlag(flags, inlineFlag);
  const filePath = getStringFlag(flags, fileFlag);
  if (inline !== undefined && filePath !== undefined) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'conflicting_options',
      message: `Cannot specify both --${inlineFlag} and --${fileFlag}.`,
    });
  }
  let raw: string | undefined = inline;
  if (filePath !== undefined) {
    const resolved = path.resolve(cwd, filePath);
    try {
      raw = await readFile(resolved, 'utf8');
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unreadable_json_file',
        message: `Failed to read --${fileFlag} "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_json',
      message: `Invalid JSON provided to --${filePath ? fileFlag : inlineFlag}.`,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_json_object',
      message: `--${filePath ? fileFlag : inlineFlag} must be a JSON object.`,
    });
  }
  return parsed as Record<string, unknown>;
}

async function parseJsonArrayOption(
  flags: Map<string, string | boolean>,
  inlineFlag: string,
  fileFlag: string,
  cwd: string,
): Promise<unknown[]> {
  const inline = getStringFlag(flags, inlineFlag);
  const filePath = getStringFlag(flags, fileFlag);
  if (inline !== undefined && filePath !== undefined) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'conflicting_options',
      message: `Cannot specify both --${inlineFlag} and --${fileFlag}.`,
    });
  }
  let raw: string | undefined = inline;
  if (filePath !== undefined) {
    const resolved = path.resolve(cwd, filePath);
    try {
      raw = await readFile(resolved, 'utf8');
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unreadable_json_file',
        message: `Failed to read --${fileFlag} "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  if (raw === undefined) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'missing_required_option',
      message: `Provide either --${inlineFlag} <json> or --${fileFlag} <path>.`,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_json',
      message: `Invalid JSON provided to --${filePath ? fileFlag : inlineFlag}.`,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'invalid_json_array',
      message: `--${filePath ? fileFlag : inlineFlag} must be a JSON array.`,
    });
  }
  return parsed;
}

function resolveIdempotencyForMutation(opts: {
  operationId: string;
  idempotencyKey?: string;
  approvalId?: string;
  autoGenerateIfRequired: boolean;
}): string | undefined {
  const trimmedKey = opts.idempotencyKey?.trim() || undefined;
  const trimmedApproval = opts.approvalId?.trim() || undefined;
  const requiresIdem = OPERATIONS_REQUIRING_IDEMPOTENCY.has(opts.operationId);

  if (trimmedApproval && requiresIdem && !trimmedKey) {
    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'idempotency_key_required_for_resume',
      message: `--idempotency-key is required when resuming "${opts.operationId}" with --approval-id.`,
      hint: 'Reuse the exact --idempotency-key and parameters from the original pending_approval response (or use "quest resume <receiptFile>").',
    });
  }

  if (trimmedKey) return trimmedKey;
  if (opts.autoGenerateIfRequired && requiresIdem) {
    return `cli_${randomUUID()}`;
  }
  return undefined;
}

function writeJson(io: CliRuntimeIO, payload: unknown): void {
  io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function formatOperationsTable(ops: OperationDefinition[]): string {
  if (ops.length === 0) return 'No operations reported by Quest Daemon.';
  const lines = ['OPERATION                      SCOPE    MUTATES  IDEM   AGENT POLICY       DESCRIPTION'];
  for (const op of ops) {
    const id = op.id.padEnd(30);
    const scope = op.scopeKind.padEnd(8);
    const mut = (op.mutatesState ? 'yes' : 'no').padEnd(8);
    const idem = (op.requiresIdempotency ? 'yes' : 'no').padEnd(6);
    const policy = op.agentPolicy.padEnd(18);
    lines.push(`${id} ${scope} ${mut} ${idem} ${policy} ${op.description}`);
  }
  return lines.join('\n');
}

function formatOperationResultHuman(
  command: string,
  res: ExecuteOperationResponse<unknown>,
  idempotencyKey?: string,
): string {
  const lines = [
    `Operation: ${res.operationId}`,
    `Outcome:   ${res.outcome}${res.deduplicated ? ' (deduplicated)' : ''}`,
    `Audit ID:  ${res.auditId}`,
  ];
  if (idempotencyKey) {
    lines.push(`Idem Key:  ${idempotencyKey}`);
  }
  if (res.result !== undefined) {
    lines.push('');
    lines.push(JSON.stringify(res.result, null, 2));
  }
  return lines.join('\n');
}

function formatPendingApprovalHuman(out: CliPendingApprovalOutput): string {
  const lines = [
    `Approval required for operation "${out.operationId}" (not executed yet).`,
    `Approval ID:     ${out.approval.id}`,
    `Approval Status: ${out.approval.status}`,
    `Audit ID:        ${out.auditId}`,
  ];
  if (out.idempotencyKey) {
    lines.push(`Idempotency Key: ${out.idempotencyKey}`);
  }
  if (out.resume.savedRequestPath) {
    lines.push(`Saved Receipt:   ${out.resume.savedRequestPath}`);
  }
  lines.push('');
  lines.push(`Next step: ${out.resume.hint}`);
  return lines.join('\n');
}

async function emitOperationResponse(opts: {
  io: CliRuntimeIO;
  jsonMode: boolean;
  command: string;
  operationId: string;
  targetId?: string;
  params: Record<string, unknown>;
  idempotencyKey?: string;
  saveRequestPath?: string;
  response: ExecuteOperationResponse<unknown>;
}): Promise<ExitCode> {
  const { io, jsonMode, command, operationId, targetId, params, idempotencyKey, saveRequestPath, response } = opts;

  if (response.outcome === 'pending_approval' && response.approval) {
    let savedPath: string | undefined;
    if (saveRequestPath) {
      savedPath = await savePendingReceipt(
        saveRequestPath,
        {
          version: 1,
          operationId,
          ...(targetId ? { targetId } : {}),
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          approvalId: response.approval.id,
          createdAt: new Date().toISOString(),
        },
        io.cwd,
      );
    }

    const hint = savedPath
      ? `After a human approves ticket ${response.approval.id}, resume safely with: quest resume "${savedPath}" --approval-id ${response.approval.id}`
      : `After a human approves ticket ${response.approval.id}, re-run the exact same command/parameters with --approval-id ${response.approval.id}${idempotencyKey ? ` --idempotency-key ${idempotencyKey}` : ''}`;

    const pendingOut: CliPendingApprovalOutput = {
      ok: false,
      status: 'pending_approval',
      exitCode: EXIT_CODES.PENDING_APPROVAL,
      command,
      operationId,
      decision: 'require_approval',
      outcome: 'pending_approval',
      ...(response.deduplicated ? { deduplicated: true } : {}),
      auditId: response.auditId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      approval: response.approval,
      resume: {
        operationId,
        ...(targetId ? { targetId } : {}),
        params,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        approvalId: response.approval.id,
        ...(savedPath ? { savedRequestPath: savedPath } : {}),
        hint,
      },
    };

    if (jsonMode) {
      writeJson(io, pendingOut);
    } else {
      io.stdout.write(`${formatPendingApprovalHuman(pendingOut)}\n`);
    }
    return EXIT_CODES.PENDING_APPROVAL;
  }

  const successOut: CliSuccessOutput<unknown> = {
    ok: true,
    status: response.deduplicated ? 'deduplicated' : 'succeeded',
    exitCode: EXIT_CODES.OK,
    command,
    operationId: response.operationId,
    decision: response.decision,
    outcome: response.outcome,
    ...(response.deduplicated ? { deduplicated: true } : {}),
    auditId: response.auditId,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(response.approval ? { approval: response.approval } : {}),
    data: response.result ?? null,
  };

  if (jsonMode) {
    writeJson(io, successOut);
  } else {
    io.stdout.write(`${formatOperationResultHuman(command, response, idempotencyKey)}\n`);
  }
  return EXIT_CODES.OK;
}

export async function runCli(argv: string[], partialIo?: Partial<CliRuntimeIO>): Promise<ExitCode> {
  const io: CliRuntimeIO = {
    env: partialIo?.env ?? process.env,
    cwd: partialIo?.cwd ?? process.cwd(),
    stdin: partialIo?.stdin ?? process.stdin,
    stdout: partialIo?.stdout ?? process.stdout,
    stderr: partialIo?.stderr ?? process.stderr,
    fetchImpl: partialIo?.fetchImpl,
  };

  const jsonModeHint = argv.includes('--json');
  let commandLabel = 'quest';
  let activeOperationId: string | undefined;
  let activeSecrets: string[] = [];

  try {
    const parsed = parseArgv(argv);
    const { positionals, flags } = parsed;
    const jsonMode = getBoolFlag(flags, 'json');

    const rootCmd = positionals[0]?.toLowerCase();

    // Offline version
    if (getBoolFlag(flags, 'version') || getBoolFlag(flags, 'V') || rootCmd === 'version') {
      const version = getCliVersion();
      if (jsonMode) {
        const out: CliSuccessOutput<{ version: string }> = {
          ok: true,
          status: 'ok',
          exitCode: EXIT_CODES.OK,
          command: 'version',
          data: { version },
        };
        writeJson(io, out);
      } else {
        io.stdout.write(`quest ${version}\n`);
      }
      return EXIT_CODES.OK;
    }

    // Offline help
    if (
      positionals.length === 0 ||
      getBoolFlag(flags, 'help') ||
      getBoolFlag(flags, 'h') ||
      rootCmd === 'help'
    ) {
      const topic = rootCmd === 'help' ? positionals[1] : rootCmd;
      const text = getCommandHelp(topic);
      if (!text) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'unknown_help_topic',
          message: `Unknown help topic "${topic}".`,
          hint: 'Run "quest --help" to see available commands.',
        });
      }
      if (jsonMode) {
        const out: CliSuccessOutput<{ topic: string; help: string }> = {
          ok: true,
          status: 'ok',
          exitCode: EXIT_CODES.OK,
          command: 'help',
          data: { topic: topic ?? 'root', help: text },
        };
        writeJson(io, out);
      } else {
        io.stdout.write(`${text}\n`);
      }
      return EXIT_CODES.OK;
    }

    // All remaining commands require a validated URL and revocable Agent token
    const baseUrl = validateBaseUrl(
      getStringFlag(flags, 'url') ?? io.env.QUEST_URL,
      io.env.QUEST_ALLOWED_HOSTS,
    );
    const token = await resolveAgentToken({
      tokenFile: getStringFlag(flags, 'token-file'),
      tokenStdin: getBoolFlag(flags, 'token-stdin'),
      env: io.env,
      cwd: io.cwd,
      stdin: io.stdin,
    });
    activeSecrets = [token];

    const client = new QuestCliClient({
      baseUrl,
      token,
      fetchImpl: io.fetchImpl,
    });

    // ops / operations discovery
    if (rootCmd === 'ops' || rootCmd === 'operations') {
      const sub = positionals[1]?.toLowerCase() ?? 'list';
      commandLabel = `ops ${sub}`;
      const ops = await client.listOperations();

      if (sub === 'list') {
        if (jsonMode) {
          const out: CliSuccessOutput<OperationDefinition[]> = {
            ok: true,
            status: 'ok',
            exitCode: EXIT_CODES.OK,
            command: commandLabel,
            data: ops,
          };
          writeJson(io, out);
        } else {
          io.stdout.write(`${formatOperationsTable(ops)}\n`);
        }
        return EXIT_CODES.OK;
      }

      if (sub === 'show') {
        const opId = requirePositional(positionals, 2, 'operationId');
        const found = ops.find((item) => item.id === opId);
        if (!found) {
          throw new CliError({
            exitCode: EXIT_CODES.NOT_FOUND,
            code: 'unknown_operation',
            message: `Operation "${opId}" is not exposed by the connected Quest Daemon.`,
            hint: 'Run "quest ops" to list all currently supported operations.',
          });
        }
        if (jsonMode) {
          const out: CliSuccessOutput<OperationDefinition> = {
            ok: true,
            status: 'ok',
            exitCode: EXIT_CODES.OK,
            command: commandLabel,
            operationId: found.id,
            data: found,
          };
          writeJson(io, out);
        } else {
          io.stdout.write(`${JSON.stringify(found, null, 2)}\n`);
        }
        return EXIT_CODES.OK;
      }

      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unknown_subcommand',
        message: `Unknown "ops" subcommand "${sub}".`,
        hint: 'Use "quest ops list" or "quest ops show <operationId>".',
      });
    }

    // resume <receiptFile> [--approval-id <id>]
    if (rootCmd === 'resume') {
      commandLabel = 'resume';
      const receiptPath = requirePositional(positionals, 1, 'receiptFile');
      const receipt = await loadPendingReceipt(receiptPath, io.cwd);
      const approvalId = getStringFlag(flags, 'approval-id')?.trim() || receipt.approvalId;
      if (!approvalId) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'missing_approval_id',
          message: 'No approvalId found in receipt or --approval-id flag.',
          hint: 'Pass --approval-id <id> from the approved ticket.',
        });
      }
      activeOperationId = receipt.operationId;
      const response = await client.executeOperation({
        operationId: receipt.operationId,
        ...(receipt.targetId ? { targetId: receipt.targetId } : {}),
        params: receipt.params,
        ...(receipt.idempotencyKey ? { idempotencyKey: receipt.idempotencyKey } : {}),
        approvalId,
      });
      return await emitOperationResponse({
        io,
        jsonMode,
        command: commandLabel,
        operationId: receipt.operationId,
        targetId: receipt.targetId,
        params: receipt.params,
        idempotencyKey: receipt.idempotencyKey,
        response,
      });
    }

    // Generic exec / op
    if (rootCmd === 'exec' || rootCmd === 'op') {
      const operationId = requirePositional(positionals, 1, 'operationId');
      commandLabel = `exec ${operationId}`;
      activeOperationId = operationId;
      const targetId = getStringFlag(flags, 'target')?.trim() || undefined;
      const params = (await parseJsonObjectOption(flags, 'params', 'params-file', io.cwd)) ?? {};
      const approvalId = getStringFlag(flags, 'approval-id')?.trim() || undefined;
      const idempotencyKey = resolveIdempotencyForMutation({
        operationId,
        idempotencyKey: getStringFlag(flags, 'idempotency-key'),
        approvalId,
        autoGenerateIfRequired: true,
      });
      const response = await client.executeOperation({
        operationId,
        ...(targetId ? { targetId } : {}),
        params,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(approvalId ? { approvalId } : {}),
      });
      return await emitOperationResponse({
        io,
        jsonMode,
        command: commandLabel,
        operationId,
        targetId,
        params,
        idempotencyKey,
        saveRequestPath: getStringFlag(flags, 'save-request'),
        response,
      });
    }

    // project <subcommand>
    if (rootCmd === 'project') {
      const sub = positionals[1]?.toLowerCase();
      if (!sub) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'missing_subcommand',
          message: 'Missing project subcommand.',
          hint: 'Run "quest project --help" to see available project subcommands.',
        });
      }
      commandLabel = `project ${sub}`;

      if (sub === 'list') {
        activeOperationId = 'project.list';
        const response = await client.executeOperation({ operationId: 'project.list' });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'project.list',
          params: {},
          response,
        });
      }

      if (sub === 'read') {
        activeOperationId = 'project.read';
        const projectId = requirePositional(positionals, 2, 'projectId');
        const response = await client.executeOperation({
          operationId: 'project.read',
          targetId: projectId,
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'project.read',
          targetId: projectId,
          params: {},
          response,
        });
      }

      if (sub === 'bind') {
        activeOperationId = 'project.bind';
        const rawPath = requireStringFlag(flags, 'path');
        const rootPath = path.resolve(io.cwd, rawPath);
        const name = getStringFlag(flags, 'name')?.trim();
        const params: Record<string, unknown> = { rootPath, ...(name ? { name } : {}) };
        const approvalId = getStringFlag(flags, 'approval-id')?.trim() || undefined;
        const idempotencyKey = resolveIdempotencyForMutation({
          operationId: 'project.bind',
          idempotencyKey: getStringFlag(flags, 'idempotency-key'),
          approvalId,
          autoGenerateIfRequired: true,
        });
        const response = await client.executeOperation({
          operationId: 'project.bind',
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'project.bind',
          params,
          idempotencyKey,
          saveRequestPath: getStringFlag(flags, 'save-request'),
          response,
        });
      }

      if (sub === 'clone') {
        activeOperationId = 'project.clone';
        const remoteUrl = (getStringFlag(flags, 'remote') ?? getStringFlag(flags, 'repo-url'))?.trim();
        if (!remoteUrl) {
          throw new CliError({
            exitCode: EXIT_CODES.USAGE,
            code: 'missing_required_option',
            message: 'Missing required option: --remote <gitUrl>',
          });
        }
        const rawTarget = requireStringFlag(flags, 'path');
        const targetPath = path.resolve(io.cwd, rawTarget);
        const name = getStringFlag(flags, 'name')?.trim();
        const params: Record<string, unknown> = {
          remoteUrl,
          targetPath,
          ...(name ? { name } : {}),
        };
        const approvalId = getStringFlag(flags, 'approval-id')?.trim() || undefined;
        const idempotencyKey = resolveIdempotencyForMutation({
          operationId: 'project.clone',
          idempotencyKey: getStringFlag(flags, 'idempotency-key'),
          approvalId,
          autoGenerateIfRequired: true,
        });
        const response = await client.executeOperation({
          operationId: 'project.clone',
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'project.clone',
          params,
          idempotencyKey,
          saveRequestPath: getStringFlag(flags, 'save-request'),
          response,
        });
      }

      if (sub === 'rename') {
        activeOperationId = 'project.rename';
        const projectId = requirePositional(positionals, 2, 'projectId');
        const name = requireStringFlag(flags, 'name');
        const params: Record<string, unknown> = { name };
        const idempotencyKey = getStringFlag(flags, 'idempotency-key')?.trim() || undefined;
        const response = await client.executeOperation({
          operationId: 'project.rename',
          targetId: projectId,
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'project.rename',
          targetId: projectId,
          params,
          idempotencyKey,
          response,
        });
      }

      if (sub === 'remove') {
        activeOperationId = 'project.remove';
        const projectId = requirePositional(positionals, 2, 'projectId');
        const approvalId = getStringFlag(flags, 'approval-id')?.trim() || undefined;
        const idempotencyKey = resolveIdempotencyForMutation({
          operationId: 'project.remove',
          idempotencyKey: getStringFlag(flags, 'idempotency-key'),
          approvalId,
          autoGenerateIfRequired: true,
        });
        const response = await client.executeOperation({
          operationId: 'project.remove',
          targetId: projectId,
          params: {},
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'project.remove',
          targetId: projectId,
          params: {},
          idempotencyKey,
          saveRequestPath: getStringFlag(flags, 'save-request'),
          response,
        });
      }

      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unknown_subcommand',
        message: `Unknown "project" subcommand "${sub}".`,
        hint: 'Run "quest project --help" to see available subcommands.',
      });
    }

    // task <subcommand>
    if (rootCmd === 'task') {
      const sub = positionals[1]?.toLowerCase();
      if (!sub) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'missing_subcommand',
          message: 'Missing task subcommand.',
          hint: 'Run "quest task --help" to see available task subcommands.',
        });
      }
      commandLabel = `task ${sub}`;

      if (sub === 'list') {
        activeOperationId = 'task.list';
        const extraParams = (await parseJsonObjectOption(flags, 'params', 'params-file', io.cwd)) ?? {};
        const projectId = getStringFlag(flags, 'project')?.trim();
        const status = getStringFlag(flags, 'status')?.trim();
        const params: Record<string, unknown> = {
          ...extraParams,
          ...(projectId ? { projectId } : {}),
          ...(status ? { status } : {}),
        };
        const response = await client.executeOperation({
          operationId: 'task.list',
          params,
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'task.list',
          params,
          response,
        });
      }

      if (sub === 'context' || sub === 'read') {
        activeOperationId = 'task.read_context';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const response = await client.executeOperation({
          operationId: 'task.read_context',
          targetId: taskId,
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'task.read_context',
          targetId: taskId,
          params: {},
          response,
        });
      }

      if (sub === 'steps') {
        activeOperationId = 'task.read_steps';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const stepId = getStringFlag(flags, 'step-id')?.trim();
        const query = getStringFlag(flags, 'query')?.trim();
        const params: Record<string, unknown> = {
          ...(stepId ? { stepId } : {}),
          ...(query ? { query } : {}),
        };
        const response = await client.executeOperation({
          operationId: 'task.read_steps',
          targetId: taskId,
          params,
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'task.read_steps',
          targetId: taskId,
          params,
          response,
        });
      }

      if (sub === 'status') {
        activeOperationId = 'task.update_status';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const status = (getStringFlag(flags, 'status') ?? positionals[3])?.trim();
        if (!status) {
          throw new CliError({
            exitCode: EXIT_CODES.USAGE,
            code: 'missing_required_option',
            message: 'Missing status value. Pass --status <todo|in_progress|waiting_human|done>.',
          });
        }
        const params: Record<string, unknown> = { status };
        const idempotencyKey = getStringFlag(flags, 'idempotency-key')?.trim() || undefined;
        const response = await client.executeOperation({
          operationId: 'task.update_status',
          targetId: taskId,
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'task.update_status',
          targetId: taskId,
          params,
          idempotencyKey,
          response,
        });
      }

      if (sub === 'update-steps') {
        activeOperationId = 'task.update_steps';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const steps = await parseJsonArrayOption(flags, 'steps', 'steps-file', io.cwd);
        const params: Record<string, unknown> = { steps };
        const idempotencyKey = getStringFlag(flags, 'idempotency-key')?.trim() || undefined;
        const response = await client.executeOperation({
          operationId: 'task.update_steps',
          targetId: taskId,
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'task.update_steps',
          targetId: taskId,
          params,
          idempotencyKey,
          response,
        });
      }

      if (sub === 'assign-project') {
        activeOperationId = 'task.assign_project';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const clear = getBoolFlag(flags, 'clear');
        const rawProj = getStringFlag(flags, 'project')?.trim();
        if (!clear && !rawProj) {
          throw new CliError({
            exitCode: EXIT_CODES.USAGE,
            code: 'missing_required_option',
            message: 'Pass --project <projectId> or --clear to detach the project.',
          });
        }
        const projectId = clear || rawProj === 'none' || rawProj === 'null' ? null : rawProj;
        const params: Record<string, unknown> = { projectId };
        const idempotencyKey = getStringFlag(flags, 'idempotency-key')?.trim() || undefined;
        const response = await client.executeOperation({
          operationId: 'task.assign_project',
          targetId: taskId,
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'task.assign_project',
          targetId: taskId,
          params,
          idempotencyKey,
          response,
        });
      }

      if (sub === 'create') {
        activeOperationId = 'task.create';
        const extraParams = (await parseJsonObjectOption(flags, 'params', 'params-file', io.cwd)) ?? {};
        const title = getStringFlag(flags, 'title')?.trim() ?? (typeof extraParams.title === 'string' ? extraParams.title : '');
        const description =
          getStringFlag(flags, 'description')?.trim() ??
          (typeof extraParams.description === 'string' ? extraParams.description : '');
        if (!title) {
          throw new CliError({
            exitCode: EXIT_CODES.USAGE,
            code: 'missing_required_option',
            message: 'Missing required option: --title <title>',
          });
        }
        const projectId = getStringFlag(flags, 'project')?.trim();
        const rawCwd = getStringFlag(flags, 'cwd')?.trim();
        const roleId = getStringFlag(flags, 'role')?.trim();
        const rawTags = getStringFlag(flags, 'tags')?.trim();
        const tags = rawTags
          ? rawTags
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined;
        const params: Record<string, unknown> = {
          ...extraParams,
          title,
          description,
          ...(projectId ? { projectId } : {}),
          ...(rawCwd ? { cwd: path.resolve(io.cwd, rawCwd) } : {}),
          ...(roleId ? { roleId } : {}),
          ...(tags ? { tags } : {}),
        };
        const approvalId = getStringFlag(flags, 'approval-id')?.trim() || undefined;
        const idempotencyKey = resolveIdempotencyForMutation({
          operationId: 'task.create',
          idempotencyKey: getStringFlag(flags, 'idempotency-key'),
          approvalId,
          autoGenerateIfRequired: true,
        });
        const response = await client.executeOperation({
          operationId: 'task.create',
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'task.create',
          params,
          idempotencyKey,
          saveRequestPath: getStringFlag(flags, 'save-request'),
          response,
        });
      }

      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unknown_subcommand',
        message: `Unknown "task" subcommand "${sub}".`,
        hint: 'Run "quest task --help" to see available subcommands.',
      });
    }

    // worktree <subcommand> (forward-compatible)
    if (rootCmd === 'worktree') {
      const sub = positionals[1]?.toLowerCase();
      if (!sub) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'missing_subcommand',
          message: 'Missing worktree subcommand.',
          hint: 'Run "quest worktree --help" to see available worktree subcommands.',
        });
      }
      commandLabel = `worktree ${sub}`;

      if (sub === 'read') {
        activeOperationId = 'worktree.read';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const response = await client.executeOperation({
          operationId: 'worktree.read',
          targetId: taskId,
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'worktree.read',
          targetId: taskId,
          params: {},
          response,
        });
      }

      if (sub === 'create') {
        activeOperationId = 'worktree.create';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const rawRepo = getStringFlag(flags, 'repo')?.trim();
        const branch = getStringFlag(flags, 'branch')?.trim();
        const baseRef = getStringFlag(flags, 'base')?.trim();
        const params: Record<string, unknown> = {
          ...(rawRepo ? { repoPath: path.resolve(io.cwd, rawRepo) } : {}),
          ...(branch ? { branch } : {}),
          ...(baseRef ? { baseRef } : {}),
        };
        const approvalId = getStringFlag(flags, 'approval-id')?.trim() || undefined;
        const idempotencyKey = resolveIdempotencyForMutation({
          operationId: 'worktree.create',
          idempotencyKey: getStringFlag(flags, 'idempotency-key'),
          approvalId,
          autoGenerateIfRequired: true,
        });
        const response = await client.executeOperation({
          operationId: 'worktree.create',
          targetId: taskId,
          params,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'worktree.create',
          targetId: taskId,
          params,
          idempotencyKey,
          saveRequestPath: getStringFlag(flags, 'save-request'),
          response,
        });
      }

      if (sub === 'archive') {
        activeOperationId = 'worktree.archive';
        const taskId = requirePositional(positionals, 2, 'taskId');
        const approvalId = getStringFlag(flags, 'approval-id')?.trim() || undefined;
        const idempotencyKey = resolveIdempotencyForMutation({
          operationId: 'worktree.archive',
          idempotencyKey: getStringFlag(flags, 'idempotency-key'),
          approvalId,
          autoGenerateIfRequired: true,
        });
        const response = await client.executeOperation({
          operationId: 'worktree.archive',
          targetId: taskId,
          params: {},
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'worktree.archive',
          targetId: taskId,
          params: {},
          idempotencyKey,
          saveRequestPath: getStringFlag(flags, 'save-request'),
          response,
        });
      }

      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unknown_subcommand',
        message: `Unknown "worktree" subcommand "${sub}".`,
        hint: 'Run "quest worktree --help" to see available subcommands.',
      });
    }

    // agent <subcommand>
    if (rootCmd === 'agent') {
      const sub = positionals[1]?.toLowerCase();
      if (!sub) {
        throw new CliError({
          exitCode: EXIT_CODES.USAGE,
          code: 'missing_subcommand',
          message: 'Missing agent subcommand.',
          hint: 'Run "quest agent --help" to see available agent subcommands.',
        });
      }
      commandLabel = `agent ${sub}`;
      const roleId = getStringFlag(flags, 'role')?.trim();
      const params: Record<string, unknown> = roleId ? { roleId } : {};

      if (sub === 'availability') {
        activeOperationId = 'agent.list_availability';
        const response = await client.executeOperation({
          operationId: 'agent.list_availability',
          params,
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'agent.list_availability',
          params,
          response,
        });
      }

      if (sub === 'recheck') {
        activeOperationId = 'agent.recheck_availability';
        const response = await client.executeOperation({
          operationId: 'agent.recheck_availability',
          params,
        });
        return await emitOperationResponse({
          io,
          jsonMode,
          command: commandLabel,
          operationId: 'agent.recheck_availability',
          params,
          response,
        });
      }

      throw new CliError({
        exitCode: EXIT_CODES.USAGE,
        code: 'unknown_subcommand',
        message: `Unknown "agent" subcommand "${sub}".`,
        hint: 'Use "quest agent availability" or "quest agent recheck".',
      });
    }

    throw new CliError({
      exitCode: EXIT_CODES.USAGE,
      code: 'unknown_command',
      message: `Unknown command "${positionals[0]}".`,
      hint: `Run "quest --help" to see available commands.\n\n${getRootHelp().split('\n')[0]}`,
    });
  } catch (err) {
    const cliErr =
      err instanceof CliError
        ? err
        : new CliError({
            exitCode: EXIT_CODES.ERROR,
            code: 'unexpected_error',
            message: scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets),
          });

    const cleanMessage = scrubSecrets(cliErr.message, activeSecrets);
    const cleanHint = cliErr.hint ? scrubSecrets(cliErr.hint, activeSecrets) : undefined;

    if (jsonModeHint) {
      const errOut: CliErrorOutput = {
        ok: false,
        status: 'error',
        exitCode: cliErr.exitCode,
        command: commandLabel,
        ...(activeOperationId ? { operationId: activeOperationId } : {}),
        code: cliErr.code,
        message: cleanMessage,
        ...(cliErr.httpStatus ? { httpStatus: cliErr.httpStatus } : {}),
        ...(cliErr.auditId ? { auditId: cliErr.auditId } : {}),
        ...(cleanHint ? { hint: cleanHint } : {}),
      };
      writeJson(io, errOut);
    } else {
      io.stderr.write(`Error [${cliErr.code}]: ${cleanMessage}\n`);
      if (cliErr.auditId) {
        io.stderr.write(`Audit ID: ${cliErr.auditId}\n`);
      }
      if (cleanHint) {
        io.stderr.write(`Hint: ${cleanHint}\n`);
      }
    }
    return cliErr.exitCode;
  }
}
