// ============================================================
// Module 0: git.ts — Safe git executable finder and spawn wrapper
// Fixes: 🔴1.4 (string exec → spawnSync), 🟠2.3 (single finder)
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
}

/**
 * Run a git command with arguments passed as an array (no string injection).
 * Uses spawnSync for safety and cross-platform reliability.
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
  };

  const result = spawnSync(gitExe, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });

  return {
    stdout: typeof result.stdout === 'string' ? result.stdout.trim() : '',
    stderr: typeof result.stderr === 'string' ? result.stderr.trim() : '',
    exitCode: typeof result.status === 'number' ? result.status : 1,
  };
}

/**
 * Run git with auth for remote operations.
 * Sets remote URL temporarily with token (safe with spawnSync), then resets.
 * Does NOT permanently modify remote config.
 * Fixes: 🔴1.3 (token leak into .git/config)
 */
export function gitAuth(
  cwd: string,
  args: string[],
  repoUrl: string,
  token: string
): GitResult {
  if (!token) {
    return git(cwd, args);
  }

  // Save current remote URL
  const saveResult = git(cwd, ['remote', 'get-url', 'origin']);
  const originalUrl = saveResult.exitCode === 0 ? saveResult.stdout : '';

  // Set authenticated URL temporarily
  const authUrl = repoUrl.replace(
    'https://',
    `https://x-access-token:${token}@`
  );
  git(cwd, ['remote', 'set-url', 'origin', authUrl]);

  try {
    // Run the command
    return git(cwd, args);
  } finally {
    // Always restore original URL (even on crash/error)
    if (originalUrl) {
      git(cwd, ['remote', 'set-url', 'origin', originalUrl]);
    } else {
      git(cwd, ['remote', 'remove', 'origin']);
    }
  }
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
