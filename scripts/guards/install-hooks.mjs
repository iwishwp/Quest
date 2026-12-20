#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runGit } from './git-helpers.mjs';

const HOOKS_DIR = '.githooks';

export function inspectRepoHooks(cwd = process.cwd()) {
  const topRes = runGit(['rev-parse', '--show-toplevel'], { cwd });
  if (topRes.status !== 0) {
    return { ok: false, error: 'Not inside a Git repository.' };
  }
  const repoRoot = topRes.stdout.trim();
  const gitDirRes = runGit(['rev-parse', '--git-dir'], { cwd: repoRoot });
  const commonDirRes = runGit(['rev-parse', '--git-common-dir'], { cwd: repoRoot });
  const gitDir = path.resolve(repoRoot, gitDirRes.stdout.trim());
  const commonDir = path.resolve(repoRoot, commonDirRes.stdout.trim());
  const isLinkedWorktree = gitDir !== commonDir;

  const hooksPathRes = runGit(['config', '--get', 'core.hooksPath'], { cwd: repoRoot });
  const currentHooksPath = hooksPathRes.status === 0 ? hooksPathRes.stdout.trim() : null;

  const worktreeCfgRes = runGit(['config', '--bool', '--get', 'extensions.worktreeConfig'], {
    cwd: repoRoot,
  });
  const hasWorktreeConfig =
    worktreeCfgRes.status === 0 && worktreeCfgRes.stdout.trim() === 'true';

  const hooksDirExists = fs.existsSync(path.join(repoRoot, HOOKS_DIR));

  return {
    ok: true,
    repoRoot,
    isLinkedWorktree,
    currentHooksPath,
    hasWorktreeConfig,
    hooksDirExists,
  };
}

export function runInstallCommand(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const flags = new Set(argv);
  const info = inspectRepoHooks(cwd);

  if (!info.ok) {
    return { exitCode: 1, output: `Error: ${info.error}\n` };
  }

  const wantsEnable = flags.has('--enable');
  const wantsDisable = flags.has('--disable');
  const dryRun = flags.has('--dry-run');
  const force = flags.has('--force');
  const worktreeOnly = flags.has('--worktree');

  if (!wantsEnable && !wantsDisable) {
    const lines = [
      `Quest Git Guards Status`,
      `  hooks directory present: ${info.hooksDirExists ? 'yes' : 'no'}`,
      `  linked worktree: ${info.isLinkedWorktree ? 'yes' : 'no'}`,
      `  core.hooksPath: ${info.currentHooksPath ?? '(not set)'}`,
      ``,
      `Usage:`,
      `  node scripts/guards/install-hooks.mjs --status`,
      `  node scripts/guards/install-hooks.mjs --enable [--dry-run] [--force] [--worktree]`,
      `  node scripts/guards/install-hooks.mjs --disable [--dry-run] [--worktree]`,
    ];
    return { exitCode: 0, output: lines.join('\n') + '\n' };
  }

  if (info.isLinkedWorktree && !worktreeOnly) {
    return {
      exitCode: 1,
      output:
        'Refused: current directory is a linked worktree. Changing core.hooksPath here would mutate the shared repository config.\n' +
        'Run in the main checkout, or enable extensions.worktreeConfig and pass --worktree.\n',
    };
  }

  if (worktreeOnly && !info.hasWorktreeConfig) {
    return {
      exitCode: 1,
      output:
        'Refused: --worktree requires Git extensions.worktreeConfig=true.\n',
    };
  }

  const scopeArgs = worktreeOnly ? ['--worktree'] : ['--local'];

  if (wantsEnable) {
    if (!info.hooksDirExists) {
      return { exitCode: 1, output: `Error: ${HOOKS_DIR}/ directory not found in repository root.\n` };
    }
    if (info.currentHooksPath && info.currentHooksPath !== HOOKS_DIR && !force) {
      return {
        exitCode: 1,
        output:
          `Refused: core.hooksPath is already set to "${info.currentHooksPath}". Pass --force to overwrite.\n`,
      };
    }
    const gitArgs = ['config', ...scopeArgs, 'core.hooksPath', HOOKS_DIR];
    if (dryRun) {
      return { exitCode: 0, output: `[dry-run] git ${gitArgs.join(' ')}\n` };
    }
    const res = runGit(gitArgs, { cwd: info.repoRoot });
    if (res.status !== 0) {
      return { exitCode: 1, output: 'Error: failed to update core.hooksPath.\n' };
    }
    return { exitCode: 0, output: `Enabled Quest Git Guards (core.hooksPath=${HOOKS_DIR}).\n` };
  }

  if (wantsDisable) {
    if (info.currentHooksPath !== HOOKS_DIR && !force) {
      return {
        exitCode: 0,
        output: `Nothing to disable (core.hooksPath is "${info.currentHooksPath ?? '(not set)'}").\n`,
      };
    }
    const gitArgs = ['config', ...scopeArgs, '--unset', 'core.hooksPath'];
    if (dryRun) {
      return { exitCode: 0, output: `[dry-run] git ${gitArgs.join(' ')}\n` };
    }
    const res = runGit(gitArgs, { cwd: info.repoRoot });
    if (res.status !== 0) {
      return { exitCode: 1, output: 'Error: failed to unset core.hooksPath.\n' };
    }
    return { exitCode: 0, output: 'Disabled Quest Git Guards (unset core.hooksPath).\n' };
  }

  return { exitCode: 0, output: '' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runInstallCommand(process.argv.slice(2));
  process.stdout.write(result.output);
  process.exit(result.exitCode);
}
