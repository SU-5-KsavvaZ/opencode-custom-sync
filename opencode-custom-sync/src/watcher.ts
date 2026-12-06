// ============================================================
// Module 2: watcher.ts — Hybrid file watcher (fs.watch + periodic scan)
// ============================================================
// v2 fixes:
//   🟠5.1  — path.normalize → replace(/\\/g, '/') for cross-platform IGNORE_PATTERNS
//   🟠6.1  — fileHash accepts previousHash, returns it on read error (no false-change)
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

/** File change event */
export interface FileChange {
  filePath: string;
  eventType: 'change' | 'add' | 'rename' | 'delete';
  timestamp: number;
}

/** Files to ignore during watching */
const IGNORE_PATTERNS = [
  /\.git\//,
  /\.sync-state\.json$/,
  /\.opencode-synced\//,
  /\.sync-conflict-/,
  /node_modules\//,
  /\/dist\//,
  /opencode-custom-sync(\/|\\)/,
  /\.(exe|dll|so|o|obj|pyc|class|jar)$/i,
  // SQLite sidecar/journal files — never synced anywhere (see workspace-sync
  // ALWAYS_EXCLUDE and session-sync exclusions); watching them only causes
  // churn. The main .db file is NOT ignored: workspace sync ships it on purpose.
  /\.(db-wal|db-shm|db-journal|sqlite-journal|sqlite-wal|sqlite-shm)$/i,
  // OpenCode's own config — changes here trigger catalog refresh, not real sync changes
  /^.*[/\\]opencode\.json($|\.map$)/i,
  // The sync repo itself — not a workspace file
  /\.opencode-sync(\/|\\)/,
];

/**
 * Compute SHA-256 hash of a file.
 * v2 fix: accepts previousHash, returns it on read error (no false-change)
 */
export function fileHash(filePath: string, previousHash?: string): string {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return previousHash ?? '';
  }
}

/**
 * Check if a file path should be ignored.
 */
export function shouldIgnore(filePath: string): boolean {
  // v2 fix: normalize backslashes for cross-platform matching
  const normalized = path.normalize(filePath).replace(/\\/g, '/');
  return IGNORE_PATTERNS.some(pattern => pattern.test(normalized));
}

/**
 * Recursively list all files under a directory.
 */
function listFiles(dir: string, files: string[] = []): string[] {
  if (!fs.existsSync(dir)) return files;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (shouldIgnore(fullPath)) continue;
        listFiles(fullPath, files);
      } else if (entry.isFile() && !shouldIgnore(fullPath)) {
        files.push(fullPath);
      }
    }
  } catch {
    // Skip inaccessible directories
  }
  return files;
}

/**
 * Start file watchers on given directories.
 * Hybrid approach: fs.watch for immediate change detection +
 * periodic scan (every 2 min) to catch NEW files that fs.watch misses on Windows.
 *
 * @param dirs — Directories to watch
 * @param onChange — Callback when files change (debounced)
 * @param intervalMs — Debounce delay for fs.watch events (default 1000)
 * @param scanIntervalMs — Periodic scan interval for new files (default 120000 = 2 min)
 */
export function startWatcher(
  dirs: string[],
  onChange: (changes: FileChange[]) => void,
  intervalMs: number = 1_000,
  scanIntervalMs: number = 120_000
): () => void {
  // Track file hashes for change detection
  const hashIndex = new Map<string, string>();
  // Track pending changes (de-duplicated)
  const pendingChanges = new Set<string>();
  // Debounce timer
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  // Periodic scan timer
  let scanTimer: ReturnType<typeof setInterval> | null = null;
  // fs.watch handles
  const watchHandles: ReturnType<typeof fs.watch>[] = [];
  // Cooldown flag: skip events for 3s after a sync completes
  let cooldownUntil = 0;
  // Track which directories are workspace (for scan mode)
  const workspaceDirs = new Set<string>();

  /**
   * Build a list of changed/deleted files based on hash comparison.
   */
  function collectChanges(): FileChange[] {
    const changes: FileChange[] = [];
    for (const filePath of pendingChanges) {
      const exists = fs.existsSync(filePath);
      // CR-27: pass the known hash — same bug class as CR-25. Without
      // prevHash, an existing-but-unreadable file (OneDrive placeholder
      // offline, AV lock) hashed to '' and fired a false 'change' event;
      // the hashIndex entry was then DELETED (see below), turning the next
      // scan's 'change' into a spurious 'add' as well.
      const prevHash = hashIndex.get(filePath);
      const currentHash = exists ? fileHash(filePath, prevHash) : '';

      // M4: new files (prevHash === undefined) must fire an 'add' event —
      // previously they were silently dropped until the next periodic scan.
      if (!exists) {
        changes.push({
          filePath,
          eventType: 'delete',
          timestamp: Date.now(),
        });
      } else if (prevHash === undefined || prevHash !== currentHash) {
        changes.push({
          filePath,
          eventType: prevHash === undefined ? 'add' : 'change',
          timestamp: Date.now(),
        });
      }

      // Update hash index
      if (exists && currentHash) {
        hashIndex.set(filePath, currentHash);
      } else {
        hashIndex.delete(filePath);
      }
    }
    pendingChanges.clear();
    return changes;
  }

  /**
   * Start watching a single directory recursively with fs.watch.
   */
  function watchDirectory(dir: string): void {
    try {
      if (!fs.existsSync(dir)) return;

      const handle = fs.watch(dir, { recursive: true }, (eventType, filename) => {
        // Skip during cooldown (3s after last sync)
        if (Date.now() < cooldownUntil) return;

        if (!filename) return;

        const fullPath = path.join(dir, filename.toString());

        // Skip ignored paths
        if (shouldIgnore(fullPath)) return;

        // Skip sync artifacts
        if (fullPath.includes('.sync-state.json') || fullPath.includes('.opencode-synced')) return;

        // Only track files (skip directories)
        try {
          if (fs.statSync(fullPath).isDirectory()) return;
        } catch {
          // File was deleted before stat
          pendingChanges.add(fullPath);
          return;
        }

        pendingChanges.add(fullPath);

        // Debounce: wait for burst of events to settle
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          const changes = collectChanges();
          if (changes.length > 0) {
            // Extend cooldown to cover sync execution
            cooldownUntil = Date.now() + 3_000;
            onChange(changes);
          } else {
            // No actual changes — still extend cooldown briefly
            // to break potential feedback loops (catalog refresh, etc.)
            if (Date.now() > cooldownUntil) {
              cooldownUntil = Date.now() + 3_000;
            }
          }
        }, intervalMs);
      });

      watchHandles.push(handle);
    } catch {
      console.log('[error] Watcher failed to start for ' + dir);
    }
  }

  /**
   * Periodic scan: find new/changed/deleted files by comparing hash index.
   * Runs every 2 minutes to catch files that fs.watch missed (common on Windows).
   */
  function scanForChanges(): void {
    // Skip scan during cooldown
    if (Date.now() < cooldownUntil) return;

    const currentFiles = new Set<string>();
    const newFiles: FileChange[] = [];

    for (const dir of dirs) {
      const files = listFiles(dir);
      for (const filePath of files) {
        currentFiles.add(filePath);
        // CR-25: pass the known hash so a read failure (OneDrive placeholder
        // offline, AV lock) returns prevHash instead of '' — otherwise a
        // temporarily unreadable file fires a false 'change' event and the
        // '' poisons hashIndex until the file becomes readable again.
        const prevHash = hashIndex.get(filePath);
        const currentHash = fileHash(filePath, prevHash);

        // New file or changed file
        if (prevHash === undefined || prevHash !== currentHash) {
          newFiles.push({
            filePath,
            eventType: prevHash === undefined ? 'add' : 'change',
            timestamp: Date.now(),
          });
          hashIndex.set(filePath, currentHash);
        }
      }
    }

    // Find deleted files
    for (const filePath of hashIndex.keys()) {
      if (!currentFiles.has(filePath)) {
        // CR-22 (CODE-REVIEW-4): a file that STILL EXISTS but is missing from
        // the scan is not a deletion. listFiles() returns [] when a watched
        // directory cannot be read (OneDrive placeholder offline, AV lock,
        // permissions) — without this check one unreadable directory would
        // mass-report every known file as deleted, and the deletions would
        // propagate to ALL machines (tombstones + repo copies removed).
        // collectChanges() already has the equivalent existsSync guard; the
        // periodic scan needs its own.
        try {
          if (fs.existsSync(filePath)) continue; // unreadable now ≠ deleted
        } catch { /* treat as gone */ }
        newFiles.push({
          filePath,
          eventType: 'delete',
          timestamp: Date.now(),
        });
        hashIndex.delete(filePath);
      }
    }

    if (newFiles.length > 0) {
      // Extend cooldown to cover sync execution
      cooldownUntil = Date.now() + 3_000;
      onChange(newFiles);
    }
  }

  // Start watching all directories
  for (const dir of dirs) {
    watchDirectory(dir);
  }

  // Start periodic scan for new files
  scanTimer = setInterval(scanForChanges, scanIntervalMs);

  /** Stop all watchers and timers */
  function stop(): void {
    for (const handle of watchHandles) {
      handle.close();
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    if (scanTimer) clearInterval(scanTimer);
    // NOTE: do NOT call onChange([]) here — it triggers a no-op sync
    // which creates a feedback loop on Windows
  }

  return stop;
}
