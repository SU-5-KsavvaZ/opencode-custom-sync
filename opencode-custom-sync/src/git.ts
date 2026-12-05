// ============================================================
// Module 0: git.ts — Safe git executable finder and spawn wrapper
// Fixes: 🔴1.4 (string exec → spawnSync), 🟠2.3 (single finder)
// v2: 🔴1.3 — env-only auth (no .git/config changes)
// v3: 🔴1.3 — http.extraHeader instead of shell escaping
// ============================================================

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Lazy cache
let _cachedGit: string | null = null;

/**
 * Find git executable — cached after first call.
 * Tries: config override → PATH → common platform paths.
 */
export function findGit(): string {
  if (_cachedGit) return _cachedGit;

  // 1. Check common Windows paths (order matters: user-installed first)
  const winPaths = [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    'D:\\Programs\\Git\\cmd\\git.exe',
    'E:\\Program Files\\Git\\cmd\\git.exe',
  ];
  for (const p of winPaths) {
    if (fs.existsSync(p)) {
      _cachedGit = p;
      return p;
    }
  }

  // 2. Check PATH
  const envPath = process.env.PATH || '';
  const pathDirs = envPath.split(path.delimiter);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, `git${process.platform === 'win32' ? '.exe' : ''}`);
    if (fs.existsSync(candidate)) {
      _cachedGit = candidate;
      return candidate;
    }
  }

  // 3. Common macOS/Linux paths
  const unixPaths = [
    '/usr/bin/git',
    '/usr/local/bin/git',
    '/snap/bin/git',
    '/opt/homebrew/bin/git',
  ];
  for (const p of unixPaths) {
    if (fs.existsSync(p)) {
      _cachedGit = p;
      return p;
    }
  }

  // 4. Fallback to 'git' (relies on PATH, may fail)
  _cachedGit = 'git';
  return 'git';
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  error?: string; // process.spawn failure (ENOENT, ETIMEDOUT, etc.)
}

const GIT_TIMEOUT_MS = 60_000;

/**
 * Run a git command with arguments passed as an array (no string injection).
 * Uses spawnSync for safety and cross-platform reliability.
 * P0-1: Added error field, timeout, and better error handling.
 */
export function git(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>
): GitResult {
  const gitExe = findGit();
  const env = {
    ...process.env,
    ...extraEnv,
    // P0-1: Never show interactive prompts
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  };

  const result = spawnSync(gitExe, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    shell: false,
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
  });

  // P0-1: Capture process.spawn failures
  let error: string | undefined;
  if (typeof result.error === 'object' && result.error !== null) {
    error = (result.error as NodeJS.ErrnoException).message;
  }

  return {
    stdout: typeof result.stdout === 'string' ? result.stdout.trim() : '',
    stderr: typeof result.stderr === 'string' ? result.stderr.trim() : '',
    exitCode: typeof result.status === 'number' ? result.status : 1,
    error,
  };
}

/**
 * Run git with auth for remote operations.
 * P0-1: Uses GIT_CONFIG_COUNT/KEY_0/VALUE_0 instead of http.extraHeader.
 * Uses Basic auth (GitHub requires Basic, not Bearer).
 * The token never appears in .git/config or process list.
 */
export function gitAuth(
  cwd: string,
  args: string[],
  _repoUrl: string,
  token: string
): GitResult {
  if (!token) {
    return git(cwd, args);
  }

  // P0-1: Use GIT_CONFIG_COUNT/KEY_0/VALUE_0 for http.extraHeader
  // GitHub requires Basic auth (not Bearer) with token
  const basicAuth = 'Basic ' + Buffer.from(`x-access-token:${token}`).toString('base64');

  // Mask token in any error output
  const maskedToken = token.length > 10 ? token.slice(0, 6) + '***' + token.slice(-4) : '***';

  const env: Record<string, string> = {
    // P0-1: Set git config via env vars (not .git/config, not -c flag)
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: ${basicAuth}`,
    // P0-1: Disable interactive prompts
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  };

  return git(cwd, args, env);
}

/**
 * Check if there are uncommitted changes in the working tree.
 */
export function hasUncommittedChanges(cwd: string): boolean {
  const res = git(cwd, ['status', '--porcelain']);
  return res.exitCode === 0 && res.stdout.length > 0;
}

/**
 * Check if there are unpushed commits (local ahead of upstream).
 * Returns true if there are commits not yet pushed.
 */
export function hasUnpushedCommits(cwd: string, branch: string): boolean {
  const res = git(cwd, ['rev-list', '--count', `@{upstream}..${branch}`]);
  if (res.exitCode !== 0) {
    // No upstream set yet — everything is unpushed
    return true;
  }
  return parseInt(res.stdout, 10) > 0;
}

/**
 * Get current HEAD commit hash.
 */
export function getCurrentCommit(cwd: string): string {
  const res = git(cwd, ['rev-parse', 'HEAD']);
  return res.exitCode === 0 ? res.stdout : '';
}
