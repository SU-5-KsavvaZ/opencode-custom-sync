// ============================================================
// OpenCode V2 Sync Plugin — entry point
// ============================================================
// v2 fixes:
//   🟠1.1  — tool marker scoped per project (repoDir hash)
//   🟠1.7  — watcher starts BEFORE initial sync (no lost events)
//   P0-5   — configDir from plugin config (not dataDir)
//   P1-1   — WeakSet for tool registration (in-memory, not file-based)
//   M1     — initial sync is fire-and-forget (setup never blocks startup)
//   M2     — sync_push also pushes unpushed commits (failed previous push)
// ============================================================

// Type-only import: erased at bundle time, so the deployed single-file plugin
// has NO runtime dependency on @opencode/plugin (which may not be resolvable
// from ~/.config/opencode/plugins/ on every machine).
import type { Plugin as PluginNS } from '@opencode/plugin';

/** Local copy of Plugin.define — it is an identity function in @opencode/plugin. */
function definePlugin(plugin: { id: string; setup: (ctx: PluginNS.Context) => Promise<void | (() => void | Promise<void>)> | void | (() => void | Promise<void>) }) {
  return plugin;
}
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';

import { loadConfig, getWatchPaths, getScanIntervalMs } from './config.js';
import { syncEngine } from './sync-engine.js';
import { startWatcher } from './watcher.js';
import { getSyncStatus, resetSyncState, ensureStateDir, loadSyncState } from './state.js';
import { git } from './git.js';
import { loadJournal, restoreFile, tombstoneKey } from './deletions.js';
import type { SyncConfig, SyncResult, PendingDeletion } from './types.js';

/** Safe sync wrapper: skip if already running or in cooldown, never blocks OpenCode */
async function safeSync(ps: ProjectState, skipPull?: boolean): Promise<SyncResult | undefined> {
  if (ps.syncRunning) {
    _log('sync already running, skipping');
    return undefined;
  }
  // Cooldown check: don't restart sync within 3s of last completion
  if (Date.now() < (ps.cooldownUntil || 0)) {
    _log('sync in cooldown, skipping');
    return undefined;
  }
  ps.syncRunning = true;
  try {
    // CR-10: pass the deletion queue BY REFERENCE — syncEngine drains it only
    // after the tombstones are actually recorded. If the cycle aborts early
    // (dirty tree / pull conflict) the entries survive for the next cycle.
    const result = await syncEngine(ps.repoDir, ps.config, ps.dataDir, ps.configDir, ps.workspaceRoot, skipPull, ps.pendingDeletions);
    return result;
  } catch (err) {
    _log(`sync error: ${err instanceof Error ? err.message : String(err)}`);
    return { success: false, filesProcessed: 0, filesUpdated: 0, filesSkipped: 0, filesConflict: 0, errors: [err instanceof Error ? err.message : String(err)], timestamp: Date.now() };
  } finally {
    ps.syncRunning = false;
    // Set cooldown: watcher won't trigger for 3s
    ps.cooldownUntil = Date.now() + 3_000;
  }
}

const _LOG = path.join(os.tmpdir(), 'custom-sync-init.log');
function _log(msg: string) {
  try { fs.appendFileSync(_LOG, `[${new Date().toISOString()}] ${msg}\n`); } catch {}
}

/** Per-directory plugin state for multi-project support */
interface ProjectState {
  config: SyncConfig;
  dataDir: string;
  configDir: string;  // P0-5: config directory (separate from dataDir)
  repoDir: string;
  workspaceRoot?: string;
  watcherStop?: () => void;
  syncRunning: boolean;
  cooldownUntil: number;
  /** Deletions the watcher reported — drained by the next sync cycle (CR-10) */
  pendingDeletions: PendingDeletion[];
}

const projectStates = new Map<string, ProjectState>();

// P1-1: WeakSet for tool registration guard (in-memory, not file-based)
// Each ctx.tool.transform callback gets its own guard
const registeredTools = new WeakSet<object>();

function getDefaultConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return path.join(xdg, 'opencode');
  if (process.platform === 'win32') {
    return path.join(os.homedir(), '.config', 'opencode');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'opencode');
  }
  return path.join(os.homedir(), '.config', 'opencode');
}

function getDefaultDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return path.join(xdg, 'opencode');
  if (process.platform === 'win32') {
    return path.join(os.homedir(), '.local', 'share', 'opencode');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'opencode');
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode');
}

export default definePlugin({
  id: 'custom-sync',

  async setup(ctx): Promise<void | (() => void | Promise<void>)> {
    _log('SETUP START');

    try {
      // OpenCode v2.3.x passes plugin config from "sync" field in JSON
      // OpenCode v2.4.x passes from "options" field
      // NOTE: object entries in opencode.json "plugins" are silently ignored by
      // OpenCode 2.4.5 — local plugins must live in ~/.config/opencode/plugins/
      // as .ts files, and such file plugins receive NO options. Fallback:
      // read config from sync.json in the config directory (synced across machines).
      let pluginConfig = ctx.options?.sync ?? ctx.options;
      if (!pluginConfig || Object.keys(pluginConfig).length === 0) {
        const syncJsonPath = path.join(getDefaultConfigDir(), 'sync.json');
        try {
          if (fs.existsSync(syncJsonPath)) {
            pluginConfig = JSON.parse(fs.readFileSync(syncJsonPath, 'utf8'));
            _log(`pluginConfig loaded from ${syncJsonPath}`);
          }
        } catch (err) {
          _log(`sync.json load error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      _log(`pluginConfig keys: ${Object.keys(pluginConfig || {}).join(', ')}`);

      // P0-5: configDir from plugin config or default, NOT dataDir
      const configDir = pluginConfig?.openCodeDir || getDefaultConfigDir();
      const dataDir = pluginConfig?.localDataDir || getDefaultDataDir();
      const repoDir = pluginConfig?.repoDir || path.join(dataDir, '.opencode-sync');
      // Bug 7: workspaceRoot in sync.json is machine-specific. If the path
      // does not exist on THIS machine, disable the workspace track instead
      // of syncing a bogus/foreign path.
      let workspaceRoot = pluginConfig?.workspaceRoot as string | undefined;
      if (workspaceRoot && !fs.existsSync(workspaceRoot)) {
        // CR-8 note: this happens on a new machine whose sync.json was
        // bootstrapped from the repo (foreign workspaceRoot). Safe by design:
        // the track is disabled instead of syncing a bogus path.
        _log(`workspaceRoot does not exist here (${workspaceRoot}) — workspace track disabled on this machine. ` +
          'Set your own workspaceRoot in sync.json and restart OpenCode to enable it');
        workspaceRoot = undefined;
      }
      const stateKey = workspaceRoot || dataDir;

      _log(`dirs: configDir=${configDir} dataDir=${dataDir} repoDir=${repoDir}`);

      let config: SyncConfig;
      try {
        config = loadConfig(configDir, pluginConfig as Record<string, unknown>);
        _log(`config loaded: repo=${config.repo.url}`);
      } catch (err) {
        _log(`config load error: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      projectStates.set(stateKey, { config, dataDir, configDir, repoDir, workspaceRoot, syncRunning: false, cooldownUntil: 0, pendingDeletions: [] });

      // P1-1: Register tools via transform callback with WeakSet guard
      // No file marker — registration state lives in memory
      _log('calling ctx.tool.transform...');
      await ctx.tool.transform((editor) => {
        _log('transform callback entered');

        // P1-1: WeakSet guard — prevents catalog refresh loops
        // The editor object is unique per callback invocation
        if (registeredTools.has(editor)) {
          _log('tools already registered, skipping catalog refresh');
          return;
        }
        registeredTools.add(editor);

        editor.namespace({
          name: 'sync',
          description: 'Sync repository tools',
        });

        // Build tool definitions
        interface LocalTool {
          name: string;
          description: string;
          input?: Record<string, unknown>;
          execute: (input: unknown) => Promise<{ content: string }>;
        }
        const tools: LocalTool[] = [
          {
            name: 'sync_pull',
            description: 'Pull changes from the sync repository and apply them to local sessions/workspace',
            execute: async () => {
              try {
                const ps = projectStates.get(stateKey);
                if (!ps) return { content: 'Plugin not initialized for this directory.' };
                const result = await safeSync(ps, false); // full sync (pull + push)
                if (!result) return { content: 'Sync skipped (cooldown or already running).' };
                return {
                  content: result.success
                    ? `Synced ${result.filesProcessed} files successfully.`
                    : `Sync failed: ${result.errors.join(', ')}`,
                };
              } catch (err) {
                return {
                  content: `Sync error: ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            },
          },
          {
            name: 'sync_push',
            description: 'Commit local changes and push to the sync repository',
            execute: async () => {
              try {
                const ps = projectStates.get(stateKey);
                if (!ps) return { content: 'Plugin not initialized for this directory.' };
                const status = await getSyncStatus(repoDir, configDir);
                // M2: bail out only when there is truly nothing to push —
                // unpushed commits (e.g. after a failed push) must still be pushed.
                // CR-4 note: also require an empty deletion queue — a push cycle
                // applies pending tombstones, so it must not be skipped.
                if (status.gitAvailable && !status.hasUncommitted && !status.hasUnpushed && ps.pendingDeletions.length === 0) {
                  return { content: 'Nothing to push: no uncommitted changes, no unpushed commits, no pending deletions.' };
                }
                // skipPull=true: only commit and push, don't pull first
                const result = await safeSync(ps, true);
                if (!result) return { content: 'Sync skipped (cooldown or already running).' };
                return {
                  content: result.success
                    ? `Pushed ${result.filesProcessed} files successfully.`
                    : `Push failed: ${result.errors.join(', ')}`,
                };
              } catch (err) {
                return {
                  content: `Push error: ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            },
          },
          {
            name: 'sync_status',
            description: 'Show sync status: last sync time, pending changes, uncommitted/unpushed flags, deletion journal',
            execute: async () => {
              try {
                const status = await getSyncStatus(repoDir, configDir);
                const lastSync = status.lastSync
                  ? new Date(status.lastSync).toISOString()
                  : 'Never';
                // Deletion journal overview (tombstones.json + local applied markers)
                let delLine = 'Deletions: journal unavailable';
                try {
                  const journal = loadJournal(repoDir);
                  const st = loadSyncState(repoDir, configDir);
                  const appliedSet = new Set(st.appliedTombstones ?? []);
                  const pendingDel = journal.filter((e) => !appliedSet.has(tombstoneKey(e)));
                  delLine = `Deletions: ${journal.length} recorded, ${pendingDel.length} pending apply` +
                    (pendingDel.length > 0 ? ' (use sync_restore <path> to bring a file back)' : '');
                } catch { /* journal read failed — keep default line */ }
                return {
                  content: [
                    `Last sync: ${lastSync}`,
                    `Pending changes: ${status.pendingChanges.length}`,
                    `Uncommitted: ${status.hasUncommitted ? 'Yes' : 'No'}`,
                    `Unpushed: ${status.hasUnpushed ? 'Yes' : 'No'}`,
                    `Git available: ${status.gitAvailable ? 'Yes' : 'No'}`,
                    delLine,
                  ].join('\n'),
                };
              } catch (err) {
                return {
                  content: `Status error: ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            },
          },
          {
            name: 'sync_reset',
            description: 'Reset sync state by clearing .sync-state.json in the sync repository',
            execute: async () => {
              try {
                ensureStateDir(repoDir);
                resetSyncState(repoDir);
                return { content: 'Sync state reset successfully. Run sync_pull to initialize.' };
              } catch (err) {
                return {
                  content: `Reset error: ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            },
          },
          {
            name: 'sync_restore',
            description: 'Restore a deleted file from git history back into the repo and locally. Accepts a local path or a repo-relative path (workspace/..., configs/..., sessions/...).',
            input: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Path of the deleted file (local absolute/relative or repo-relative, e.g. "workspace/foo.ts" or "configs/sync.json")' },
              },
              required: ['path'],
              additionalProperties: false,
            },
            execute: async (rawInput: unknown) => {
              try {
                const ps = projectStates.get(stateKey);
                if (!ps) return { content: 'Plugin not initialized for this directory.' };
                const input = (rawInput ?? {}) as { path?: string };
                const target = input.path;
                if (!target || typeof target !== 'string') {
                  return { content: 'Usage: sync_restore with a path, e.g. "workspace/foo.ts" or a local file path.' };
                }
                const out = restoreFile(
                  ps.repoDir,
                  target,
                  {
                    configDir: ps.configDir,
                    sessionsDir: ps.config.tracks.sessionsDir,
                    workspaceRoot: ps.workspaceRoot,
                  },
                  git
                );
                return { content: (out.ok ? '✓ ' : '✗ ') + out.message };
              } catch (err) {
                return {
                  content: `Restore error: ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            },
          },
        ];

        // Add each tool
        let added = 0;
        for (const tool of tools) {
          editor.add({
            name: tool.name,
            description: tool.description,
            input: tool.input ?? { type: 'object', properties: {}, additionalProperties: false },
            options: { namespace: 'sync', codemode: true },
            execute: tool.execute,
          });
          added++;
        }

        _log(`transform callback complete: ${added} tools added`);
      });
      _log('ctx.tool.transform await completed');

      // Start file watcher for auto-sync (only if polling enabled)
      // v2 fix: watcher starts BEFORE initial sync to prevent lost events
      if (config.polling?.enabled !== false) {
        const watchPaths = getWatchPaths(config);

        // Add workspace root to watch paths if workspace tracking is enabled
        if (config.tracks.workspace && workspaceRoot && !watchPaths.includes(workspaceRoot)) {
          watchPaths.push(workspaceRoot);
        }

        const debounceMs = 1_000; // fs.watch debounce: 1 sec
        const scanIntervalMs = getScanIntervalMs(config);

        if (watchPaths.length > 0) {
          projectStates.get(stateKey)!.watcherStop = startWatcher(
            watchPaths,
            async (changes) => {
              if (changes.length === 0) {
                _log('0 file(s) changed, skipping sync');
                return;
              }
              _log(`${changes.length} file(s) changed, auto-sync triggered`);
              const ps = projectStates.get(stateKey);
              if (ps) {
                // Queue deletions — the sync cycle turns them into tombstones.
                // CR-5: keep the watcher EVENT time (c.timestamp) as `at`; it
                // becomes the tombstone deletedAt so a file recreated/modified
                // before the sync runs wins over the deletion (the sync skips
                // recording when the file exists again).
                if (config.deletions?.enabled !== false) {
                  for (const c of changes) {
                    if (c.eventType === 'delete') {
                      ps.pendingDeletions.push({ path: c.filePath, at: c.timestamp });
                    }
                  }
                }
                // CR-9: push-mode cycle — upload/delete only, NO pull, no repo→local
                await safeSync(ps, true);
              }
            },
            debounceMs,
            scanIntervalMs
          );
          _log(`Watcher started: ${watchPaths.length} paths, debounce ${debounceMs}ms`);
        }
      }

      // v2 fix: initial sync AFTER watcher started (no lost events)
      // M1: fire-and-forget — setup must NOT block OpenCode startup on slow
      // git operations (network failures can take minutes with spawnSync
      // timeouts). The watcher is already running, so events are not lost.
      if (config.autoPull || config.autoPush) {
        const ps = projectStates.get(stateKey);
        if (ps) {
          void safeSync(ps).catch((err) => {
            _log(`Initial sync error: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      }

      _log('SETUP COMPLETE');

      // Return cleanup function
      return async () => {
        const ps = projectStates.get(stateKey);
        if (ps?.watcherStop) {
          ps.watcherStop();
          _log('Watcher stopped');
        }
        projectStates.delete(stateKey);
        _log('CLEANUP CALLED');
      };
    } catch (err) {
      _log(`SETUP ERROR: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  },
});
