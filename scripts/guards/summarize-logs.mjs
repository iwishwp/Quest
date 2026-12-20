#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { resolveLogDir } from './config.mjs';
import { readGuardEvents } from './logger.mjs';

export function summarizeEvents(events) {
  const byRule = {};
  const byAction = { allow: 0, warn: 0, block: 0 };
  const byStatus = { pass: 0, fail: 0, error: 0, skip: 0, missing_evidence: 0 };
  const linkedChanges = new Map();
  const seenDedupe = new Set();

  for (const event of events) {
    if (event.action in byAction) {
      byAction[event.action] += 1;
    }
    if (event.status in byStatus) {
      byStatus[event.status] += 1;
    }
    if (event.status === 'pass' && event.commitSha && event.changeId) {
      linkedChanges.set(event.changeId, event.commitSha);
    }

    const ruleKey = `${event.ruleId}@${event.ruleVersion}`;
    if (!byRule[ruleKey]) {
      byRule[ruleKey] = {
        total: 0,
        pass: 0,
        fail: 0,
        error: 0,
        skip: 0,
        missing_evidence: 0,
        blocked: 0,
        warned: 0,
        observed: 0,
        uniqueFindings: 0,
      };
    }
    const bucket = byRule[ruleKey];
    bucket.total += 1;
    if (event.status in bucket) {
      bucket[event.status] += 1;
    }
    if (event.action === 'block') {
      bucket.blocked += 1;
    } else if (event.action === 'warn') {
      bucket.warned += 1;
    } else if (event.severity === 'observe' && (event.status === 'fail' || event.status === 'error')) {
      bucket.observed += 1;
    }

    for (const key of event.dedupeKeys ?? []) {
      const composite = `${event.changeId}|${ruleKey}|${key}`;
      if (!seenDedupe.has(composite)) {
        seenDedupe.add(composite);
        bucket.uniqueFindings += 1;
      }
    }
  }

  return {
    totalEvents: events.length,
    linkedCommitCount: linkedChanges.size,
    byAction,
    byStatus,
    byRule,
  };
}

export function formatSummary(summary) {
  const lines = [
    `Quest Guards Log Summary`,
    `Events: ${summary.totalEvents} | Linked commits: ${summary.linkedCommitCount}`,
    `Actions: allow=${summary.byAction.allow}, warn=${summary.byAction.warn}, block=${summary.byAction.block}`,
    `Status: pass=${summary.byStatus.pass}, fail=${summary.byStatus.fail}, error=${summary.byStatus.error}, skip=${summary.byStatus.skip}, missing_evidence=${summary.byStatus.missing_evidence}`,
  ];
  const rules = Object.entries(summary.byRule);
  if (rules.length > 0) {
    lines.push('Rules:');
    for (const [ruleKey, stats] of rules) {
      lines.push(
        `  - ${ruleKey}: total=${stats.total} pass=${stats.pass} fail=${stats.fail} error=${stats.error} block=${stats.blocked} warn=${stats.warned} observe=${stats.observed} uniqueFindings=${stats.uniqueFindings}`,
      );
    }
  }
  return lines.join('\n');
}

function runCli() {
  const logDir = resolveLogDir(process.env);
  const events = readGuardEvents({ logDir });
  const summary = summarizeEvents(events);
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } else {
    process.stdout.write(formatSummary(summary) + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
