// ============================================================
// OpenCode V2 Sync Plugin — entry point
// ============================================================
// v2 fixes:
//   🟠1.1  — tool marker scoped per project (repoDir hash)
//   🟠1.7  — watcher starts BEFORE initial sync (no lost events)
// ============================================================

import { Plugin } from '@opencode/plugin';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';

import { loadConfig, getWatchPaths, getScanIntervalMs } from './config.js';
import { syncEngine } from './sync-engine.js';
import { startWatcher } from './watcher.js';
import { getSyncStatus, resetSyncState } from './state.js';
import type { SyncConfig, SyncResult } from './types.js';
import * as crypto from 'node:crypto';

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
    const result = await syncEngine(ps.repoDir, ps.config, ps.dataDir, ps.workspaceRoot, skipPull);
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
  repoDir: string;
  workspaceRoot?: string;
  watcherStop?: () => void;
  syncRunning: boolean;
  cooldownUntil: number;
}

const projectStates = new Map<string, ProjectState>();

function getDefaultDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return path.join(xdg, 'opencode');
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) return path.join(localAppData, 'opencode');
    return path.join(os.homedir(), 'AppData', 'Local', 'opencode');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'opencode');
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode');
}

export default Plugin.define({
  id: 'custom-sync',

  async setup(ctx): Promise<void | (() => void | Promise<void>)> {
    _log('SETUP START');

    try {
      const configDir = ctx.options.openCodeDir || path.join(os.homedir(), '.config', 'opencode');
      const dataDir = ctx.options.localDataDir || getDefaultDataDir();
      const repoDir = ctx.options.repoDir || path.join(dataDir, '.opencode-sync');
      const workspaceRoot = ctx.options.workspaceRoot as string | undefined;
      const stateKey = workspaceRoot || dataDir;

      _log(`dirs: configDir=${configDir} dataDir=${dataDir} repoDir=${repoDir}`);

      let config: SyncConfig;
      try {
        config = loadConfig(configDir, ctx.options as Record<string, unknown>);
        _log(`config loaded: repo=${config.repo.url}`);
      } catch (err) {
        _log(`config load error: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      projectStates.set(stateKey, { config, dataDir, repoDir, workspaceRoot, syncRunning: false, cooldownUntil: 0 });

      // Register tools via transform callback
      // Guard: persistent marker scoped per project (repoDir hash) to avoid catalog refresh loops
      const repoHash = crypto.createHash('md5').update(repoDir).digest('hex').slice(0, 8);
      const toolMarkerPath = path.join(dataDir, '.opencode-sync', `.tools-registered-v1-${repoHash}`);

      _log('calling ctx.tool.transform...');
      await ctx.tool.transform((editor) => {
        _log('transform callback entered');

        // Guard against catalog refresh loops: check marker inside callback
        const toolsAlreadyRegistered = fs.existsSync(toolMarkerPath);
        if (toolsAlreadyRegistered) {
          _log('tools already registered, skipping catalog refresh');
          return;
        }

        editor.namespace({
          name: 'sync',
          description: 'Sync repository tools',
        });

        // Build tool definitions
        const tools = [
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
                const status = await getSyncStatus(repoDir);
                if (!status.hasUncommitted && status.gitAvailable) {
                  return { content: 'No uncommitted changes to push.' };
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
            description: 'Show sync status: last sync time, pending changes, uncommitted/unpushed flags',
            execute: async () => {
              try {
                const status = await getSyncStatus(repoDir);
                const lastSync = status.lastSync
                  ? new Date(status.lastSync).toISOString()
                  : 'Never';
                return {
                  content: [
                    `Last sync: ${lastSync}`,
                    `Pending changes: ${status.pendingChanges.length}`,
                    `Uncommitted: ${status.hasUncommitted ? 'Yes' : 'No'}`,
                    `Unpushed: ${status.hasUnpushed ? 'Yes' : 'No'}`,
                    `Git available: ${status.gitAvailable ? 'Yes' : 'No'}`,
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
                resetSyncState(repoDir);
                return { content: 'Sync state reset successfully. Run sync_pull to initialize.' };
              } catch (err) {
                return {
                  content: `Reset error: ${err instanceof Error ? err.message : String(err)}`,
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
            input: { type: 'object', properties: {}, additionalProperties: false },
            options: { namespace: 'sync', codemode: true },
            execute: tool.execute,
          });
          added++;
        }

        // Create persistent marker to prevent catalog refresh loops
        try { fs.mkdirSync(path.dirname(toolMarkerPath), { recursive: true }); fs.writeFileSync(toolMarkerPath, 'registered'); } catch {}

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
              if (ps) await safeSync(ps, true); // skip pull for watcher-triggered syncs
            },
            debounceMs,
            scanIntervalMs
          );
          _log(`Watcher started: ${watchPaths.length} paths, debounce ${debounceMs}ms`);
        }
      }

      // v2 fix: initial sync AFTER watcher started (no lost events)
      // Auto-trigger initial sync if enabled
      if (config.autoPull || config.autoPush) {
        const ps = projectStates.get(stateKey);
        if (ps) {
          await safeSync(ps).catch((err) => {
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
