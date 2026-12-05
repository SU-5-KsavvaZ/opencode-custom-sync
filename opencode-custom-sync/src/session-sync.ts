// ============================================================
// Module 5: session-sync.ts — Session synchronization
// ============================================================
// Fixes applied:
//   🔴1.2  — SQLite files (.db, -wal, -shm) EXCLUDED from sync entirely
//   🟡3.9  — Replaced blocking spin-wait with async setTimeout backoff
//   P0-7   — copyWithRetry is async, all callers properly await it
//   P0-8   — No .bak files created inside OpenCode directory
//   🔴     — copyDirRecursive async (was calling async copyWithRetry without await)
//   C2     — conflict-safe repo→local (content comparison, not fake 'updated_at')
//   C3     — recursive *.json scan of sessionsDir instead of hardcoded
//            session/message/part subdirs (OpenCode v2 stores sessions in
//            SQLite; JSON sessions come from plugins like @tarquinen/opencode-dcp
//            under storage/plugin/dcp/*.json)
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SyncConfig, SyncResult } from './types.js';
import {
  matchesExclude,
  pushCopyFile,
  mergeCopyFile,
  tallyOutcome,
  type OnUnresolvable,
} from './file-sync.js';

/** Directory names never scanned for session files */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.opencode-sync']);

/** File suffixes never synced (SQLite internals) */
function isSqliteFile(name: string): boolean {
  return name.endsWith('.db') || name.endsWith('.db-wal') || name.endsWith('.db-shm');
}

/** Sync conflict copies are never synced */
function isConflictCopy(name: string): boolean {
  return name.includes('.sync-conflict-');
}

/**
 * Recursively collect relative paths of JSON session files under `dir`.
 * Skips SQLite files, .git/node_modules dirs, conflict copies and
 * config exclude patterns.
 */
function listSessionFiles(dir: string, excludes: string[]): string[] {
  const relPaths: string[] = [];

  function scan(currentDir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return; // inaccessible directory — skip silently
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        scan(path.join(currentDir, entry.name));
      } else if (entry.isFile()) {
        if (isSqliteFile(entry.name)) continue;
        if (isConflictCopy(entry.name)) continue;
        if (!entry.name.toLowerCase().endsWith('.json')) continue;
        const rel = path.relative(dir, path.join(currentDir, entry.name));
        if (matchesExclude(rel, excludes)) continue;
        relPaths.push(rel);
      }
    }
  }

  scan(dir);
  return relPaths;
}

/**
 * Sync session JSON files from local sessionsDir into repoDir/sessions,
 * preserving relative subpaths (e.g. plugin/dcp/ses_x.json).
 */
async function syncToRepo(
  localDir: string,
  repoDir: string,
  config: SyncConfig
): Promise<{ copied: number; skipped: number; errors: string[] }> {
  const excludes = config.tracks.workspace?.exclude ?? [];
  const files = listSessionFiles(localDir, excludes);
  const acc = { copied: 0, skipped: 0, conflicts: 0, errors: 0 };

  for (const rel of files) {
    const outcome = pushCopyFile(
      path.join(localDir, rel),
      path.join(repoDir, 'sessions', rel)
    );
    tallyOutcome(outcome, acc);
  }

  const errors: string[] = [];
  if (acc.errors > 0) {
    errors.push(`Failed to copy ${acc.errors} session file(s) to repo`);
  }
  return { copied: acc.copied, skipped: acc.skipped, errors };
}

/**
 * Sync session files from repoDir/sessions back to local sessionsDir.
 * C2: conflict-safe — never overwrites a differing local file.
 * P0-8: no .bak files; conflict copies use .sync-conflict-<ts> suffix.
 */
async function syncFromRepo(
  repoDir: string,
  localDir: string,
  config: SyncConfig
): Promise<{ copied: number; skipped: number; conflicts: number; errors: string[] }> {
  const repoSessionsDir = path.join(repoDir, 'sessions');
  if (!fs.existsSync(repoSessionsDir)) {
    return { copied: 0, skipped: 0, conflicts: 0, errors: [] };
  }

  const excludes = config.tracks.workspace?.exclude ?? [];
  const files = listSessionFiles(repoSessionsDir, excludes);
  const onUnresolvable: OnUnresolvable = config.conflict?.onUnresolvable ?? 'keep-local';
  const acc = { copied: 0, skipped: 0, conflicts: 0, errors: 0 };

  for (const rel of files) {
    const outcome = mergeCopyFile(
      path.join(repoSessionsDir, rel),
      path.join(localDir, rel),
      onUnresolvable
    );
    tallyOutcome(outcome, acc);
  }

  const errors: string[] = [];
  if (acc.errors > 0) {
    errors.push(`Failed to copy ${acc.errors} session file(s) from repo`);
  }
  return { copied: acc.copied, skipped: acc.skipped, conflicts: acc.conflicts, errors };
}

/**
 * Main session sync function.
 * @param localDir — sessions directory (config.tracks.sessionsDir), scanned
 *                   recursively for *.json (SQLite files excluded)
 * @param repoDir — sync repo; sessions live under <repoDir>/sessions
 */
export async function syncSessions(
  localDir: string,
  repoDir: string,
  config: SyncConfig,
  direction: 'local-to-repo' | 'repo-to-local' = 'local-to-repo'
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

  try {
    if (direction === 'local-to-repo') {
      const res = await syncToRepo(localDir, repoDir, config);
      result.filesProcessed = res.copied;
      result.filesUpdated = res.copied;
      result.filesSkipped = res.skipped;
      result.errors = res.errors;
      if (res.errors.length > 0) result.success = false;
    } else {
      const res = await syncFromRepo(repoDir, localDir, config);
      result.filesProcessed = res.copied;
      result.filesUpdated = res.copied;
      result.filesSkipped = res.skipped;
      result.filesConflict = res.conflicts;
      result.errors = res.errors;
      if (res.errors.length > 0) result.success = false;
    }
  } catch (err) {
    result.success = false;
    result.errors.push((err as Error).message);
  }

  return result;
}