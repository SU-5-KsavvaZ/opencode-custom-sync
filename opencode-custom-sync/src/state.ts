// ============================================================
// Module 2: state.ts — State management for sync plugin
// ============================================================
// Fixes applied:
//   🟠2.2  — hasUnpushed computed via git rev-list (was always false)
//   🟠2.3  — uses git.findGit() (single source), removed hardcoded path
//   🟠2.5  — atomic writes via tmp file + renameSync
//   🔵     — stable UUID machine ID
//   🟠2.2  — exclusive lock: null on failure, skip sync (no fallback overwrite)
//   🟠2.3  — lock failure re-thrown to caller
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import type { SyncState } from './types.js';
import { SYNC_STATE_VERSION, SYNC_STATE_FILE } from './types.js';
import { findGit, git } from './git.js';

const LOCK_FILE = '.sync-state.lock';

/**
 * P0-3: Ensure the state directory exists inside .git/ (not in working tree).
 * State files (.sync-state.json, .sync-state.lock) are stored here
 * so they never appear in git status or get committed.
 * Returns the repoDir unchanged if .git/opencode-sync already exists.
 */
export function ensureStateDir(repoDir: string): void {
  const gitDir = path.join(repoDir, '.git');
  const stateDir = path.join(gitDir, 'opencode-sync');
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    // P0-3: Add state patterns to .git/info/exclude (doesn't touch user's .gitignore)
    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    // P0-6: *.enc must NOT be excluded — encrypted secrets are committed to the repo
    const patterns = '\n# BEGIN opencode-sync\n' +
      '.sync-state.json\n' +
      '.sync-state.lock\n' +
      '.sync-state.lock.*\n' +
      '*.sync-conflict-*\n' +
      '.tools-registered-*\n' +
      // CR-9: manifest.json normally lives in .git/opencode-sync/ (never
      // committed); this guard covers the working-tree fallback path so it
      // can never be committed by `git add -A`.
      'manifest.json\n' +
      'manifest.json.*\n' +
      '# END opencode-sync\n';
    try {
      if (fs.existsSync(excludePath)) {
        const existing = fs.readFileSync(excludePath, 'utf8');
        if (!existing.includes('# BEGIN opencode-sync')) {
          fs.appendFileSync(excludePath, patterns);
        }
      } else {
        fs.writeFileSync(excludePath, patterns);
      }
    } catch { /* best effort */ }
  } catch { /* best effort */ }
}

/**
 * P0-3: Get the state file path — inside .git/opencode-sync/ if possible,
 * otherwise falls back to repoDir (for repos without .git yet).
 */
function getStatePath(repoDir: string): string {
  const gitStateDir = path.join(repoDir, '.git', 'opencode-sync');
  if (fs.existsSync(gitStateDir)) return path.join(gitStateDir, SYNC_STATE_FILE);
  // Fallback: inside repoDir (before .git is created)
  return path.join(repoDir, SYNC_STATE_FILE);
}

/**
 * Generate a stable machine UUID (once, persisted).
 * P1-8: Fixed path — was using non-existent OPENCODE_DATA_DIR env var.
 * Now stores in configDir/sync-machine-id.
 */
export function getMachineId(configDir: string): string {
  const idPath = path.join(configDir, 'sync-machine-id');

  try {
    if (fs.existsSync(idPath)) {
      const stored = fs.readFileSync(idPath, 'utf8').trim();
      if (stored.length === 36) return stored; // valid UUID
    }
  } catch { /* ignore */ }

  // Generate new UUID v4
  const id = crypto.randomUUID();

  // Persist it
  try {
    fs.writeFileSync(idPath, id + '\n');
  } catch { /* best effort */ }

  return id;
}

/**
 * Acquire a file lock for atomic operations.
 * Returns a cleanup function, or null if lock acquisition failed.
 */
function acquireLock(repoDir: string): (() => void) | null {
  const lockPath = path.join(repoDir, LOCK_FILE);

  // Ensure repoDir exists
  try { fs.mkdirSync(repoDir, { recursive: true }); } catch { /* ignore */ }

  // Clean up stale lock (>5 minutes old)
  try {
    const stats = fs.statSync(lockPath);
    if (Date.now() - stats.mtimeMs > 5 * 60 * 1000) {
      fs.unlinkSync(lockPath);
    }
  } catch { /* no lock file yet */ }

  // v2 fix: if lock file exists and is not stale, return null (another process holds it)
  try {
    const stats = fs.statSync(lockPath);
    if (Date.now() - stats.mtimeMs < 5 * 60 * 1000) {
      return null; // lock held by another process, don't overwrite
    }
    // Stale lock — remove it
    fs.unlinkSync(lockPath);
  } catch {
    /* no lock file yet */
  }

  // Write PID to lock file
  fs.writeFileSync(lockPath, String(process.pid));

  return () => {
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  };
}

/**
 * Load sync state from .sync-state.json.
 * P0-3: State stored in .git/opencode-sync/ (inside .git, not in working tree).
 * P1-8: Accepts configDir for machineId; returns fresh state only on corrupt JSON
 * (not on missing file — that's normal for first run).
 */
export function loadSyncState(repoDir: string, configDir: string): SyncState {
  ensureStateDir(repoDir);
  const statePath = getStatePath(repoDir);

  try {
    if (fs.existsSync(statePath)) {
      const content = fs.readFileSync(statePath, 'utf8');
      const raw = JSON.parse(content) as Partial<SyncState>;

      // P1-8: Validate version — warn but continue
      if (raw.version !== SYNC_STATE_VERSION) {
        console.log('[warn] State version mismatch: expected ' +
          SYNC_STATE_VERSION + ', got ' + String(raw.version));
      }

      // Normalize: a state file from an older version (or a hand-edited one) may
      // lack fields the sync cycle writes into. Without this, `state.hashes[k]=`
      // and `state.pendingChanges.slice()` throw TypeError and kill the cycle.
      return {
        version: typeof raw.version === 'number' ? raw.version : SYNC_STATE_VERSION,
        lastSync: typeof raw.lastSync === 'number' ? raw.lastSync : 0,
        machineId: typeof raw.machineId === 'string' && raw.machineId ? raw.machineId : getMachineId(configDir),
        hashes: raw.hashes && typeof raw.hashes === 'object' ? raw.hashes : {},
        remoteCommit: typeof raw.remoteCommit === 'string' ? raw.remoteCommit : undefined,
        pendingChanges: Array.isArray(raw.pendingChanges) ? raw.pendingChanges : [],
        appliedTombstones: Array.isArray(raw.appliedTombstones) ? raw.appliedTombstones : [],
      };
    }
  } catch (err) {
    // P1-8: Corrupt JSON — save for debugging, return fresh state
    const corruptPath = statePath + '.corrupt-' + Date.now();
    try {
      const content = fs.readFileSync(statePath, 'utf8');
      fs.writeFileSync(corruptPath, content);
      console.log('[warn] Corrupt sync state saved to: ' + corruptPath);
    } catch { /* ignore secondary error */ }
    // Return fresh state — but machineId still needs configDir
  }

  // Create new state
  return {
    version: SYNC_STATE_VERSION,
    lastSync: 0,
    machineId: getMachineId(configDir),
    hashes: {},
    pendingChanges: [],
    appliedTombstones: [],
  };
}

/**
 * Save sync state atomically via tmp file + rename.
 * P0-3: State stored in .git/opencode-sync/ (inside .git, not in working tree).
 * P1-8: Lock held for entire write operation.
 */
export function saveSyncState(repoDir: string, state: SyncState): void {
  // P0-3: Ensure state dir exists inside .git/
  ensureStateDir(repoDir);

  const statePath = getStatePath(repoDir);
  const lockDir = path.dirname(statePath);
  if (!fs.existsSync(lockDir)) fs.mkdirSync(lockDir, { recursive: true });
  const releaseLock = acquireLock(repoDir);
  if (!releaseLock) {
    console.log('[error] Failed to acquire lock — skipping save');
    throw new Error('failed to acquire lock');
  }

  try {
    // Update timestamps
    state.lastSync = Date.now();

    // Sanitize state for JSON
    const sanitized = {
      version: state.version,
      lastSync: state.lastSync,
      machineId: state.machineId,
      hashes: state.hashes,
      remoteCommit: state.remoteCommit,
      pendingChanges: state.pendingChanges.slice(0, 100),
      // CR-26: cap aligned with the tombstone journal's hard cap (MAX_ENTRIES
      // = 2000 in deletions.ts). Live markers can never exceed the journal
      // size, so this truncation only drops markers of PRUNED tombstones —
      // the old 500 cap lost markers of still-alive tombstones, which were
      // then re-processed (and re-reported as offline-skipped) every cycle
      // for up to 30 days until the journal pruned them.
      appliedTombstones: (state.appliedTombstones ?? []).slice(-2000),
    };

    // Atomic write: write to tmp, then rename (atomic on same filesystem)
    const tmpPath = statePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2));
    fs.renameSync(tmpPath, statePath);
  } catch (err) {
    console.log('[error] Failed to save sync state: ' + (err as Error).message);
    // Re-throw lock failures so caller knows sync failed
    if ((err as Error).message.includes('failed to acquire lock')) {
      throw err;
    }
  } finally {
    if (releaseLock) releaseLock();
    // Clean up tmp if it still exists (rename didn't happen)
    try { fs.unlinkSync(statePath + '.tmp.' + process.pid); } catch { /* ignore */ }
  }
}

/**
 * Reset sync state (clear all hashes and pending changes).
 * P0-3: State stored in .git/opencode-sync/.
 */
export function resetSyncState(repoDir: string): void {
  ensureStateDir(repoDir);
  const statePath = getStatePath(repoDir);

  try {
    if (fs.existsSync(statePath)) {
      fs.unlinkSync(statePath);
      console.log('[info] Sync state reset.');
    }
  } catch (err) {
    console.log('[error] Failed to reset sync state: ' + (err as Error).message);
  }
}

/**
 * Get current status information.
 * P0-3, P1-8: Updated to work with state in .git/opencode-sync/.
 */
export function getSyncStatus(repoDir: string, configDir?: string): {
  lastSync: number;
  pendingChanges: string[];
  hasUncommitted: boolean;
  hasUnpushed: boolean;
  gitAvailable: boolean;
} {
  // P1-8: Pass configDir for machineId in loadSyncState
  const state = loadSyncState(repoDir, configDir || '');
  let hasUncommitted = false;
  let hasUnpushed = false;
  let gitAvailable = true;

  try {
    // Check uncommitted changes
    const res1 = git(repoDir, ['status', '--porcelain']);
    hasUncommitted = res1.exitCode === 0 && res1.stdout.length > 0;

    // Check unpushed commits (local ahead of upstream)
    const branch = git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch.exitCode === 0 && branch.stdout && branch.stdout !== 'HEAD') {
      // Bug 6: only report "unpushed" when an upstream actually exists.
      // Previously a missing upstream made rev-list fail and we reported true.
      const hasUpstream = git(repoDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
      if (hasUpstream.exitCode === 0 && hasUpstream.stdout) {
        // CR-4 (CODE-REVIEW-2): count commits AHEAD of upstream, not the whole
        // upstream history. `rev-list --count @{upstream}` counts every commit
        // reachable from upstream (always > 0), so hasUnpushed was always true.
        const upstreamCount = git(repoDir, ['rev-list', '--count', '@{upstream}..HEAD']);
        hasUnpushed = upstreamCount.exitCode === 0 && parseInt(upstreamCount.stdout, 10) > 0;
      }
      // no upstream → nothing is tracked anywhere; report false, not a lie
    } else {
      // No HEAD — git might not be initialized
      gitAvailable = false;
    }
  } catch {
    gitAvailable = false;
  }

  return {
    lastSync: state.lastSync,
    pendingChanges: state.pendingChanges,
    hasUncommitted,
    hasUnpushed,
    gitAvailable,
  };
}
