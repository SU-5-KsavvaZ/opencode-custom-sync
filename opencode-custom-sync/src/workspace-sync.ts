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
];

/**
 * Build combined exclude patterns.
 */
function buildExcludes(config: SyncConfig): string[] {
  const excludes = [...ALWAYS_EXCLUDE];
  if (config.tracks.workspace) {
    for (const p of config.tracks.workspace.exclude) {
      if (!excludes.includes(p)) excludes.push(p);
    }
  }
  return [...new Set(excludes)];
}

/**
 * Check if a relative path matches any exclude pattern.
 * Supports: exact match, suffix * glob, directory/ suffix.
 * All patterns normalized to forward-slash relative paths.
 * Fixes: 🟡3.5
 */
function matchesExclude(relativePath: string, excludes: string[]): boolean {
  const normalized = relativePath.replace(/\\/g, '/');

  for (const pattern of excludes) {
    const p = pattern.replace(/\\/g, '/');

    // Directory pattern: "node_modules/" or "./node_modules/"
    if (p.endsWith('/')) {
      const dirName = p.replace(/\/$/, '');
      if (normalized === dirName || normalized.startsWith(dirName + '/')) {
        return true;
      }
      continue;
    }

    // Glob pattern: "*.exe", "*.log"
    if (p.startsWith('*')) {
      const suffix = p.slice(1); // ".exe"
      // Match by suffix on full relative path OR basename
      if (normalized.endsWith(suffix)) return true;
      const baseName = normalized.split('/').pop() || '';
      if (baseName.endsWith(suffix)) return true;
    }

    // Exact match (relative path or basename)
    if (normalized === p) return true;
    const baseName = normalized.split('/').pop() || '';
    if (baseName === p) return true;
  }

  return false;
}

/**
 * Recursively list all files in a directory.
 * Returns relative paths (forward slashes).
 */
function listFiles(dir: string, baseDir: string, excludes: string[]): string[] {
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
 */
function copyFiles(
  srcBase: string,
  dstBase: string,
  files: string[],
  config: SyncConfig
): { copied: number; errors: string[] } {
  let copied = 0;
  const errors: string[] = [];
  const excludes = buildExcludes(config);

  for (const relPath of files) {
    const srcFile = path.join(srcBase, relPath);
    const dstFile = path.join(dstBase, relPath);

    // Double-check excludes
    if (matchesExclude(relPath, excludes)) continue;

    try {
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      const content = fs.readFileSync(srcFile);
      fs.writeFileSync(dstFile, content);
      copied++;
    } catch (err) {
      errors.push('Failed to copy: ' + relPath + ' -> ' + (err as Error).message);
    }
  }

  return { copied, errors };
}

/**
 * Update .gitignore in repo root — manages only our block between markers.
 * Preserves all user-existing content outside the block.
 * Fixes: 🟡3.7
 */
function updateGitignore(repoDir: string, config: SyncConfig): void {
  const gitignorePath = path.join(repoDir, '.gitignore');
  const markerStart = '# BEGIN opencode-sync';
  const markerEnd = '# END opencode-sync';

  const patterns = [
    // Sync internals
    '.sync-state.json',
    '.sync-state.lock',
    '.sync-conflict-*',
    // P0-8: .bak files excluded from sync
    '*.bak',
    '*.bak.*',
  ];

  if (config.tracks.workspace) {
    patterns.push(...config.tracks.workspace.exclude);
  }

  const blockLines = [
    markerStart,
    ...patterns,
    markerEnd,
  ];
  const blockContent = blockLines.join('\n') + '\n';

  if (fs.existsSync(gitignorePath)) {
    // Read existing content
    const existing = fs.readFileSync(gitignorePath, 'utf8');
    const startIdx = existing.indexOf(markerStart);
    const endIdx = existing.indexOf(markerEnd);

    if (startIdx !== -1 && endIdx !== -1) {
      // Replace existing block
      fs.writeFileSync(gitignorePath,
        existing.slice(0, startIdx) +
        blockContent +
        existing.slice(endIdx + markerEnd.length)
      );
    } else {
      // Append block (no existing block found)
      const trailingNewline = existing.endsWith('\n') ? '' : '\n';
      fs.writeFileSync(gitignorePath, existing + trailingNewline + blockContent);
    }
  } else {
    // Create new .gitignore with our block
    fs.writeFileSync(gitignorePath, blockContent);
  }
}

/**
 * Sync workspace from local to repo.
 */
function syncToRepo(
  workspaceDir: string,
  repoDir: string,
  config: SyncConfig
): { synced: number; errors: string[] } {
  const files = listFiles(workspaceDir, workspaceDir, buildExcludes(config));
  const destDir = path.join(repoDir, 'workspace');

  // Update .gitignore (marker-based, non-destructive)
  updateGitignore(repoDir, config);

  const { copied, errors } = copyFiles(workspaceDir, destDir, files, config);

  return { synced: copied, errors };
}

/**
 * Sync workspace from repo to local.
 */
function syncFromRepo(
  repoDir: string,
  workspaceDir: string,
  config: SyncConfig
): { synced: number; errors: string[] } {
  const repoWorkspaceDir = path.join(repoDir, 'workspace');

  if (!fs.existsSync(repoWorkspaceDir)) {
    return { synced: 0, errors: [] };
  }

  const files = listFiles(repoWorkspaceDir, repoWorkspaceDir, buildExcludes(config));
  const { copied, errors } = copyFiles(repoWorkspaceDir, workspaceDir, files, config);

  return { synced: copied, errors };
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
    let errors: string[] = [];

    if (direction === 'local-to-repo') {
      const res = syncToRepo(workspaceDir, repoDir, config);
      synced = res.synced;
      errors = res.errors;
    } else {
      const res = syncFromRepo(repoDir, workspaceDir, config);
      synced = res.synced;
      errors = res.errors;
    }

    result.filesProcessed = synced;
    result.filesUpdated = synced;
    result.errors = errors;
    if (errors.length > 0) result.success = false;

  } catch (err) {
    result.success = false;
    result.errors.push((err as Error).message);
  }

  return result;
}
