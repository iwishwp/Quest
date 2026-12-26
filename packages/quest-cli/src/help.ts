import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let cachedVersion: string | undefined;

export function getCliVersion(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    cachedVersion = parsed.version ?? '0.0.0';
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}

export function getRootHelp(): string {
  return [
    `quest v${getCliVersion()} — Quest CLI for authorized local Agents`,
    '',
    'Usage:',
    '  quest <command> [subcommand] [options]',
    '',
    'Commands:',
    '  ops [list|show <opId>]          Discover operations supported by the Daemon',
    '  project <subcommand>            Manage projects (list, read, bind, clone, rename, remove)',
    '  task <subcommand>               Manage tasks (context, steps, status, update-steps, assign-project, create, list)',
    '  worktree <subcommand>           Manage task worktrees (read, create, archive; requires Daemon support)',
    '  agent <subcommand>              Check BaseAgent availability (availability, recheck)',
    '  exec <operationId>              Execute any unified operation directly',
    '  resume <receiptFile>            Safely resume a saved approval request with original parameters',
    '  version                         Show CLI version (offline)',
    '  help [command]                  Show help for a command (offline)',
    '',
    'Global Options:',
    '  --json                          Output structured machine-readable JSON',
    '  --url <url>                     Quest Daemon URL (default: QUEST_URL or http://127.0.0.1:4317)',
    '  --token-file <path>             Read revocable Agent Grant token from a file',
    '  --token-stdin                   Read revocable Agent Grant token from stdin',
    '  -h, --help                      Show help (offline, never reads or prints tokens)',
    '  -V, --version                   Show version (offline)',
    '',
    'Authentication & Security:',
    '  - Provide a revocable Agent Grant token via QUEST_AGENT_TOKEN, --token-file, or --token-stdin.',
    '  - Passing --token on the command line is rejected to prevent secret leakage.',
    '  - Only loopback URLs (127.0.0.1 / localhost / [::1]) are allowed by default.',
    '    Remote URLs require https:// and explicit hostname listing in QUEST_ALLOWED_HOSTS.',
    '  - HTTP redirects are never followed with credentials.',
    '',
    'Exit Codes:',
    '  0   Success (including idempotent deduplication)',
    '  1   General or network/execution error',
    '  2   Usage, validation, or security check error',
    '  3   Authentication failed (missing, invalid, expired, or revoked token)',
    '  4   Permission denied (out of scope or human-only operation)',
    '  5   Resource not found or operation not supported by current Daemon',
    '  6   Conflict (idempotency conflict, approval params mismatch, rejected/consumed ticket)',
    '  10  Pending human approval (not executed yet; resume with original params + key + approvalId)',
  ].join('\n');
}

const TOPIC_HELP: Record<string, string> = {
  ops: [
    'Usage: quest ops [list | show <operationId>] [--json]',
    '',
    'Discover unified operations exposed by the connected Quest Daemon via GET /api/operations.',
    '',
    'Subcommands:',
    '  list                 List all operations (default)',
    '  show <operationId>   Show metadata for a single operation',
  ].join('\n'),

  project: [
    'Usage: quest project <subcommand> [options]',
    '',
    'Subcommands:',
    '  list                                          List bound projects (project.list)',
    '  read <projectId>                              Read a project (project.read)',
    '  bind --path <dir> [--name <name>]             Bind a local directory (project.bind; requires approval)',
    '  clone --remote <url> --path <dir> [--name <n>] Clone repo & bind (project.clone; requires approval)',
    '  rename <projectId> --name <name>              Rename a project (project.rename)',
    '  remove <projectId>                            Remove project link (project.remove; requires approval)',
    '',
    'Mutation / Approval Options:',
    '  --idempotency-key <key>   Stable idempotency key (auto-generated on first submission if omitted)',
    '  --approval-id <id>        Approved ticket ID (must reuse original parameters & --idempotency-key)',
    '  --save-request <path>     Save non-secret request receipt for safe "quest resume"',
  ].join('\n'),

  task: [
    'Usage: quest task <subcommand> [options]',
    '',
    'Subcommands:',
    '  context <taskId>                              Read task context, members, steps, artifacts (task.read_context)',
    '  steps <taskId> [--step-id <id>] [--query <q>] Read task steps & owners (task.read_steps)',
    '  status <taskId> --status <status>             Update task status: todo|in_progress|waiting_human|done (task.update_status)',
    '  update-steps <taskId> --steps <json> | --steps-file <path>',
    '                                                Update task steps list (task.update_steps)',
    '  assign-project <taskId> --project <id> | --clear',
    '                                                Assign or detach task project (task.assign_project)',
    '  create --title <t> --description <d> [--project <id>] [--cwd <dir>] [--role <id>] [--tags <a,b>] [--params <json>]',
    '                                                Create a task (task.create; requires approval)',
    '  list [--project <id>] [--status <status>]     List tasks (task.list; forward-compatible)',
    '',
    'Mutation / Approval Options:',
    '  --idempotency-key <key>   Stable idempotency key',
    '  --approval-id <id>        Approved ticket ID (must reuse original parameters & --idempotency-key)',
    '  --save-request <path>     Save non-secret request receipt for safe "quest resume"',
  ].join('\n'),

  worktree: [
    'Usage: quest worktree <subcommand> [options]',
    '',
    'Forward-compatible task worktree commands (requires Daemon support; check "quest ops").',
    '',
    'Subcommands:',
    '  read <taskId>                                            Read task worktree (worktree.read)',
    '  create <taskId> [--repo <path>] [--branch <b>] [--base <ref>]',
    '                                                           Create task worktree (worktree.create)',
    '  archive <taskId>                                         Archive task worktree (worktree.archive)',
    '',
    'Mutation / Approval Options:',
    '  --idempotency-key <key>   Stable idempotency key',
    '  --approval-id <id>        Approved ticket ID',
    '  --save-request <path>     Save non-secret request receipt for safe "quest resume"',
  ].join('\n'),

  agent: [
    'Usage: quest agent <subcommand> [options]',
    '',
    'Subcommands:',
    '  availability [--role <roleId>]   Read cached BaseAgent availability (agent.list_availability)',
    '  recheck [--role <roleId>]        Trigger BaseAgent availability recheck (agent.recheck_availability)',
  ].join('\n'),

  exec: [
    'Usage: quest exec <operationId> [options]',
    '',
    'Execute any unified Quest operation via POST /api/operations/execute.',
    'Supports future operations such as task.list and worktree.read/create/archive.',
    '',
    'Options:',
    '  --target <id>             Target projectId or taskId (for project/task-scoped operations)',
    '  --params <json>           JSON object of operation parameters',
    '  --params-file <path>      Read JSON object of operation parameters from a file',
    '  --idempotency-key <key>   Stable idempotency key',
    '  --approval-id <id>        Approved ticket ID (must reuse original parameters & --idempotency-key)',
    '  --save-request <path>     Save non-secret request receipt for safe "quest resume"',
  ].join('\n'),

  resume: [
    'Usage: quest resume <receiptFile> [--approval-id <id>] [--json]',
    '',
    'Resume a previously saved pending approval request using its exact original',
    'operationId, targetId, params, and idempotencyKey (preventing parameter drift or blind replay).',
    '',
    'Options:',
    '  --approval-id <id>        Override or provide the approved ticket ID (defaults to receipt approvalId)',
  ].join('\n'),
};

export function getCommandHelp(topic?: string): string | undefined {
  if (!topic) return getRootHelp();
  const normalized = topic.trim().toLowerCase();
  if (normalized === 'operations') return TOPIC_HELP.ops;
  if (normalized === 'op') return TOPIC_HELP.exec;
  return TOPIC_HELP[normalized];
}
