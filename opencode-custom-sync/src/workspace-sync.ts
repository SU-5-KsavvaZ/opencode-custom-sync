// ============================================================
// Module 6: workspace-sync.ts — Workspace directory synchronization
// ============================================================
// Fixes applied:
//   🟡3.5  — Glob matching on relative paths (not basenames), normalized /
//   🟡3.7  — .gitignore managed via BEGIN/END markers, never overwrites user rules
//   🔵     — Removed hardcoded paths, cleaned unused imports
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

/** Files to always exclude from workspace sync */
const ALWAYS_EXCLUDE = [
  'node_modules/',
  '*.exe',
  '*.dll',
  '*.so',
  '*.o',
  '*.obj',
  '*.pyc',
  '*.class',
  '.git/',
  '.svn/',
  '*.log',
  'opencode-custom-sync/',
  // L5: transient SQLite sidecar files — never sync (inconsistent snapshots)
  '*.db-wal',
  '*.db-shm',
  // Sync conflict copies must not propagate back into the repo.
  // N2: pattern must match '<name>.sync-conflict-<ts>' (suffix glob),
  // not files merely *starting* with '.sync-conflict-'.
  '*.sync-conflict-*',
];

/**
 * Exclude patterns for the plugins-dir sync (independent of workspace excludes).
 * Conflict copies are excluded so they never propagate into the repo, and
 * the OpenCode plugin loader (which picks up *.ts) never sees them either.
 */
const PLUGIN_DIR_EXCLUDES = [
  'node_modules/',
  '.git/',
  '*.sync-conflict-*',
];

/**
 * Build combined exclude patterns.
 * Exported for the deletion manifest scan (deletions.ts flow in sync-engine).
 */
export function buildExcludes(config: SyncConfig): string[] {
  const excludes = [...ALWAYS_EXCLUDE];
  if (config.tracks.workspace) {
    for (const p of config.tracks.workspace.exclude) {
      if (!excludes.includes(p)) excludes.push(p);
    }
  }
  return [...new Set(excludes)];
}

// matchesExclude is imported from ./file-sync.js (shared, 🟡3.5-compatible,
// with added mid-glob support for '*.sync-conflict-*')

/**
 * Recursively list all files in a directory.
 * Returns relative paths (forward slashes).
 * Exported for the deletion manifest scan.
 */
export function listFiles(dir: string, baseDir: string, excludes: string[]): string[] {
  const files: string[] = [];

  function scan(currentDir: string): void {
    try {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');

        if (entry.isDirectory()) {
          // Check directory exclusion
          const dirName = entry.name + '/';
          if (matchesExclude(dirName, excludes)) continue;
          scan(fullPath);
        } else if (entry.isFile()) {
          if (!matchesExclude(relPath, excludes)) {
            files.push(relPath);
          }
        }
      }
    } catch {
      // Skip inaccessible directories
    }
  }

  scan(dir);
  return files;
}

/**
 * Copy files from source to destination relative paths.
 * C1: 'merge' mode (repo→local) is conflict-safe — differing local files are
 * never blindly overwritten; 'push' mode (local→repo) skips identical files.
 */
function copyFiles(
  srcBase: string,
  dstBase: string,
  files: string[],
  config: SyncConfig,
  mode: 'push' | 'merge'
): { copied: number; skipped: number; conflicts: number; errors: string[] } {
  const excludes = buildExcludes(config);
  const onUnresolvable: OnUnresolvable = config.conflict?.onUnresolvable ?? 'keep-local';
  const acc = { copied: 0, skipped: 0, conflicts: 0, errors: 0 };
  const errors: string[] = [];

  for (const relPath of files) {
    const srcFile = path.join(srcBase, relPath);
    const dstFile = path.join(dstBase, relPath);

    // Double-check excludes
    if (matchesExclude(relPath, excludes)) continue;

    const outcome = mode === 'merge'
      ? mergeCopyFile(srcFile, dstFile, onUnresolvable)
      : pushCopyFile(srcFile, dstFile);
    tallyOutcome(outcome, acc);
    if (outcome === 'failed') {
      errors.push('Failed to copy: ' + relPath);
    }
  }

  return { copied: acc.copied, skipped: acc.skipped, conflicts: acc.conflicts, errors };
}

/**
 * Update .gitignore in repo root — manages only our block between markers.
 * Preserves all user-existing content outside the block.
 * Fixes: 🟡3.7
 * N1: line-based replacement — the old index-based version kept the newline
 *     terminating the END marker line, so every run appended one blank line
 *     (spam commits even when nothing else changed).
 */
function updateGitignore(repoDir: string, config: SyncConfig): void {
  const gitignorePath = path.join(repoDir, '.gitignore');
  const markerStart = '# BEGIN opencode-sync';
  const markerEnd = '# END opencode-sync';

  const patterns = [
    // Sync internals
    '.sync-state.json',
    '.sync-state.lock',
    // N2: matches '<name>.sync-conflict-<ts>' at any depth (git syntax)
    '*.sync-conflict-*',
    // P0-8: .bak files excluded from sync
    '*.bak',
    '*.bak.*',
  ];

  if (config.tracks.workspace) {
    for (const p of config.tracks.workspace.exclude) {
      if (!patterns.includes(p)) patterns.push(p);
    }
  }

  const blockLines = [markerStart, ...patterns, markerEnd];
  const blockText = blockLines.join('\n');

  if (!fs.existsSync(gitignorePath)) {
    // Create new .gitignore with our block
    fs.writeFileSync(gitignorePath, blockText + '\n');
    return;
  }

  const existing = fs.readFileSync(gitignorePath, 'utf8');
  const lines = existing.split(/\r?\n/);
  const startLine = lines.findIndex((l) => l.trim() === markerStart);
  const endLine = lines.findIndex((l) => l.trim() === markerEnd);

  if (startLine !== -1 && endLine > startLine) {
    // Replace the managed block in place (idempotent: byte-identical result)
    const newLines = [
      ...lines.slice(0, startLine),
      ...blockLines,
      ...lines.slice(endLine + 1),
    ];
    fs.writeFileSync(gitignorePath, newLines.join('\n'));
  } else {
    // Append block (no existing block found, or markers corrupted)
    const trailingNewline = existing === '' || existing.endsWith('\n') ? '' : '\n';
    fs.writeFileSync(gitignorePath, existing + trailingNewline + blockText + '\n');
  }
}

/**
 * Sync workspace from local to repo.
 */
function syncToRepo(
  workspaceDir: string,
  repoDir: string,
  config: SyncConfig
): { synced: number; skipped: number; errors: string[] } {
  const files = listFiles(workspaceDir, workspaceDir, buildExcludes(config));
  const destDir = path.join(repoDir, 'workspace');

  // Update .gitignore (marker-based, non-destructive)
  updateGitignore(repoDir, config);

  const { copied, skipped, errors } = copyFiles(workspaceDir, destDir, files, config, 'push');

  return { synced: copied, skipped, errors };
}

/**
 * Sync workspace from repo to local.
 * C1: conflict-safe merge — local files are never blindly overwritten.
 */
function syncFromRepo(
  repoDir: string,
  workspaceDir: string,
  config: SyncConfig
): { synced: number; skipped: number; conflicts: number; errors: string[] } {
  const repoWorkspaceDir = path.join(repoDir, 'workspace');

  if (!fs.existsSync(repoWorkspaceDir)) {
    return { synced: 0, skipped: 0, conflicts: 0, errors: [] };
  }

  const files = listFiles(repoWorkspaceDir, repoWorkspaceDir, buildExcludes(config));
  const { copied, skipped, conflicts, errors } = copyFiles(repoWorkspaceDir, workspaceDir, files, config, 'merge');

  return { synced: copied, skipped, conflicts, errors };
}

/**
 * Main workspace sync function.
 * @param workspaceDir — User's workspace directory (the actual project root)
 * @param repoDir — Git repository working directory
 * @param config — Sync configuration
 * @param direction — 'local-to-repo' or 'repo-to-local'
 */
export function syncWorkspace(
  workspaceDir: string,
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
    if (!fs.existsSync(workspaceDir)) {
      result.errors.push('Workspace directory does not exist: ' + workspaceDir);
      result.success = false;
      return result;
    }

    let synced = 0;
    let skipped = 0;
    let conflicts = 0;
    let errors: string[] = [];

    if (direction === 'local-to-repo') {
      const res = syncToRepo(workspaceDir, repoDir, config);
      synced = res.synced;
      skipped = res.skipped;
      errors = res.errors;
    } else {
      const res = syncFromRepo(repoDir, workspaceDir, config);
      synced = res.synced;
      skipped = res.skipped;
      conflicts = res.conflicts;
      errors = res.errors;
    }

    result.filesProcessed = synced;
    result.filesUpdated = synced;
    result.filesSkipped = skipped;
    result.filesConflict = conflicts;
    result.errors = errors;
    if (errors.length > 0) result.success = false;

  } catch (err) {
    result.success = false;
    result.errors.push((err as Error).message);
  }

  return result;
}

/**
 * Sync the OpenCode plugins directory (configDir/plugins ↔ repoDir/configs/plugins).
 * Lets "pocket" plugins travel across machines: OpenCode auto-loads *.ts files
 * from ~/.config/opencode/plugins/, and this directory is synced like the workspace.
 *  - repo→local uses conflict-safe merge (local edits are never blindly overwritten)
 *  - local→repo skips identical files (no mtime churn, no commit spam)
 * Deletions ARE propagated now: tombstones.json journal + git history (deletions.ts).
 */
export function syncPluginsDir(
  configDir: string,
  repoDir: string,
  direction: 'local-to-repo' | 'repo-to-local',
  onUnresolvable: OnUnresolvable = 'keep-local'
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

  const localDir = path.join(configDir, 'plugins');
  const repoPluginsDir = path.join(repoDir, 'configs', 'plugins');
  const srcBase = direction === 'local-to-repo' ? localDir : repoPluginsDir;
  const dstBase = direction === 'local-to-repo' ? repoPluginsDir : localDir;

  try {
    if (!fs.existsSync(srcBase)) return result; // nothing to sync in this direction

    const files = listFiles(srcBase, srcBase, PLUGIN_DIR_EXCLUDES);
    const acc = { copied: 0, skipped: 0, conflicts: 0, errors: 0 };

    for (const relPath of files) {
      const srcFile = path.join(srcBase, relPath);
      const dstFile = path.join(dstBase, relPath);
      const outcome = direction === 'local-to-repo'
        ? pushCopyFile(srcFile, dstFile)
        : mergeCopyFile(srcFile, dstFile, onUnresolvable);
      tallyOutcome(outcome, acc);
      if (outcome === 'failed') {
        result.errors.push('plugins: failed to copy ' + relPath);
      }
    }

    result.filesProcessed = acc.copied;
    result.filesUpdated = acc.copied;
    result.filesSkipped = acc.skipped;
    result.filesConflict = acc.conflicts;
    if (result.errors.length > 0) result.success = false;
  } catch (err) {
    result.success = false;
    result.errors.push('plugins: ' + (err as Error).message);
  }

  return result;
}
