// ============================================================
// Module 3: sync-engine.ts — Core git-based synchronization engine
// ============================================================
// Fixes applied:
//   🔴1.4  — spawnSync (array args), no string construction
//   🔴1.3  — Token via GIT_CONFIG_COUNT, never modifies .git/config
//   🟠2.1  — workspaceRoot passed separately from localDataDir
//   🟠2.6  — Error classification, no --allow-empty, git errors not swallowed
//   🟠2.7  — .sync-state.lock added to gitignore block
//   🟠3.1  — dirty tree check before pull (prevents mid-op corruption)
//   P0-3   — dirty check only on tracked files, skip when skipPull=true
//   P0-4   — pull --rebase --autostash instead of --ff-only
//   P0-4   — repo→local before local→repo (don't overwrite new remote files)
//   M7     — deletions are NOT propagated (documented limitation; would cause
//            delete/restore churn between machines without tombstones)
//   C3     — sessions synced from config.tracks.sessionsDir (recursive *.json)
//   C4     — secrets decrypt repo→local (restore on new machine)
//   M3     — single state object per cycle; remoteCommit persisted at step 7
//   M5     — .env re-encrypted only when its plaintext hash changed
//   P0-5   — configs from configDir, not dataDir
//   P0-5   — sessionsDir from config, not hardcoded
//   P0-6   — *.enc NO LONGER in gitignore (encrypted files must be committed)
//   P0-7   — async copyWithRetry with proper await
//   P0-8   — no .bak files inside OpenCode directory
//   P1-8   — lock covers entire cycle, not just state save
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { SyncConfig, SyncResult } from './types.js';
import { syncSessions } from './session-sync.js';
import { syncWorkspace, syncPluginsDir } from './workspace-sync.js';
import { loadSyncState, saveSyncState, ensureStateDir } from './state.js';
import { git, gitAuth, hasUncommittedChanges, getCurrentCommit } from './git.js';
import { encrypt, decrypt } from './crypto.js';

/** Prevent concurrent syncEngine calls for the same repoDir */
const syncingRepos = new Set<string>();

/**
 * P0-2: Ensure the sync repo exists and is initialized.
 * Called once at the start of each sync cycle.
 * - git init if .git doesn't exist
 * - Set user.name and user.email (local to repoDir)
 * - Add origin remote (only if not already set)
 * - Fetch from origin (for first-time clone)
 * All git commands use git() with P0-1 auth env vars.
 */
function ensureRepo(repoDir: string, repoUrl: string, token: string): void {
  const gitDir = path.join(repoDir, '.git');
  const needsInit = !fs.existsSync(gitDir);

  // git config — always run (idempotent)
  git(repoDir, ['config', 'user.name', 'OpenCode Sync']);
  git(repoDir, ['config', 'user.email', 'opencode-sync@localhost']);

  if (needsInit) {
    console.log('[info] Initializing sync repository...');
    git(repoDir, ['init']);
  }

  // Add origin if not present
  const remoteResult = git(repoDir, ['remote', 'get-url', 'origin']);
  if (remoteResult.exitCode !== 0 || remoteResult.stdout !== repoUrl) {
    if (remoteResult.exitCode === 0) {
      git(repoDir, ['remote', 'set-url', 'origin', repoUrl]);
    } else {
      gitAuth(repoDir, ['remote', 'add', 'origin', repoUrl], repoUrl, token);
    }
    console.log('[info] Origin set to: ' + repoUrl);
  }

  // Fetch from origin (creates upstream tracking if remote has branches)
  // Note: 'git fetch origin --all' is invalid — fetch one remote by name
  const fetchResult = gitAuth(repoDir, ['fetch', 'origin'], repoUrl, token);
  if (fetchResult.exitCode !== 0 && fetchResult.exitCode !== 1) {
    // Exit code 128 = remote not found or empty — acceptable for new repo
    const msg = classifyGitError(fetchResult.stderr, fetchResult.exitCode);
    if (!msg.includes('Repository not found') && !fetchResult.stderr.includes('did not match any file')) {
      console.log('[warn] Fetch note: ' + (msg || 'remote unavailable'));
    }
  }

  // Create state dir now that .git exists
  ensureStateDir(repoDir);
}

/**
 * Classify git error output into human-readable messages.
 * P1-8: Fixed false positives — match exact phrases, not substrings
 * (e.g., commit hash containing "403" no longer triggers auth error).
 */
function classifyGitError(stderr: string, exitCode: number): string {
  if (exitCode === 0) return '';

  // Authentication errors — match exact git phrases, not substrings in hashes/paths
  if (stderr.includes('Authentication failed') ||
      stderr.includes('could not read Username') ||
      stderr.includes('returned error: 403') ||
      stderr.includes('HTTP 403') ||
      stderr.includes('HTTP 401') ||
      stderr.includes('Repository not found')) {
    return 'Authentication failed: check your SYNC_GITHUB_TOKEN or auth.token config';
  }

  // Merge conflicts — match exact "CONFLICT" keyword, not just "merge" substring
  if (stderr.includes('CONFLICT') || stderr.includes('refusing to merge unrelated histories')) {
    return 'Git merge conflict detected during pull. Please resolve manually.';
  }

  // Push rejection
  if (stderr.includes('rejected') || stderr.includes('non-fast-forward')) {
    return 'Push rejected: remote has changes. Run sync_pull first.';
  }

  // Network errors
  if (stderr.includes('Network is unreachable') ||
      stderr.includes('timed out') ||
      stderr.includes('Could not resolve host') ||
      stderr.includes('could not resolve host')) {
    return 'Network error: check connectivity to the git remote';
  }

  // Return first meaningful line of stderr
  const lines = stderr.split('\n').filter(l => l.trim());
  return lines.length > 0 ? lines[0] : `Git exited with code ${exitCode}`;
}

/** SHA-256 hex digest of a UTF-8 string (used for .env change detection, M5) */
function sha256hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Perform a full sync cycle:
 * 1. Ensure repo exists and is initialized
 * 2. Check for dirty working tree (tracked files only)
 * 3. Pull latest from remote (--rebase, not --ff-only)
 * 4. Sync sessions (repo→local first, then local→repo)
 * 5. Sync workspace (repo→local first, then local→repo)
 * 6. Sync plugins dir (repo→local first, then local→repo) + config files (local→repo only)
 * 7. Sync secrets (local→repo only, encrypted)
 * 8. Commit and push local changes
 * P0-4: order changed to prevent overwriting new remote files
 * P0-8: no .bak files created
 * P0-7: async operations
 */
export async function syncEngine(
  repoDir: string,
  config: SyncConfig,
  localDataDir: string,
  configDir: string, // P0-5: config directory (separate from dataDir)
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
    result = await _syncCycle(repoDir, config, localDataDir, configDir, workspaceRoot, skipPull);
    return result;
  } finally {
    syncingRepos.delete(repoDir);
  }
}

/** Internal sync cycle — called while lock is held */
async function _syncCycle(
  repoDir: string,
  config: SyncConfig,
  localDataDir: string,
  configDir: string,
  workspaceRoot?: string,
  skipPull?: boolean
): Promise<SyncResult> {
  const result: SyncResult = {
      success: true,
      filesProcessed: 0,
      filesUpdated: 0,
      filesSkipped: 0,
      filesConflict: 0,
      errors: [],
      timestamp: Date.now(),
    };

  const token = config.auth.token || '';

  // M3: single state object for the whole cycle — remoteCommit set after pull
  // and persisted once at the end (step 7)
  const state = loadSyncState(repoDir, configDir);

  try {
    // ── Step -1: P0-2: Ensure repo is initialized ──
    ensureRepo(repoDir, config.repo.url, token);

    // ── Step 0: P0-3: Check for dirty working tree (tracked files only) ──
    // Only check before pull, and skip when skipPull=true (watcher-triggered)
    if (!skipPull) {
      const dirtyResult = git(repoDir, ['status', '--porcelain', '--untracked-files=no']);
      if (dirtyResult.exitCode === 0 && dirtyResult.stdout.length > 0) {
        console.log('[warn] Working tree has uncommitted tracked changes — aborting pull to avoid data loss.');
        result.errors.push('Working tree has uncommitted tracked changes — pull aborted');
        result.success = false;
        return result;
      }
    }

    // ── Step 1: P0-4: Pull latest from remote (--rebase, not --ff-only) ──
    if (!skipPull && config.autoPull) {
      console.log('[info] Pulling from remote...');
      const pullResult = gitAuth(
        repoDir,
        ['pull', '--rebase', '--autostash', 'origin', config.repo.branch],
        config.repo.url,
        token
      );

      if (pullResult.exitCode !== 0) {
        const msg = classifyGitError(pullResult.stderr, pullResult.exitCode);
        if (pullResult.stderr.includes('CONFLICT') || msg.includes('merge conflict')) {
          console.log('[warn] Merge conflict during pull — aborting rebase.');
          git(repoDir, ['rebase', '--abort']);
          result.errors.push(msg || 'Git merge conflict during pull');
          result.success = false;
          return result;
        }
        if (msg.includes('Authentication failed')) {
          console.log('[error] ' + msg);
          result.errors.push(msg);
          result.success = false;
          return result;
        }
        // Acceptable outcomes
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

      // Update remote commit tracking (M3: persisted with the cycle's state)
      const currentCommit = getCurrentCommit(repoDir);
      if (currentCommit) {
        state.remoteCommit = currentCommit;
      }
    }

    // ── Step 2: C3: Sync sessions from the configured sessionsDir ──
    // (P0-5: sessionsDir comes from config, NOT localDataDir. OpenCode v2
    // stores native sessions in SQLite — excluded; JSON sessions from plugins
    // like @tarquinen/opencode-dcp live under <sessionsDir>/plugin/dcp/*.json)
    if (config.tracks.sessions) {
      const sessionsDir = config.tracks.sessionsDir || localDataDir;

      console.log('[info] Syncing sessions (repo → local)...');
      const repoToLocal = await syncSessions(
        sessionsDir,
        repoDir,
        config,
        'repo-to-local'
      );
      result.filesProcessed += repoToLocal.filesProcessed;
      result.filesUpdated += repoToLocal.filesUpdated;
      result.filesSkipped += repoToLocal.filesSkipped;
      result.filesConflict += repoToLocal.filesConflict;
      if (!repoToLocal.success) result.errors.push(...repoToLocal.errors);

      console.log('[info] Syncing sessions (local → repo)...');
      const localToRepo = await syncSessions(
        sessionsDir,
        repoDir,
        config,
        'local-to-repo'
      );
      result.filesProcessed += localToRepo.filesProcessed;
      result.filesUpdated += localToRepo.filesUpdated;
      result.filesSkipped += localToRepo.filesSkipped;
      if (!localToRepo.success) result.errors.push(...localToRepo.errors);
    }

    // ── Step 3: Sync workspace (repo→local FIRST, then local→repo) ──
    if (config.tracks.workspace && workspaceRoot) {
      console.log('[info] Syncing workspace (repo → local)...');
      const repoToLocal = syncWorkspace(
        workspaceRoot,
        repoDir,
        config,
        'repo-to-local'
      );
      result.filesProcessed += repoToLocal.filesProcessed;
      result.filesUpdated += repoToLocal.filesUpdated;
      result.filesSkipped += repoToLocal.filesSkipped;
      result.filesConflict += repoToLocal.filesConflict;
      if (!repoToLocal.success) result.errors.push(...repoToLocal.errors);

      console.log('[info] Syncing workspace (local → repo)...');
      const localToRepo = syncWorkspace(
        workspaceRoot,
        repoDir,
        config,
        'local-to-repo'
      );
      result.filesProcessed += localToRepo.filesProcessed;
      result.filesUpdated += localToRepo.filesUpdated;
      result.filesSkipped += localToRepo.filesSkipped;
      if (!localToRepo.success) result.errors.push(...localToRepo.errors);
    } else if (config.tracks.workspace && !workspaceRoot) {
      console.log('[warn] workspace tracking enabled but no workspaceRoot provided. Skipping.');
    }

    // ── Step 4: P0-5: Sync config files from configDir (not dataDir!) ──
    if (config.tracks.configs) {
      // Plugins dir: repo→local FIRST (conflict-safe), then local→repo —
      // same ordering rule as sessions/workspace (P0-4)
      const onUnresolvable = config.conflict?.onUnresolvable ?? 'keep-local';

      console.log('[info] Syncing plugins dir (repo → local)...');
      const plugR2L = syncPluginsDir(configDir, repoDir, 'repo-to-local', onUnresolvable);
      result.filesProcessed += plugR2L.filesProcessed;
      result.filesUpdated += plugR2L.filesUpdated;
      result.filesSkipped += plugR2L.filesSkipped;
      result.filesConflict += plugR2L.filesConflict;
      if (!plugR2L.success) result.errors.push(...plugR2L.errors);

      console.log('[info] Syncing plugins dir (local → repo)...');
      const plugL2R = syncPluginsDir(configDir, repoDir, 'local-to-repo');
      result.filesProcessed += plugL2R.filesProcessed;
      result.filesUpdated += plugL2R.filesUpdated;
      result.filesSkipped += plugL2R.filesSkipped;
      if (!plugL2R.success) result.errors.push(...plugL2R.errors);

      // sync.json holds the sync config for file-loaded plugins (they get no
      // options from opencode.json); it must travel like the other config files
      const configFiles = ['opencode.json', 'opencode.jsonc', 'AGENTS.md', 'sync.json'];
      for (const configFile of configFiles) {
        const src = path.join(configDir, configFile);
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

    // ── Step 5: Secrets ──
    // C4: repo→local decryption (restores .env on a new machine)
    // M5: skip re-encryption when plaintext hash unchanged (no commit spam)
    // P0-6: *.enc IS committed (not in gitignore)
    if (config.tracks.secrets && config.encryption.key) {
      const envPath = path.join(configDir, '.env'); // P0-5: read from configDir
      const encPath = path.join(repoDir, 'secrets', '.env.enc');
      const envHashKey = 'secrets/.env';
      let secretsConflict = false;

      // C4: repo → local
      if (fs.existsSync(encPath)) {
        let remotePlain: string | null = null;
        try {
          remotePlain = decrypt(fs.readFileSync(encPath, 'utf8'), config.encryption.key).toString('utf8');
        } catch (err) {
          const msg = 'Secrets: failed to decrypt repo secrets/.env.enc — ' + (err as Error).message;
          console.log('[warn] ' + msg);
          result.errors.push(msg);
        }
        if (remotePlain !== null) {
          if (!fs.existsSync(envPath)) {
            try {
              fs.mkdirSync(configDir, { recursive: true });
              fs.writeFileSync(envPath, remotePlain);
              state.hashes[envHashKey] = sha256hex(remotePlain);
              result.filesProcessed++;
              result.filesUpdated++;
            } catch (err) {
              result.errors.push('Secrets: failed to write local .env — ' + (err as Error).message);
            }
          } else if (fs.readFileSync(envPath, 'utf8') !== remotePlain) {
            // Local differs: keep BOTH versions untouched (local .env and repo
            // .env.enc); report conflict. Local→repo encryption is skipped this
            // cycle so the repo version is not silently overwritten.
            secretsConflict = true;
            result.filesConflict++;
            result.errors.push('Secrets: local .env differs from repo version — both kept; resolve manually');
          }
        }
      }

      // local → repo (encrypted). M5: only re-encrypt when content changed.
      if (!secretsConflict && fs.existsSync(envPath)) {
        const content = fs.readFileSync(envPath, 'utf8');
        const hash = sha256hex(content);
        if (!fs.existsSync(encPath) || state.hashes[envHashKey] !== hash) {
          const encrypted = encrypt(content, config.encryption.key);
          fs.mkdirSync(path.join(repoDir, 'secrets'), { recursive: true });
          fs.writeFileSync(encPath, encrypted);
          state.hashes[envHashKey] = hash;
          result.filesProcessed++;
          result.filesUpdated++;
        }
      }
    }

    // ── Step 6: Commit and push local changes (if any) ──
    if (config.autoPush) {
      const hasChanges = hasUncommittedChanges(repoDir);
      if (hasChanges) {
        console.log('[info] Committing changes...');
        const addResult = git(repoDir, ['add', '-A']);
        if (addResult.exitCode !== 0) {
          console.log('[error] git add failed: ' + addResult.stderr);
          result.errors.push('git add failed: ' + addResult.stderr);
          result.success = false;
        }

        // Only commit if there are actual tracked files (no --allow-empty)
        const statusRes = git(repoDir, ['status', '--porcelain', '-uno']);
        if (statusRes.exitCode === 0 && statusRes.stdout.length > 0) {
          const commitResult = git(repoDir, [
            'commit',
            '-m', `sync: auto-sync at ${new Date().toISOString()}`,
          ]);
          if (commitResult.exitCode !== 0) {
            console.log('[warn] No files to commit or commit failed: ' + commitResult.stderr);
          } else {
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
          }
        } else {
          console.log('[info] No files to commit (only untracked/excluded).');
        }
      }
    }

    // ── Step 7: Save state (M3: the cycle's state object — remoteCommit and
    // secrets hash included; saveSyncState stamps lastSync) ──
    saveSyncState(repoDir, state);

  } catch (err) {
    result.success = false;
    result.errors.push((err as Error).message);
    console.log('[error] Sync engine error: ' + (err as Error).message);
  }

  return result;
}
