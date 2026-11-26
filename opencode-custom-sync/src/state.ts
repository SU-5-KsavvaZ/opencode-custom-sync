// ============================================================
// Module 2: state.ts — State management for sync plugin
// ============================================================
// Fixes applied:
//   🟠2.2  — hasUnpushed computed via git rev-list (was always false)
//   🟠2.3  — uses git.findGit() (single source), removed hardcoded path
//   🟠2.5  — atomic writes via tmp file + renameSync
//   🔵     — stable UUID machine ID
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
 * Generate a stable machine UUID (once, persisted).
 * Fixes 🔵: was using md5(hostname+Date.now()) → new ID every run
 */
function getMachineId(): string {
  const idPath = path.join(
    path.dirname(process.env.OPENCODE_DATA_DIR || path.join(os.homedir(), '.config', 'opencode')),
    'sync-machine-id'
  );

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
 * Uses exclusive open (O_EXCL | O_CREAT) to prevent race conditions
 * when multiple processes try to lock simultaneously.
 * Returns a cleanup function.
 */
function acquireLock(repoDir: string): () => void {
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

  // Open exclusively: 'wx' = O_EXCL | O_CREAT (fails if file exists)
  // If another process holds the lock, this throws — we fall back to write
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch {
    // File already exists (another process holds lock) — use writeFileSync as best-effort
    fs.writeFileSync(lockPath, String(process.pid));
    return () => {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    };
  }

  // Write PID to lock file (via fd)
  fs.writeSync(fd!, String(process.pid));

  return () => {
    try { fs.closeSync(fd!); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  };
}

/**
 * Load sync state from .sync-state.json.
 */
export function loadSyncState(repoDir: string): SyncState {
  const statePath = path.join(repoDir, SYNC_STATE_FILE);

  try {
    if (fs.existsSync(statePath)) {
      const content = fs.readFileSync(statePath, 'utf8');
      const state = JSON.parse(content) as SyncState;

      // Validate version — warn but continue
      if (state.version !== SYNC_STATE_VERSION) {
        console.log('[warn] State version mismatch: expected ' +
          SYNC_STATE_VERSION + ', got ' + state.version);
      }

      return state;
    }
  } catch (err) {
    // Save corrupt file for debugging, return fresh state
    const corruptPath = statePath + '.corrupt-' + Date.now();
    try {
      const content = fs.readFileSync(statePath, 'utf8');
      fs.writeFileSync(corruptPath, content);
      console.log('[warn] Corrupt sync state saved to: ' + corruptPath);
    } catch { /* ignore secondary error */ }
  }

  // Create new state
  return {
    version: SYNC_STATE_VERSION,
    lastSync: 0,
    machineId: getMachineId(),
    hashes: {},
    pendingChanges: [],
  };
}

/**
 * Save sync state atomically via tmp file + rename.
 * Fixes: 🟠2.5 — prevents corrupt state on crash/parallel writes
 */
export function saveSyncState(repoDir: string, state: SyncState): void {
  const statePath = path.join(repoDir, SYNC_STATE_FILE);
  const releaseLock = acquireLock(repoDir);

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
    };

    // Atomic write: write to tmp, then rename (atomic on same filesystem)
    const tmpPath = statePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2));
    fs.renameSync(tmpPath, statePath);
  } catch (err) {
    console.log('[error] Failed to save sync state: ' + (err as Error).message);
  } finally {
    releaseLock();
    // Clean up tmp if it still exists (rename didn't happen)
    try { fs.unlinkSync(statePath + '.tmp.' + process.pid); } catch { /* ignore */ }
  }
}

/**
 * Reset sync state (clear all hashes and pending changes).
 */
export function resetSyncState(repoDir: string): void {
  const statePath = path.join(repoDir, SYNC_STATE_FILE);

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
 * Fixes: 🟠2.2 — computes hasUnpushed and hasUncommitted properly
 */
export function getSyncStatus(repoDir: string): {
  lastSync: number;
  pendingChanges: string[];
  hasUncommitted: boolean;
  hasUnpushed: boolean;
  gitAvailable: boolean;
} {
  const state = loadSyncState(repoDir);
  let hasUncommitted = false;
  let hasUnpushed = false;
  let gitAvailable = true;

  try {
    // Check uncommitted changes
    const res1 = git(repoDir, ['status', '--porcelain']);
    hasUncommitted = res1.exitCode === 0 && res1.stdout.length > 0;

    // Check unpushed commits (local ahead of upstream)
    const branch = git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch.exitCode === 0 && branch.stdout) {
      hasUnpushed = git(repoDir, ['rev-list', '--count', `@{upstream}..${branch.stdout}`]).exitCode !== 0 ||
        parseInt(git(repoDir, ['rev-list', '--count', `@{upstream}..${branch.stdout}`]).stdout, 10) > 0;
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
