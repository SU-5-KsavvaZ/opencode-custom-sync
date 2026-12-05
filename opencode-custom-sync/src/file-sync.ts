// ============================================================
// Module: file-sync.ts — shared conflict-safe file copy logic
// ============================================================
// Fixes C1/C2 from REWIEW.md:
//   - repo→local copies are conflict-safe (content comparison, no blind overwrite)
//   - identical files are never rewritten (no mtime churn → no watcher loops)
//   - conflict copies (<name>.sync-conflict-<ts>) are deduplicated per file
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Outcome of a single file copy operation */
export type CopyOutcome =
  | 'copied'          // written to dst (was missing or keep-remote overwrite)
  | 'skipped'         // dst identical to src — nothing written
  | 'kept-local'      // conflict: local kept, remote saved as conflict copy (or dropped)
  | 'kept-remote'     // conflict: local overwritten with remote (keep-remote)
  | 'failed';         // I/O error

export type OnUnresolvable = 'keep-local' | 'keep-remote' | 'skip';

/**
 * Check if a relative path matches any exclude pattern.
 * Supports: directory patterns ("node_modules/"), suffix globs ("*.exe"),
 * mid-globs (".sync-conflict-*"), exact match on relative path or basename.
 * All patterns are normalized to forward slashes.
 */
export function matchesExclude(relativePath: string, excludes: string[]): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const baseName = normalized.split('/').pop() || '';

  for (const pattern of excludes) {
    const p = pattern.replace(/\\/g, '/').trim();
    if (!p) continue;

    // Directory pattern: "node_modules/" or "./node_modules/"
    if (p.endsWith('/')) {
      const dirName = p.replace(/^\.?\//, '').replace(/\/$/, '');
      if (!dirName) continue;
      if (normalized === dirName || normalized.startsWith(dirName + '/') ||
          baseName === dirName) {
        return true;
      }
      continue;
    }

    // Suffix glob: "*.exe" → match suffix of full path or basename
    if (p.startsWith('*') && !p.slice(1).includes('*')) {
      const suffix = p.slice(1);
      if (normalized.endsWith(suffix) || baseName.endsWith(suffix)) return true;
      continue;
    }

    // Mid glob: ".sync-conflict-*", "*.bak.*" → match basename by regex
    if (p.includes('*')) {
      const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const re = new RegExp('^' + escaped + '$');
      if (re.test(baseName) || re.test(normalized)) return true;
      continue;
    }

    // Exact match (relative path or basename)
    if (normalized === p || baseName === p) return true;
  }

  return false;
}

/** Read a file as Buffer; returns null if unreadable/missing. */
function readBuf(p: string): Buffer | null {
  try {
    return fs.readFileSync(p);
  } catch {
    return null;
  }
}

/** True if a file with the given base name plus '.sync-conflict-' prefix exists in dir. */
function hasExistingConflictCopy(dir: string, baseName: string): boolean {
  try {
    const prefix = baseName + '.sync-conflict-';
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(prefix)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * Push-mode copy (local→repo): overwrite dst, but skip the write when
 * contents are identical (avoids mtime churn and needless watcher/sync cycles).
 */
export function pushCopyFile(srcFile: string, dstFile: string): CopyOutcome {
  const srcBuf = readBuf(srcFile);
  if (srcBuf === null) return 'failed';

  const dstBuf = readBuf(dstFile);
  if (dstBuf !== null && dstBuf.equals(srcBuf)) return 'skipped';

  try {
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.writeFileSync(dstFile, srcBuf);
    return 'copied';
  } catch {
    return 'failed';
  }
}

/**
 * Merge-mode copy (repo→local): NEVER blindly overwrite a local file.
 *  - dst missing            → copy from src ('copied')
 *  - contents identical     → skip ('skipped')
 *  - contents differ        → apply onUnresolvable:
 *      keep-local  → keep local; save remote as <name>.sync-conflict-<ts>
 *                    (only if no conflict copy exists yet for this file)
 *      keep-remote → overwrite local with remote
 *      skip        → keep local, write nothing
 */
export function mergeCopyFile(
  srcFile: string,
  dstFile: string,
  onUnresolvable: OnUnresolvable
): CopyOutcome {
  const srcBuf = readBuf(srcFile);
  if (srcBuf === null) return 'failed';

  const dstBuf = readBuf(dstFile);

  // dst missing → plain add
  if (dstBuf === null) {
    try {
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.writeFileSync(dstFile, srcBuf);
      return 'copied';
    } catch {
      return 'failed';
    }
  }

  // identical → skip without writing (no mtime churn)
  if (dstBuf.equals(srcBuf)) return 'skipped';

  // real conflict
  switch (onUnresolvable) {
    case 'keep-remote': {
      try {
        fs.writeFileSync(dstFile, srcBuf);
        return 'kept-remote';
      } catch {
        return 'failed';
      }
    }
    case 'keep-local': {
      // Save the remote version once (deduplicated) so the user can recover it
      if (!hasExistingConflictCopy(path.dirname(dstFile), path.basename(dstFile))) {
        try {
          const conflictPath = dstFile + '.sync-conflict-' + Date.now();
          fs.writeFileSync(conflictPath, srcBuf);
        } catch { /* best effort — local file is safe regardless */ }
      }
      return 'kept-local';
    }
    case 'skip':
    default:
      return 'kept-local';
  }
}

/** Count how outcomes map onto SyncResult-style counters. */
export function tallyOutcome(
  outcome: CopyOutcome,
  acc: { copied: number; skipped: number; conflicts: number; errors: number }
): void {
  switch (outcome) {
    case 'copied':
    case 'kept-remote':
      acc.copied++;
      break;
    case 'skipped':
      acc.skipped++;
      break;
    case 'kept-local':
      acc.conflicts++;
      break;
    case 'failed':
      acc.errors++;
      break;
  }
}