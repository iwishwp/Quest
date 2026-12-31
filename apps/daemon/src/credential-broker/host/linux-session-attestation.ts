import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isUsableHelperBinary } from './linux-peercred.js';
import type { KernelPeerCredentials } from './types.js';

const execFileAsync = promisify(execFile);

const DEFAULT_LOGINCTL_TIMEOUT_MS = 3_000;
const GRAPHICAL_SESSION_TYPES = new Set(['wayland', 'x11']);
const DEFAULT_FORBIDDEN_CGROUP_PATTERNS: readonly string[] = Object.freeze([
  'quest-agent',
  'sshd.service',
  'ssh.service',
  'cron.service',
  'crond.service',
  'atd.service',
]);
const GENERIC_SHELL_BASENAMES = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'ash',
  'busybox',
]);

export interface LinuxProcessSnapshot {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly startTimeTicks: string;
  readonly tracerPid: number;
  readonly exe?: string | null;
  readonly parentExe?: string | null;
  /**
   * `/proc/<ppid>/stat` field 22. Used to pin the trusted desktop parent process
   * as the Polkit/PAM verification subject (`pid,startTime,uid`), defeating PID reuse.
   */
  readonly parentStartTimeTicks?: string | null;
  readonly cgroup?: string | null;
  readonly loginUid?: number | null;
}

export interface LinuxDesktopSessionInfo {
  readonly sessionId: string;
  readonly uid: number;
  readonly user: string;
  readonly state: string;
  readonly type: string;
  readonly class: string;
  readonly remote: boolean;
  readonly active: boolean;
  readonly lockedHint: boolean;
  readonly seat?: string;
}

export type SameUidSpoofingRiskLevel = 'blocked' | 'high' | 'elevated' | 'mitigated';

export type SameUidSpoofingFinding =
  | 'same_uid_as_broker'
  | 'proc_unreadable'
  | 'pid_uid_mismatch'
  | 'process_traced'
  | 'untrusted_peer_exe'
  | 'missing_parent_policy'
  | 'untrusted_parent_exe'
  | 'parent_proc_unreadable'
  | 'shell_parent_detected'
  | 'forbidden_cgroup_slice'
  | 'desktop_session_missing'
  | 'desktop_session_uid_mismatch'
  | 'desktop_session_inactive'
  | 'desktop_session_locked'
  | 'desktop_session_remote'
  | 'desktop_session_non_graphical'
  | 'desktop_session_non_user_class'
  | 'same_uid_agent_residual_risk';

export interface SameUidSpoofingAssessment {
  readonly riskLevel: SameUidSpoofingRiskLevel;
  readonly trusted: boolean;
  readonly requiresOsHumanVerification: boolean;
  readonly findings: readonly SameUidSpoofingFinding[];
  readonly summary: string;
}

export interface LinuxDesktopSessionAttestationResult {
  readonly attested: boolean;
  readonly session?: {
    readonly sessionId: string;
    readonly initiatorId: string;
    readonly desktopSessionId: string;
    readonly startTimeTicks: string;
    /**
     * Stable OS human-verification subject: the pinned trusted parent (desktop main
     * process). Per-request client helpers are ephemeral, so Polkit/PAM checks and
     * routine grant caching bind to this subject instead of the helper PID.
     */
    readonly subjectPid: number;
    readonly subjectStartTimeTicks: string;
  };
  readonly assessment: SameUidSpoofingAssessment;
  readonly processSnapshot?: LinuxProcessSnapshot;
  readonly desktopSession?: LinuxDesktopSessionInfo;
}

export interface ProcFileReader {
  readFile(filePath: string): string | undefined;
  readLink(filePath: string): string | undefined;
}

export type CommandRunner = (
  binaryPath: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;

const defaultProcReader: ProcFileReader = {
  readFile(filePath: string): string | undefined {
    try {
      return readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
  },
  readLink(filePath: string): string | undefined {
    try {
      return readlinkSync(filePath);
    } catch {
      return undefined;
    }
  },
};

export async function defaultCommandRunner(
  binaryPath: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, [...args], {
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    const exitCode = typeof err.code === 'number' ? err.code : -1;
    return {
      exitCode,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : '',
    };
  }
}

/**
 * Parses `/proc/<pid>/stat` safely even when `comm` contains spaces or parentheses.
 * Returns `ppid` (field 4) and `startTimeTicks` (field 22, used by Polkit unix-process).
 */
export function parseProcStat(content: string): {
  readonly ppid: number;
  readonly startTimeTicks: string;
} | undefined {
  if (typeof content !== 'string' || content.length === 0) return undefined;
  const closeParen = content.lastIndexOf(')');
  if (closeParen < 0) return undefined;
  const rest = content.slice(closeParen + 1).trim();
  const fields = rest.split(/\s+/);
  // After ')': index 0 is field 3 (state), index 1 is field 4 (ppid), index 19 is field 22 (starttime).
  if (fields.length < 20) return undefined;
  const ppid = Number.parseInt(fields[1]!, 10);
  const startTimeTicks = fields[19]!;
  if (!Number.isInteger(ppid) || ppid < 0 || !/^\d+$/.test(startTimeTicks)) {
    return undefined;
  }
  return { ppid, startTimeTicks };
}

/**
 * Parses `/proc/<pid>/status` for effective UID, PPid, and TracerPid.
 */
export function parseProcStatus(content: string): {
  readonly ppid: number;
  readonly euid: number;
  readonly tracerPid: number;
} | undefined {
  if (typeof content !== 'string' || content.length === 0) return undefined;
  let ppid: number | undefined;
  let euid: number | undefined;
  let tracerPid: number | undefined;

  for (const line of content.split('\n')) {
    if (line.startsWith('PPid:')) {
      const parsed = Number.parseInt(line.slice(5).trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 0) ppid = parsed;
    } else if (line.startsWith('Uid:')) {
      const parts = line.slice(4).trim().split(/\s+/);
      // Uid: real effective saved filesystem
      if (parts.length >= 2) {
        const parsed = Number.parseInt(parts[1]!, 10);
        if (Number.isInteger(parsed) && parsed >= 0) euid = parsed;
      }
    } else if (line.startsWith('TracerPid:')) {
      const parsed = Number.parseInt(line.slice(10).trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 0) tracerPid = parsed;
    }
  }

  if (ppid === undefined || euid === undefined || tracerPid === undefined) {
    return undefined;
  }
  return { ppid, euid, tracerPid };
}

/**
 * Reads `/proc/<pid>` metadata for a live Linux peer process.
 * Fails closed (`undefined`) if `/proc` is hidden (`hidepid=2`) or the process exited.
 */
export function inspectLinuxProcessSnapshot(
  pid: number,
  options?: { readonly procReader?: ProcFileReader },
): LinuxProcessSnapshot | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const reader = options?.procReader ?? defaultProcReader;
  const procBase = `/proc/${pid}`;

  const statRaw = reader.readFile(`${procBase}/stat`);
  const statusRaw = reader.readFile(`${procBase}/status`);
  if (!statRaw || !statusRaw) return undefined;

  const stat = parseProcStat(statRaw);
  const status = parseProcStatus(statusRaw);
  if (!stat || !status) return undefined;

  const exe = reader.readLink(`${procBase}/exe`) ?? null;
  const parentExe = stat.ppid > 0 ? (reader.readLink(`/proc/${stat.ppid}/exe`) ?? null) : null;
  const parentStatRaw = stat.ppid > 0 ? reader.readFile(`/proc/${stat.ppid}/stat`) : undefined;
  const parentStartTimeTicks = parentStatRaw ? (parseProcStat(parentStatRaw)?.startTimeTicks ?? null) : null;
  const cgroup = reader.readFile(`${procBase}/cgroup`)?.trim() ?? null;
  const loginUidRaw = reader.readFile(`${procBase}/loginuid`)?.trim();
  const parsedLoginUid = loginUidRaw !== undefined && /^\d+$/.test(loginUidRaw)
    ? Number.parseInt(loginUidRaw, 10)
    : null;
  // Linux uses 4294967295 (UINT32_MAX) when loginuid is unset.
  const loginUid = parsedLoginUid !== null && parsedLoginUid !== 4294967295 ? parsedLoginUid : null;

  return Object.freeze({
    pid,
    ppid: stat.ppid,
    uid: status.euid,
    startTimeTicks: stat.startTimeTicks,
    tracerPid: status.tracerPid,
    exe,
    parentExe,
    parentStartTimeTicks,
    cgroup,
    loginUid,
  });
}

/**
 * Parses `loginctl show-session <id>` key=value output.
 */
export function parseLoginctlShowOutput(stdout: string): LinuxDesktopSessionInfo | undefined {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) return undefined;
  const map = new Map<string, string>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    map.set(line.slice(0, eq), line.slice(eq + 1));
  }

  const sessionId = map.get('Id');
  const uidRaw = map.get('User');
  const user = map.get('Name');
  const state = map.get('State');
  const type = map.get('Type');
  const sessionClass = map.get('Class');
  const remoteRaw = map.get('Remote');
  const activeRaw = map.get('Active');
  const lockedRaw = map.get('LockedHint');

  if (!sessionId || !uidRaw || !user || !state || !type || !sessionClass) {
    return undefined;
  }
  const uid = Number.parseInt(uidRaw, 10);
  if (!Number.isInteger(uid) || uid < 0) return undefined;

  return Object.freeze({
    sessionId,
    uid,
    user,
    state: state.toLowerCase(),
    type: type.toLowerCase(),
    class: sessionClass.toLowerCase(),
    remote: remoteRaw?.toLowerCase() === 'yes',
    active: activeRaw?.toLowerCase() === 'yes',
    lockedHint: lockedRaw?.toLowerCase() === 'yes',
    seat: map.get('Seat') || undefined,
  });
}

/**
 * Extracts systemd-logind session ID from `/proc/<pid>/cgroup` if present
 * (e.g. `session-2.scope` -> `2`).
 */
export function extractLogindSessionIdFromCgroup(cgroup: string | null | undefined): string | undefined {
  if (!cgroup) return undefined;
  const match = cgroup.match(/session-([A-Za-z0-9_.-]+)\.scope/);
  return match?.[1];
}

export async function queryLinuxLogindSession(input: {
  readonly loginctlPath: string;
  readonly sessionIdHint?: string;
  readonly uid: number;
  readonly timeoutMs?: number;
  readonly runner?: CommandRunner;
}): Promise<LinuxDesktopSessionInfo | undefined> {
  const runner = input.runner ?? defaultCommandRunner;
  if (!input.runner && !isUsableHelperBinary(input.loginctlPath)) {
    return undefined;
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_LOGINCTL_TIMEOUT_MS;
  let sessionId = input.sessionIdHint;

  if (!sessionId) {
    // Query user's display session via `loginctl show-user <uid> -p Display --value`.
    const userRes = await runner(
      input.loginctlPath,
      ['show-user', String(input.uid), '-p', 'Display', '--value'],
      timeoutMs,
    );
    if (userRes.exitCode !== 0) return undefined;
    const candidate = userRes.stdout.trim();
    if (!candidate || !/^[A-Za-z0-9_.-]{1,64}$/.test(candidate)) {
      return undefined;
    }
    sessionId = candidate;
  }

  const res = await runner(
    input.loginctlPath,
    [
      'show-session',
      sessionId,
      '-p', 'Id',
      '-p', 'User',
      '-p', 'Name',
      '-p', 'State',
      '-p', 'Type',
      '-p', 'Class',
      '-p', 'Remote',
      '-p', 'Active',
      '-p', 'LockedHint',
      '-p', 'Seat',
    ],
    timeoutMs,
  );
  if (res.exitCode !== 0) return undefined;
  return parseLoginctlShowOutput(res.stdout);
}

export interface SameUidSpoofingPolicyInput {
  readonly selfCred: KernelPeerCredentials;
  readonly peerCred: KernelPeerCredentials;
  readonly processSnapshot?: LinuxProcessSnapshot;
  readonly desktopSession?: LinuxDesktopSessionInfo;
  readonly trustedClientExePaths: readonly string[];
  readonly trustedParentExePaths?: readonly string[];
  /**
   * When true, requires `processSnapshot.parentExe` to be explicitly pinned in
   * `trustedParentExePaths` (mandatory when peer is `linux-peercred-helper`).
   */
  readonly requireTrustedParent?: boolean;
  readonly forbiddenCgroupPatterns?: readonly string[];
  readonly requireDesktopSession?: boolean;
  /**
   * True ONLY when Agents/subprocesses are isolated under a separate OS UID or
   * sandbox that cannot access the desktop user's socket or ptrace desktop processes.
   * Defaults to false (conservative: marks same-UID agent residual risk as `elevated`
   * and requires OS-level Polkit/PAM human verification).
   */
  readonly agentsRunUnderSeparateUid?: boolean;
  /**
   * When true, allows `elevated` (desktop attested + anti-ptrace + parent pinned,
   * but agents share human UID) to proceed ONLY when paired with OS-level human
   * verification (Polkit/PAM). Defaults to false (fail-closed unless explicitly opted in).
   */
  readonly allowElevatedWithOsHumanVerification?: boolean;
}

function isGenericShellExe(exePath: string | null | undefined): boolean {
  if (!exePath) return false;
  const base = path.basename(exePath).toLowerCase();
  return GENERIC_SHELL_BASENAMES.has(base);
}

/**
 * Assesses Linux same-UID ordinary process spoofing risk strictly from kernel/OS facts.
 *
 * Security invariants:
 * - Same UID as broker (`peerCred.uid === selfCred.uid`) is ALWAYS blocked.
 * - Unreadable `/proc`, active tracer (`TracerPid !== 0`), untrusted exe/parent,
 *   shell parent, forbidden cgroup slice, or inactive/locked/remote/non-graphical
 *   desktop session are ALWAYS blocked (fail-closed).
 * - When agents share the human OS UID (`agentsRunUnderSeparateUid !== true`),
 *   same-UID spoofing remains a residual risk (`elevated`): OS-level Polkit/PAM
 *   verification is mandatory, and `trusted` stays `false` unless
 *   `allowElevatedWithOsHumanVerification: true` is explicitly configured alongside
 *   Polkit/PAM enforcement.
 */
export function assessSameUidSpoofingRisk(
  input: SameUidSpoofingPolicyInput,
): SameUidSpoofingAssessment {
  const findings: SameUidSpoofingFinding[] = [];

  if (input.peerCred.uid === input.selfCred.uid) {
    findings.push('same_uid_as_broker');
  }

  const snap = input.processSnapshot;
  if (!snap) {
    findings.push('proc_unreadable');
  } else {
    if (snap.pid !== input.peerCred.pid || snap.uid !== input.peerCred.uid) {
      findings.push('pid_uid_mismatch');
    }
    if (snap.tracerPid !== 0) {
      findings.push('process_traced');
    }
  }

  const peerExe = input.peerCred.exe ?? snap?.exe ?? null;
  if (
    !peerExe
    || !path.isAbsolute(peerExe)
    || !input.trustedClientExePaths.includes(peerExe)
  ) {
    findings.push('untrusted_peer_exe');
  }

  const requireTrustedParent = input.requireTrustedParent ?? true;
  if (requireTrustedParent) {
    const trustedParents = input.trustedParentExePaths ?? [];
    if (trustedParents.length === 0) {
      findings.push('missing_parent_policy');
    } else if (!snap?.parentExe || !path.isAbsolute(snap.parentExe)) {
      findings.push('untrusted_parent_exe');
    } else if (isGenericShellExe(snap.parentExe)) {
      findings.push('shell_parent_detected');
    } else if (!trustedParents.includes(snap.parentExe)) {
      findings.push('untrusted_parent_exe');
    } else if (!snap.parentStartTimeTicks || !/^\d+$/.test(snap.parentStartTimeTicks)) {
      findings.push('parent_proc_unreadable');
    }
  }

  const forbiddenCgroups = input.forbiddenCgroupPatterns ?? DEFAULT_FORBIDDEN_CGROUP_PATTERNS;
  if (snap?.cgroup && forbiddenCgroups.some((pat) => snap.cgroup!.includes(pat))) {
    findings.push('forbidden_cgroup_slice');
  }

  const requireDesktopSession = input.requireDesktopSession ?? true;
  if (requireDesktopSession) {
    const session = input.desktopSession;
    if (!session) {
      findings.push('desktop_session_missing');
    } else {
      if (session.uid !== input.peerCred.uid) {
        findings.push('desktop_session_uid_mismatch');
      }
      if (!session.active || session.state !== 'active') {
        findings.push('desktop_session_inactive');
      }
      if (session.lockedHint) {
        findings.push('desktop_session_locked');
      }
      if (session.remote) {
        findings.push('desktop_session_remote');
      }
      if (!GRAPHICAL_SESSION_TYPES.has(session.type)) {
        findings.push('desktop_session_non_graphical');
      }
      if (session.class !== 'user') {
        findings.push('desktop_session_non_user_class');
      }
    }
  }

  if (findings.length > 0) {
    return Object.freeze({
      riskLevel: 'blocked',
      trusted: false,
      requiresOsHumanVerification: true,
      findings: Object.freeze(findings),
      summary: '未通过同 UID 冒充防护或受信桌面会话核验，已拒绝访问',
    });
  }

  if (input.agentsRunUnderSeparateUid !== true) {
    const elevatedFindings: readonly SameUidSpoofingFinding[] = Object.freeze([
      'same_uid_agent_residual_risk',
    ]);
    const allowElevated = input.allowElevatedWithOsHumanVerification === true;
    return Object.freeze({
      riskLevel: 'elevated',
      trusted: allowElevated,
      requiresOsHumanVerification: true,
      findings: elevatedFindings,
      summary: allowElevated
        ? '已核验受信桌面会话与父进程链，但同 UID Agent 仍具残余冒充风险，必须配合系统级 Polkit/PAM 核验'
        : '同 UID 普通进程/Agent 仍存在冒充风险且未启用系统级真人核验兜底，保持禁用',
    });
  }

  return Object.freeze({
    riskLevel: 'mitigated',
    trusted: true,
    requiresOsHumanVerification: false,
    findings: Object.freeze([]),
    summary: '已通过独立服务账号、受信桌面会话、父进程链与独立 Agent UID 边界核验',
  });
}

export interface LinuxDesktopSessionAttestorOptions {
  readonly loginctlPath: string;
  readonly trustedClientExePaths: readonly string[];
  readonly trustedParentExePaths: readonly string[];
  readonly requireTrustedParent?: boolean;
  readonly forbiddenCgroupPatterns?: readonly string[];
  readonly agentsRunUnderSeparateUid?: boolean;
  readonly allowElevatedWithOsHumanVerification?: boolean;
  readonly timeoutMs?: number;
  readonly procReader?: ProcFileReader;
  readonly commandRunner?: CommandRunner;
}

export interface LinuxDesktopSessionAttestor {
  attestPeer(input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }): Promise<LinuxDesktopSessionAttestationResult>;
  /**
   * Re-verifies a previously attested stable subject (trusted desktop parent) after
   * the ephemeral client helper has exited, e.g. before Device Flow polling commits.
   * Checks PID+start time (anti-reuse), UID, anti-ptrace, pinned exe, and that the
   * logind session is still active, unlocked, local, graphical and user-class.
   */
  verifySubjectLive(input: LinuxSubjectLivenessInput): Promise<boolean>;
}

export interface LinuxSubjectLivenessInput {
  readonly subjectPid: number;
  readonly subjectStartTimeTicks: string;
  readonly uid: number;
  readonly desktopSessionId: string;
}

/**
 * Verifies a peer's `/proc` snapshot, parent executable chain, anti-ptrace state,
 * and active local graphical `systemd-logind` session.
 */
export function createLinuxDesktopSessionAttestor(
  options: LinuxDesktopSessionAttestorOptions,
): LinuxDesktopSessionAttestor {
  return {
    async verifySubjectLive(input: LinuxSubjectLivenessInput): Promise<boolean> {
      if (!/^\d+$/.test(input.subjectStartTimeTicks) || !/^[A-Za-z0-9_.-]{1,64}$/.test(input.desktopSessionId)) {
        return false;
      }
      const snap = inspectLinuxProcessSnapshot(input.subjectPid, { procReader: options.procReader });
      if (
        !snap
        || snap.startTimeTicks !== input.subjectStartTimeTicks
        || snap.uid !== input.uid
        || snap.tracerPid !== 0
      ) {
        return false;
      }
      const pinned = options.requireTrustedParent === false
        ? options.trustedClientExePaths
        : options.trustedParentExePaths;
      if (!snap.exe || !pinned.includes(snap.exe)) {
        return false;
      }
      const session = await queryLinuxLogindSession({
        loginctlPath: options.loginctlPath,
        sessionIdHint: input.desktopSessionId,
        uid: input.uid,
        timeoutMs: options.timeoutMs,
        runner: options.commandRunner,
      });
      return Boolean(
        session
        && session.sessionId === input.desktopSessionId
        && session.uid === input.uid
        && session.active
        && session.state === 'active'
        && !session.lockedHint
        && !session.remote
        && GRAPHICAL_SESSION_TYPES.has(session.type)
        && session.class === 'user',
      );
    },

    async attestPeer({ selfCred, peerCred }): Promise<LinuxDesktopSessionAttestationResult> {
      const processSnapshot = inspectLinuxProcessSnapshot(peerCred.pid, {
        procReader: options.procReader,
      });

      const sessionHint = extractLogindSessionIdFromCgroup(processSnapshot?.cgroup);
      const desktopSession = processSnapshot
        ? await queryLinuxLogindSession({
          loginctlPath: options.loginctlPath,
          sessionIdHint: sessionHint,
          uid: peerCred.uid,
          timeoutMs: options.timeoutMs,
          runner: options.commandRunner,
        })
        : undefined;

      const assessment = assessSameUidSpoofingRisk({
        selfCred,
        peerCred,
        processSnapshot,
        desktopSession,
        trustedClientExePaths: options.trustedClientExePaths,
        trustedParentExePaths: options.trustedParentExePaths,
        requireTrustedParent: options.requireTrustedParent,
        forbiddenCgroupPatterns: options.forbiddenCgroupPatterns,
        requireDesktopSession: true,
        agentsRunUnderSeparateUid: options.agentsRunUnderSeparateUid,
        allowElevatedWithOsHumanVerification: options.allowElevatedWithOsHumanVerification,
      });

      if (!assessment.trusted || !processSnapshot || !desktopSession) {
        return Object.freeze({
          attested: false,
          assessment,
          processSnapshot,
          desktopSession,
        });
      }

      return Object.freeze({
        attested: true,
        session: Object.freeze({
          sessionId: `linux-logind:${desktopSession.uid}:${desktopSession.sessionId}`,
          initiatorId: `linux-user:${desktopSession.uid}:${desktopSession.user}`,
          desktopSessionId: desktopSession.sessionId,
          startTimeTicks: processSnapshot.startTimeTicks,
          subjectPid: options.requireTrustedParent === false
            ? processSnapshot.pid
            : processSnapshot.ppid,
          subjectStartTimeTicks: options.requireTrustedParent === false
            ? processSnapshot.startTimeTicks
            : processSnapshot.parentStartTimeTicks!,
        }),
        assessment,
        processSnapshot,
        desktopSession,
      });
    },
  };
}

/**
 * Checks that a configured executable path is an absolute, non-symlink regular file
 * owned by root (or optionally an allowed UID) with no group/world write bits.
 */
export function isTrustedSystemBinaryPath(
  binaryPath: string | undefined,
  options?: { readonly allowedOwnerUids?: readonly number[] },
): binaryPath is string {
  if (!isUsableHelperBinary(binaryPath)) return false;
  try {
    const st = lstatSync(binaryPath);
    if ((st.mode & 0o022) !== 0) return false;
    if (options?.allowedOwnerUids && !options.allowedOwnerUids.includes(st.uid)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
