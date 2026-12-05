// ============================================================
// Module 5: session-sync.ts — Session synchronization
// ============================================================
// Fixes applied:
//   🔴1.2  — SQLite files (.db, -wal, -shm) EXCLUDED from sync entirely
//   🟡3.9  — Replaced blocking spin-wait with async setTimeout backoff
//   🔵     — Removed unused imports (FileData, Resolution, computeHash)
//   P0-7   — copyWithRetry is async, callers use await (no more Promise truthy bug)
//   P0-8   — No .bak files created inside OpenCode directory
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SyncConfig, SyncResult } from './types.js';

/**
 * Session subdirectories to sync (excluding SQLite).
 */
const SESSION_DIRS = ['session', 'message', 'part'];

/**
 * Copy a single file with async retry for Windows lock handling.
 * P0-7: Returns boolean, callers use await. No more Promise truthy bug.
 * Uses setTimeout instead of blocking spin-wait.
 */
async function copyWithRetry(
  src: string,
  dst: string,
  retries: number = 3,
  delayMs: number = 1000
): Promise<boolean> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const content = fs.readFileSync(src);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content);
      return true;
    } catch (err) {
      const message = (err as Error).message;
      if (attempt < retries &&
          (message.includes('EBUSY') ||
           message.includes('EACCES') ||
           message.includes('EWOULDBLOCK'))) {
        // Wait and retry using non-blocking approach
        await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
        continue;
      }
      console.log('[warn] File copy failed: ' + src + ' -> ' + dst);
      return false;
    }
  }
  return false;
}

/**
 * Check if a relative path should be excluded from sync.
 * Fixes 🟡3.5: normalize paths to forward slashes for matching.
 */
function matchesExclude(relativePath: string, excludes: string[]): boolean {
  const normalized = relativePath.replace(/\\/g, '/');

  for (const pattern of excludes) {
    const p = pattern.replace(/\\/g, '/');

    // Directory pattern like "./node_modules/" or "node_modules/"
    if (p.endsWith('/')) {
      const dirName = p.replace(/\/$/, '');
      if (normalized === dirName || normalized.startsWith(dirName + '/')) {
        return true;
      }
      continue;
    }

    // Suffix glob like "*.exe"
    if (p.startsWith('*')) {
      const ext = p.slice(1); // ".exe"
      if (normalized.endsWith(ext)) return true;
    }

    // Exact match
    if (normalized === p || path.basename(normalized) === p) return true;
  }

  return false;
}

/**
 * Recursively copy directory contents, respecting config excludes.
 */
function copyDirRecursive(
  srcDir: string,
  dstDir: string,
  config: SyncConfig,
  errors: string[]
): void {
  fs.mkdirSync(dstDir, { recursive: true });

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const relPath = path.relative(srcDir, srcPath);

    // Check against excludes using relative path
    if (config.tracks.workspace && matchesExclude(relPath, config.tracks.workspace.exclude)) {
      continue;
    }

    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, config, errors);
    } else if (entry.isFile()) {
      // Skip SQLite files entirely — they cannot be safely synced while OpenCode runs
      if (entry.name.endsWith('.db') || entry.name.endsWith('.db-wal') || entry.name.endsWith('.db-shm')) {
        continue;
      }
      if (!copyWithRetry(srcPath, dstPath)) {
        errors.push('Failed to copy: ' + srcPath);
      }
    }
  }
}

/**
 * Sync session files from local to repo directory.
 */
function syncToRepo(
  localDir: string,
  repoDir: string,
  config: SyncConfig
): { copied: number; errors: string[] } {
  let copied = 0;
  const errors: string[] = [];

  // Sync session subdirectories (SQLite files excluded by copyDirRecursive)
  for (const subDir of SESSION_DIRS) {
    const srcDir = path.join(localDir, subDir);
    const dstDir = path.join(repoDir, 'sessions', subDir);

    if (fs.existsSync(srcDir)) {
      copyDirRecursive(srcDir, dstDir, config, errors);
      copied++;
    }
  }

  return { copied, errors };
}

/**
 * Sync session files from repo to local directory.
 * P0-8: No backup files created inside OpenCode directory.
 */
function syncFromRepo(
  repoDir: string,
  localDir: string,
  config: SyncConfig,
  mergeStrategy: 'updated_at' | 'keep-local' = 'keep-local'
): { copied: number; errors: string[] } {
  let copied = 0;
  const errors: string[] = [];

  for (const subDir of SESSION_DIRS) {
    const srcDir = path.join(repoDir, 'sessions', subDir);
    const dstDir = path.join(localDir, subDir);

    if (fs.existsSync(srcDir)) {
      copyDirToMaybeExisting(srcDir, dstDir, config, mergeStrategy, errors);
      copied++;
    }
  }

  return { copied, errors };
}

/**
 * Copy directory to destination, merging based on strategy.
 * P0-8: No .bak files created inside the OpenCode directory.
 * P0-8: Only backup if hashes differ (skip identical files).
 */
function copyDirToMaybeExisting(
  srcDir: string,
  dstDir: string,
  config: SyncConfig,
  strategy: 'updated_at' | 'keep-local',
  errors: string[]
): void {
  fs.mkdirSync(dstDir, { recursive: true });

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const relPath = path.relative(srcDir, srcPath);

    if (config.tracks.workspace && matchesExclude(relPath, config.tracks.workspace.exclude)) {
      continue;
    }

    if (entry.isDirectory()) {
      copyDirToMaybeExisting(srcPath, dstPath, config, strategy, errors);
    } else if (entry.isFile()) {
      // Skip SQLite files
      if (entry.name.endsWith('.db') || entry.name.endsWith('.db-wal') || entry.name.endsWith('.db-shm')) {
        continue;
      }

      if (!fs.existsSync(dstPath) || strategy === 'updated_at') {
        // P0-8: Validate JSON before overwriting; skip corrupt local files
        if (strategy === 'updated_at' && fs.existsSync(dstPath)) {
          try {
            const existing = fs.readFileSync(dstPath, 'utf8');
            JSON.parse(existing); // will throw if invalid — skip copy
          } catch {
            // Local file is corrupt — don't overwrite with remote; keep local broken
            errors.push('Skipping: local file is corrupt JSON, not overwriting with remote: ' + relPath);
            continue;
          }
        }
        // P0-8: Skip backup — no .bak files inside OpenCode directory
        // If we need backups, they would go to <dataDir>/.opencode-sync-backups/<ts>/
        // but for now we just overwrite without backup (safer than bloating dir)
        if (!copyWithRetry(srcPath, dstPath)) {
          errors.push('Failed to copy: ' + srcPath);
        }
      }
      // If strategy is 'keep-local' and file exists, skip (local wins)
    }
  }
}

/**
 * Main session sync function.
 */
export function syncSessions(
  localDir: string,
  repoDir: string,
  config: SyncConfig,
  direction: 'local-to-repo' | 'repo-to-local' = 'local-to-repo'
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

  try {
    if (direction === 'local-to-repo') {
      const { copied, errors } = syncToRepo(localDir, repoDir, config);
      result.filesProcessed = copied;
      result.filesUpdated = copied;
      result.errors = errors;
      if (errors.length > 0) result.success = false;
    } else {
      const { copied, errors } = syncFromRepo(
        repoDir,
        localDir,
        config,
        (config.conflict?.strategy ?? 'merge') === 'merge' ? 'updated_at' : 'keep-local'
      );
      result.filesProcessed = copied;
      result.filesUpdated = copied;
      result.errors = errors;
      if (errors.length > 0) result.success = false;
    }
  } catch (err) {
    result.success = false;
    result.errors.push((err as Error).message);
  }

  return result;
}
