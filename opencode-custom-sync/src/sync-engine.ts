// ============================================================
// Module 3: sync-engine.ts — Core git-based synchronization engine
// ============================================================
// Fixes applied:
//   🔴1.1  — syncToRepo() now called in 'local-to-repo' direction
//   🔴1.3  — Token via http.extraHeader, never modifies .git/config
//   🔴1.4  — spawnSync (array args), no string construction
//   🟠2.1  — workspaceRoot passed separately from localDataDir
//   🟠2.6  — Error classification, no --allow-empty, git errors not swallowed
//   🟠2.7  — .sync-state.lock added to gitignore block
//   🟠3.1  — dirty tree check before pull (prevents mid-op corruption)
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SyncConfig, SyncResult } from './types.js';
import { syncSessions } from './session-sync.js';
import { syncWorkspace } from './workspace-sync.js';
import { loadSyncState, saveSyncState } from './state.js';
import { git, gitAuth, hasUncommittedChanges, getCurrentCommit } from './git.js';
import { encrypt } from './crypto.js';

/** Prevent concurrent syncEngine calls for the same repoDir */
const syncingRepos = new Set<string>();

/** Files/directories to never sync (SQLite internals, etc.) */
const NEVER_SYNC_PATTERNS = [
  /.+\.db$/,
  /.+\.db-wal$/,
  /.+\.db-shm$/,
  /\.git\//,
  /node_modules\//,
];

/**
 * Check if a relative path should be excluded from sync entirely.
 */
function isExcluded(relPath: string): boolean {
  for (const pat of NEVER_SYNC_PATTERNS) {
    if (pat.test(relPath)) return true;
  }
  return false;
}

/**
 * Classify git error output into human-readable messages.
 */
function classifyGitError(stderr: string, exitCode: number): string {
  if (exitCode === 0) return '';

  if (stderr.includes('Authentication failed') ||
      stderr.includes('403') ||
      stderr.includes('401') ||
      stderr.includes('authorization failed')) {
    return 'Authentication failed: check your SYNC_GITHUB_TOKEN or auth.token config';
  }

  if (stderr.includes('CONFLICT') || stderr.includes('merge')) {
    return 'Git merge conflict detected during pull. Please resolve manually.';
  }

  if (stderr.includes('rejected') || stderr.includes('non-fast-forward')) {
    return 'Push rejected: remote has changes. Run sync_pull first.';
  }

  if (stderr.includes('Network is unreachable') ||
      stderr.includes('timed out') ||
      stderr.includes('errno') ||
      stderr.includes('Could not resolve')) {
    return 'Network error: check connectivity to the git remote';
  }

  // Return first meaningful line of stderr
  const lines = stderr.split('\n').filter(l => l.trim());
  return lines.length > 0 ? lines[0] : `Git exited with code ${exitCode}`;
}

/**
 * Perform a full sync cycle:
 * 1. Pull latest from remote
 * 2. Sync sessions (bidirectional: local-to-repo then repo-to-local)
 * 3. Sync workspace (bidirectional)
 * 4. Sync config files (local-to-repo only)
 * 5. Sync secrets (local-to-repo only, encrypted)
 * 6. Commit and push local changes
 */
export async function syncEngine(
  repoDir: string,
  config: SyncConfig,
  localDataDir: string,
  workspaceRoot?: string,  // Fixes 🟠2.1: separate from localDataDir
  skipPull?: boolean  // Skip pull step (used by watcher-triggered syncs)
): Promise<SyncResult> {
  // Internal lock: prevent concurrent syncEngine calls for same repoDir
  if (syncingRepos.has(repoDir)) {
    return { success: false, filesProcessed: 0, filesUpdated: 0, filesSkipped: 0, filesConflict: 0, errors: ['syncEngine: concurrent call blocked (same repoDir)'], timestamp: Date.now() };
  }
  syncingRepos.add(repoDir);

  let result: SyncResult;
  try {
    result = _syncCycle(repoDir, config, localDataDir, workspaceRoot, skipPull);
    return result;
  } finally {
    syncingRepos.delete(repoDir);
  }
}

/** Internal sync cycle — called while lock is held */
function _syncCycle(
  repoDir: string,
  config: SyncConfig,
  localDataDir: string,
  workspaceRoot?: string,
  skipPull?: boolean
): SyncResult {
  const result: SyncResult = {
      success: true,
      filesProcessed: 0,
      filesUpdated: 0,
      filesSkipped: 0,
      filesConflict: 0,
      errors: [],
      timestamp: Date.now(),
    };

  const state = loadSyncState(repoDir);
  const token = config.auth.token || '';

  try {
    // ── Step 0: Check for dirty working tree before pull ──
    const dirtyResult = git(repoDir, ['status', '--porcelain']);
    if (dirtyResult.exitCode === 0 && dirtyResult.stdout.length > 0) {
      console.log('[warn] Working tree is dirty — aborting pull to avoid data loss.');
      result.errors.push('Working tree has uncommitted changes — pull aborted');
      result.success = false;
      return result;
    }

    // ── Step 1: Pull latest from remote (skip for watcher-triggered syncs) ──
    if (!skipPull && config.autoPull) {
      console.log('[info] Pulling from remote...');
      const pullResult = gitAuth(
        repoDir,
        ['pull', '--ff-only', 'origin', config.repo.branch],
        config.repo.url,
        token
      );

      if (pullResult.exitCode !== 0) {
        const msg = classifyGitError(pullResult.stderr, pullResult.exitCode);
        if (pullResult.stderr.includes('CONFLICT') || msg.includes('merge conflict')) {
          console.log('[warn] Merge conflict detected during pull. Manual resolution needed.');
          result.errors.push(msg || 'Git merge conflict');
          result.success = false;
          return result;
        }
        if (msg.includes('Authentication failed')) {
          console.log('[error] ' + msg);
          result.errors.push(msg);
          result.success = false;
          return result;
        }
        // First pull or no changes — acceptable
        if (pullResult.stderr.includes('Already up to date') ||
            pullResult.stderr.includes('nothing to fetch')) {
          console.log('[info] Already up to date.');
        } else if (pullResult.stderr.includes('did not match any file') ||
                   pullResult.stderr.includes('refusing to merge')) {
          console.log('[info] First pull — no upstream yet, proceeding.');
        } else {
          console.log('[info] Pull note: ' + (msg || pullResult.stderr));
        }
      } else {
        console.log('[info] Pull successful.');
      }

      // Update remote commit tracking
      const currentCommit = getCurrentCommit(repoDir);
      if (currentCommit) {
        state.remoteCommit = currentCommit;
      }
    }

    // ── Step 2: Sync sessions (bidirectional) ──
    if (config.tracks.sessions) {
      console.log('[info] Syncing sessions (local → repo)...');
      const localToRepo = syncSessions(
        localDataDir,
        repoDir,
        config,
        'local-to-repo'
      );
      result.filesProcessed += localToRepo.filesProcessed;
      result.filesUpdated += localToRepo.filesUpdated;
      if (!localToRepo.success) result.errors.push(...localToRepo.errors);

      console.log('[info] Syncing sessions (repo → local)...');
      const repoToLocal = syncSessions(
        localDataDir,
        repoDir,
        config,
        'repo-to-local'
      );
      result.filesProcessed += repoToLocal.filesProcessed;
      result.filesUpdated += repoToLocal.filesUpdated;
      if (!repoToLocal.success) result.errors.push(...repoToLocal.errors);
    }

    // ── Step 3: Sync workspace (bidirectional) ──
    if (config.tracks.workspace && workspaceRoot) {
      console.log('[info] Syncing workspace (local → repo)...');
      const localToRepo = syncWorkspace(
        workspaceRoot,
        repoDir,
        config,
        'local-to-repo'
      );
      result.filesProcessed += localToRepo.filesProcessed;
      result.filesUpdated += localToRepo.filesUpdated;
      if (!localToRepo.success) result.errors.push(...localToRepo.errors);

      console.log('[info] Syncing workspace (repo → local)...');
      const repoToLocal = syncWorkspace(
        workspaceRoot,
        repoDir,
        config,
        'repo-to-local'
      );
      result.filesProcessed += repoToLocal.filesProcessed;
      result.filesUpdated += repoToLocal.filesUpdated;
      if (!repoToLocal.success) result.errors.push(...repoToLocal.errors);
    } else if (config.tracks.workspace && !workspaceRoot) {
      console.log('[warn] workspace tracking enabled but no workspaceRoot provided. Skipping.');
    }

    // ── Step 4: Sync config files (local → repo only) ──
    if (config.tracks.configs) {
      const openCodeDir = localDataDir;
      const configFiles = ['opencode.json', 'opencode.jsonc', 'AGENTS.md'];
      for (const configFile of configFiles) {
        const src = path.join(openCodeDir, configFile);
        const dst = path.join(repoDir, 'configs', configFile);

        if (fs.existsSync(src)) {
          const content = fs.readFileSync(src, 'utf8');
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, content);
          result.filesProcessed++;
          result.filesUpdated++;
        }
      }
    }

    // ── Step 5: Sync secrets (local → repo only, encrypted) ──
    if (config.tracks.secrets && config.encryption.key) {
      const openCodeDir = localDataDir;
      const envPath = path.join(openCodeDir, '.env');
      if (fs.existsSync(envPath)) {
        const content = fs.readFileSync(envPath, 'utf8');
        const encrypted = encrypt(content, config.encryption.key);
        fs.mkdirSync(path.join(repoDir, 'secrets'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'secrets', '.env.enc'), encrypted);
        result.filesProcessed++;
        result.filesUpdated++;
      }
    }

    // ── Step 6: Commit and push local changes (if any) ──
    if (config.autoPush) {
      const hasChanges = hasUncommittedChanges(repoDir);
      if (hasChanges) {
        console.log('[info] Committing changes...');
        git(repoDir, ['add', '-A']);

        // Only commit if there are actual tracked files (no --allow-empty)
        const statusRes = git(repoDir, ['status', '--porcelain', '-uno']);
        if (statusRes.exitCode === 0 && statusRes.stdout.length > 0) {
          git(repoDir, [
            'commit',
            '-m', `sync: auto-sync at ${new Date().toISOString()}`,
          ]);
          console.log('[info] Pushing to remote...');
          const pushResult = gitAuth(
            repoDir,
            ['push', 'origin', config.repo.branch],
            config.repo.url,
            token
          );

          if (pushResult.exitCode !== 0) {
            const msg = classifyGitError(pushResult.stderr, pushResult.exitCode);
            console.log('[error] Push failed: ' + msg);
            result.errors.push(msg || 'Push failed');
            result.success = false;
          } else {
            console.log('[info] Push successful.');
          }
        } else {
          console.log('[info] No files to commit (only untracked/excluded).');
        }
      }
    }

    // ── Step 7: Save state ──
    saveSyncState(repoDir, state);

  } catch (err) {
    result.success = false;
    result.errors.push((err as Error).message);
    console.log('[error] Sync engine error: ' + (err as Error).message);
  }

  return result;
}
