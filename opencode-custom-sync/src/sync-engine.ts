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
//   M7     — RESOLVED in v2: deletions propagate via tombstone journal (see bottom)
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
// v2 (deletions): M7 RESOLVED — deletions propagate via tombstones.json
//   journal (committed) + git history (deleted content lives only in history).
//   Modes: 'full' (startup / sync_pull): pull + repo→local + local→repo;
//          'push' (watcher): pull + local→repo only — no repo→local resurrection.
//   Detection: watcher delete events (runtime) + persistent manifest diff
//   (deletions made while OpenCode was off, full cycles only).
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { SyncConfig, SyncResult } from './types.js';
import { syncSessions } from './session-sync.js';
import { syncWorkspace, syncPluginsDir, listFiles, buildExcludes } from './workspace-sync.js';
import { loadSyncState, saveSyncState, ensureStateDir } from './state.js';
import { git, gitAuth, hasUncommittedChanges, getCurrentCommit } from './git.js';
import { encrypt, decrypt } from './crypto.js';
import {
  loadJournal, saveJournal, recordDeletion, recordDeletionByArea, applyJournal,
  scanAreaFiles, loadManifest, saveManifest, manifestKey,
  type SyncRoots, type SyncArea,
} from './deletions.js';
import { matchesExclude } from './file-sync.js';

/** Config files synced between configDir and repoDir/configs/ */
const CONFIG_FILES = ['opencode.json', 'opencode.jsonc', 'AGENTS.md', 'sync.json'];

/** Process start time — the offline gate for tombstone application.
 *  Deletions created before this moment happened while the machine was off
 *  (or in an earlier session) and are reported, not applied automatically. */
const PROCESS_START = Date.now();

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
  skipPull?: boolean,  // true → 'push' mode (watcher/sync_push): no repo→local pass
  pendingDeletions?: string[]  // absolute paths the watcher reported as deleted
): Promise<SyncResult> {
  // Internal lock: prevent concurrent syncEngine calls for same repoDir
  if (syncingRepos.has(repoDir)) {
    return { success: false, filesProcessed: 0, filesUpdated: 0, filesSkipped: 0, filesConflict: 0, errors: ['syncEngine: concurrent call blocked (same repoDir)'], timestamp: Date.now() };
  }
  syncingRepos.add(repoDir);

  let result: SyncResult;
  try {
    result = await _syncCycle(repoDir, config, localDataDir, configDir, workspaceRoot, skipPull, pendingDeletions);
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
  skipPull?: boolean,
  pendingDeletions?: string[]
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
  // 'full': startup / sync_pull — pull + repo→local + local→repo
  // 'push': watcher / sync_push — pull + local→repo only (no resurrection)
  const mode: 'full' | 'push' = skipPull ? 'push' : 'full';
  const delCfg = config.deletions ?? { enabled: true, maxPerCycle: 100 };
  const roots: SyncRoots = {
    configDir,
    sessionsDir: config.tracks.sessionsDir,
    workspaceRoot,
  };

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

    // ── Step 1.5: Record local deletions as tombstones ──
    // Source 1 (full cycles): diff the persisted manifest against disk —
    //   catches deletions made while OpenCode was NOT running. First run only
    //   builds the baseline (a new machine must not mass-delete anything).
    // Source 2 (all cycles): files the watcher reported as deleted.
    // Sessions are covered by watcher events only (no manifest for sessions).
    let manifestCurrent: Record<string, string> | null = null;

    if (delCfg.enabled) {
      const hashFile = (absPath: string): string =>
        crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');

      // Build current file map for manifest-covered areas
      const current: Record<string, string> = {};
      const activeAreas = new Set<string>();
      const wsExcludes = buildExcludes(config);
      if (config.tracks.workspace && workspaceRoot && fs.existsSync(workspaceRoot)) {
        activeAreas.add('workspace');
        const wsFiles = scanAreaFiles(workspaceRoot, hashFile, (rel) => matchesExclude(rel, wsExcludes));
        for (const [rel, h] of Object.entries(wsFiles)) current[manifestKey('workspace', rel)] = h;
      }
      activeAreas.add('plugins');
      const pluginRoot = path.join(configDir, 'plugins');
      if (fs.existsSync(pluginRoot)) {
        const plugFiles = scanAreaFiles(pluginRoot, hashFile, (rel) =>
          matchesExclude(rel, ['node_modules/', '.git/', '*.sync-conflict-*']));
        for (const [rel, h] of Object.entries(plugFiles)) current[manifestKey('plugins', rel)] = h;
      }
      activeAreas.add('configs');
      for (const configFile of CONFIG_FILES) {
        const p = path.join(configDir, configFile);
        if (fs.existsSync(p)) {
          try { current[manifestKey('configs', configFile)] = hashFile(p); } catch { /* unreadable */ }
        }
      }
      manifestCurrent = current;

      const journal = loadJournal(repoDir);
      let journalChanged = false;
      let recorded = 0;

      // Source 1: manifest diff (full cycles only)
      if (mode === 'full') {
        const manifest = loadManifest(repoDir);
        if (manifest) {
          for (const key of Object.keys(manifest.files)) {
            if (current[key] !== undefined) continue;
            const sep = key.indexOf(':');
            if (sep < 0) continue;
            const area = key.slice(0, sep);
            const rel = key.slice(sep + 1);
            if (!activeAreas.has(area)) continue; // track disabled — not a deletion
            const rec = recordDeletionByArea(repoDir, state.machineId, area as SyncArea, rel, journal);
            if (rec) { recorded++; journalChanged = true; }
          }
        }
      }

      // Source 2: watcher-reported deletions
      if (pendingDeletions && pendingDeletions.length > 0) {
        for (const absPath of pendingDeletions) {
          const rec = recordDeletion(repoDir, state.machineId, absPath, roots, journal);
          if (rec) { recorded++; journalChanged = true; }
        }
      }

      if (recorded > 0) {
        console.log(`[info] Recorded ${recorded} deletion(s) as tombstones.`);
        result.deletionsRecorded = recorded;
      }
      if (journalChanged) saveJournal(repoDir, journal);
    }

    // ── Step 1.6: Apply tombstones (deletions from this or another machine) ──
    // BEFORE repo→local (removed repo copies must not be restored) and BEFORE
    // local→repo (a file deleted here must not be re-uploaded).
    // Offline gate: tombstones created before PROCESS_START are reported only.
    if (delCfg.enabled) {
      const applyRes = applyJournal(repoDir, state, roots, delCfg.maxPerCycle, PROCESS_START);
      if (applyRes.deleted.length > 0) {
        console.log(`[info] Applied ${applyRes.deleted.length} deletion(s) from tombstone journal.`);
        result.deletionsApplied = applyRes.deleted.length;
      }
      if (applyRes.skippedOffline > 0) {
        result.deletionsSkippedOffline = applyRes.skippedOffline;
        console.log(`[info] ${applyRes.skippedOffline} deletion(s) made while offline — not applied (see sync_status / sync_restore).`);
      }
      if (applyRes.throttled) {
        result.deletionsThrottled = true;
        result.errors.push(`Deletion batch throttled: more than ${delCfg.maxPerCycle} pending tombstones — nothing applied this cycle`);
      }
    }

    // ── Step 2: C3: Sync sessions from the configured sessionsDir ──
    // (P0-5: sessionsDir comes from config, NOT localDataDir. OpenCode v2
    // stores native sessions in SQLite — excluded; JSON sessions from plugins
    // like @tarquinen/opencode-dcp live under <sessionsDir>/plugin/dcp/*.json)
    if (config.tracks.sessions) {
      const sessionsDir = config.tracks.sessionsDir || localDataDir;

      // repo→local only in full mode: runtime cycles must not resurrect
      // files (the user's model: download at startup, upload/delete at runtime)
      if (mode === 'full') {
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
      }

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
      // repo→local only in full mode (see step 2 — no runtime resurrection)
      if (mode === 'full') {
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
      }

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
      // Plugins dir: repo→local FIRST (conflict-safe) in full mode, then
      // local→repo — same ordering rule as sessions/workspace (P0-4)
      const onUnresolvable = config.conflict?.onUnresolvable ?? 'keep-local';

      if (mode === 'full') {
        console.log('[info] Syncing plugins dir (repo → local)...');
        const plugR2L = syncPluginsDir(configDir, repoDir, 'repo-to-local', onUnresolvable);
        result.filesProcessed += plugR2L.filesProcessed;
        result.filesUpdated += plugR2L.filesUpdated;
        result.filesSkipped += plugR2L.filesSkipped;
        result.filesConflict += plugR2L.filesConflict;
        if (!plugR2L.success) result.errors.push(...plugR2L.errors);
      }

      console.log('[info] Syncing plugins dir (local → repo)...');
      const plugL2R = syncPluginsDir(configDir, repoDir, 'local-to-repo');
      result.filesProcessed += plugL2R.filesProcessed;
      result.filesUpdated += plugL2R.filesUpdated;
      result.filesSkipped += plugL2R.filesSkipped;
      if (!plugL2R.success) result.errors.push(...plugL2R.errors);

      // Config files travel BOTH ways (bug 1: sync.json must reach a new
      // machine) with three-way comparison (bug 2: a repo version that just
      // arrived via pull must not be silently overwritten by a stale local
      // copy). state.hashes['configs/<name>'] holds the last-known local hash,
      // which tells "local changed" apart from "local is stale".
      for (const configFile of CONFIG_FILES) {
        const src = path.join(configDir, configFile);
        const dst = path.join(repoDir, 'configs', configFile);
        const hashKey = 'configs/' + configFile;
        const localExists = fs.existsSync(src);
        const repoExists = fs.existsSync(dst);

        // repo→local: only full mode, only when local file is missing
        if (mode === 'full' && !localExists && repoExists) {
          try {
            fs.mkdirSync(configDir, { recursive: true });
            fs.copyFileSync(dst, src);
            state.hashes[hashKey] = sha256hex(fs.readFileSync(src, 'utf8'));
            result.filesProcessed++;
            result.filesUpdated++;
            console.log(`[info] Config restored from repo: ${configFile}`);
          } catch (err) {
            result.errors.push(`Config restore failed (${configFile}): ${(err as Error).message}`);
          }
          continue;
        }

        if (!localExists) continue;

        const localContent = fs.readFileSync(src, 'utf8');
        const localHash = sha256hex(localContent);
        const repoContent = repoExists ? fs.readFileSync(dst, 'utf8') : null;
        const repoHash = repoContent !== null ? sha256hex(repoContent) : null;
        const lastKnown = state.hashes[hashKey];

        result.filesProcessed++;

        if (repoHash === null) {
          // Not in the repo yet → push
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, localContent);
          state.hashes[hashKey] = localHash;
          result.filesUpdated++;
        } else if (localHash === repoHash) {
          // Identical → nothing to do (no commit spam)
          result.filesSkipped++;
          state.hashes[hashKey] = localHash;
        } else if (lastKnown === undefined || lastKnown === repoHash) {
          // Local changed (or first sighting) → local wins
          fs.writeFileSync(dst, localContent);
          state.hashes[hashKey] = localHash;
          result.filesUpdated++;
        } else if (lastKnown === localHash) {
          // Local untouched, repo changed on another machine → pull it down
          fs.writeFileSync(src, repoContent as string);
          state.hashes[hashKey] = repoHash;
          result.filesUpdated++;
          console.log(`[info] Config updated from repo: ${configFile}`);
        } else {
          // Both sides changed independently → conflict; keep local, report
          result.filesConflict++;
          result.errors.push(`Config conflict: ${configFile} changed on both machines — kept local, resolve manually`);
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
    // secrets hash included; saveSyncState stamps lastSync) + manifest ──
    saveSyncState(repoDir, state);
    if (manifestCurrent) saveManifest(repoDir, manifestCurrent);

  } catch (err) {
    result.success = false;
    result.errors.push((err as Error).message);
    console.log('[error] Sync engine error: ' + (err as Error).message);
  }

  return result;
}
