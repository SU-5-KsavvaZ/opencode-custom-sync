// ============================================================
// Module 1: config.ts — Configuration parsing and validation
// ============================================================

import * as os from 'node:os';
import * as path from 'node:path';
import type {
  SyncConfig,
  RepoConfig,
  AuthConfig,
  EncryptionConfig,
  TracksConfig,
  ConflictConfig,
  PollingConfig,
} from './types.js';

/**
 * Resolve environment variable references in a value.
 * Pattern: {env:VAR_NAME} → process.env.VAR_NAME
 */
export function resolveEnvRefs(value: string): string {
  if (typeof value !== 'string') return value;
  return value.replace(/\{env:(\w+)\}/g, (_match, varName: string) => {
    const envValue = process.env[varName];
    if (envValue === undefined) {
      throw new Error(
        `sync: Environment variable ${varName} is referenced but not set. ` +
        `Set it in your environment or remove the {env:${varName}} reference.`
      );
    }
    if (envValue === '') {
      throw new Error(
        `sync: Environment variable ${varName} is set to empty string. ` +
        `Provide a valid value.`
      );
    }
    return envValue;
  });
}

/**
 * Expand ~ to home directory.
 * Handles Windows, macOS, Linux.
 */
export function expandTilde(filePath: string): string {
  if (typeof filePath !== 'string') return filePath;
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  if (filePath === '~') {
    return os.homedir();
  }
  return filePath;
}

/**
 * Build the default watch paths from config.
 */
function buildWatchPaths(
  tracks: TracksConfig,
  homeDir: string,
  openCodeDir: string
): string[] {
  const dirs: string[] = [];

  // Bug 5: configs and secrets both watch openCodeDir — pushing it twice made
  // fs.watch attach two handlers to the same directory. Deduplicate.
  if (tracks.configs || tracks.secrets) {
    dirs.push(openCodeDir); // opencode.json location + secrets next to configs
  }

  if (tracks.sessions && tracks.sessionsDir) {
    dirs.push(expandTilde(tracks.sessionsDir));
  }

  // workspace root is included separately in index.ts
  // extraPaths not used in current architecture

  return dirs;
}

/**
 * Parse a duration string like "30s", "2m", "1h" into milliseconds.
 */
function parseDuration(msOrString: number | string): number {
  if (typeof msOrString === 'number') return msOrString;
  const match = msOrString.match(/^(\d+)(ms|s|m|h)?$/);
  if (!match) return 120_000; // fallback to 2 minutes
  const value = parseInt(match[1], 10);
  const unit = match[2] || 's';
  switch (unit) {
    case 'ms': return value;
    case 's': return value * 1_000;
    case 'm': return value * 60_000;
    case 'h': return value * 3_600_000;
    default: return value * 1_000;
  }
}

/**
 * Load and validate configuration.
 * @param configDir — Directory where opencode.json lives
 * @param userConfig — Plugin config from opencode.jsonc plugins array
 */
export function loadConfig(
  configDir: string,
  userConfig?: Record<string, unknown>
): SyncConfig {
  const openCodeDir = expandTilde(configDir);

  // Defaults
  const defaults: SyncConfig = {
    repo: {
      url: '',
      branch: 'main',
    },
    auth: {
      method: 'token',
      token: process.env.SYNC_GITHUB_TOKEN,
    },
    encryption: {
      method: 'aes-256-gcm',
      key: process.env.SYNC_ENCRYPTION_KEY,
    },
    tracks: {
      configs: true,
      secrets: true,
      sessions: true,
      sessionsDir: path.join(os.homedir(), '.local', 'share', 'opencode', 'storage'),
      workspace: {
        include: ['./'],
        exclude: ['node_modules/', '*.exe', '*.o', '.git/'],
      },
    },
    conflict: {
      strategy: 'merge',
      onUnresolvable: 'keep-local',
    },
    polling: {
      enabled: true,
      scanInterval: '2m',
    },
    deletions: {
      enabled: true,
      maxPerCycle: 100,
    },
    autoPull: true,
    autoPush: true,
  };

  // Override with user config if provided
  if (userConfig) {
    if (userConfig.repo && typeof userConfig.repo === 'object') {
      const rc = userConfig.repo as Record<string, unknown>;
      if (rc.url && typeof rc.url === 'string') defaults.repo.url = resolveEnvRefs(expandTilde(rc.url));
      if (rc.branch && typeof rc.branch === 'string') defaults.repo.branch = rc.branch;
    }

    if (userConfig.auth && typeof userConfig.auth === 'object') {
      const ac = userConfig.auth as Record<string, unknown>;
      if (ac.method && typeof ac.method === 'string') defaults.auth.method = ac.method as 'token' | 'basic';
      if (ac.token && typeof ac.token === 'string') defaults.auth.token = resolveEnvRefs(ac.token);
      if (ac.username && typeof ac.username === 'string') defaults.auth.username = ac.username as string;
      if (ac.password && typeof ac.password === 'string') defaults.auth.password = ac.password as string;
    }

    if (userConfig.encryption && typeof userConfig.encryption === 'object') {
      const ec = userConfig.encryption as Record<string, unknown>;
      // Security: encryption key MUST come from env var only — reject config-provided key
      if (ec.key) {
        console.log('[warn] sync: encryption.key in config is ignored — must be set via SYNC_ENCRYPTION_KEY env var');
      }
      // encryption.key is already set from process.env.SYNC_ENCRYPTION_KEY in defaults
    }

    if (userConfig.tracks && typeof userConfig.tracks === 'object') {
      const tc = userConfig.tracks as Record<string, unknown>;
      if (tc.configs !== undefined) defaults.tracks.configs = !!tc.configs;
      if (tc.secrets !== undefined) defaults.tracks.secrets = !!tc.secrets;
      if (tc.sessions !== undefined) defaults.tracks.sessions = !!tc.sessions;
      if (tc.sessionsDir && typeof tc.sessionsDir === 'string') defaults.tracks.sessionsDir = expandTilde(tc.sessionsDir as string);
      if (tc.workspace && typeof tc.workspace === 'object') {
        const wc = tc.workspace as Record<string, unknown>;
        if (wc.include && Array.isArray(wc.include)) defaults.tracks.workspace!.include = wc.include as string[];
        if (wc.exclude && Array.isArray(wc.exclude)) defaults.tracks.workspace!.exclude = wc.exclude as string[];
      }
    }

    if (userConfig.conflict && typeof userConfig.conflict === 'object') {
      const cc = userConfig.conflict as Record<string, unknown>;
      if (cc.strategy && typeof cc.strategy === 'string') defaults.conflict.strategy = cc.strategy as 'merge' | 'last-write-wins';
      if (cc.onUnresolvable && typeof cc.onUnresolvable === 'string') defaults.conflict.onUnresolvable = cc.onUnresolvable as 'keep-local' | 'keep-remote' | 'skip';
    }

    if (userConfig.polling && typeof userConfig.polling === 'object') {
      const pc = userConfig.polling as Record<string, unknown>;
      if (pc.enabled !== undefined) defaults.polling.enabled = !!pc.enabled;
      // L2: accept both string ("30s") and number (ms) scan intervals
      if (typeof pc.scanInterval === 'string' || typeof pc.scanInterval === 'number') {
        defaults.polling.scanInterval = pc.scanInterval;
      }
    }

    if (userConfig.deletions && typeof userConfig.deletions === 'object') {
      const dc = userConfig.deletions as Record<string, unknown>;
      if (dc.enabled !== undefined) defaults.deletions.enabled = !!dc.enabled;
      if (typeof dc.maxPerCycle === 'number' && dc.maxPerCycle > 0) {
        defaults.deletions.maxPerCycle = Math.floor(dc.maxPerCycle);
      }
    }

    if (userConfig.autoPull !== undefined) defaults.autoPull = !!userConfig.autoPull;
    if (userConfig.autoPush !== undefined) defaults.autoPush = !!userConfig.autoPush;
  }

  // Validate required fields
  if (!defaults.repo.url) {
    throw new Error('sync: repo.url is required. Set your Git repository URL in config or SYNC_GITHUB_TOKEN env.');
  }

  if (!defaults.auth.token) {
    throw new Error('sync: auth.token is required. Set SYNC_GITHUB_TOKEN env var or config.auth.token.');
  }

  if (!defaults.encryption.key) {
    throw new Error('sync: encryption.key is required for secret encryption. Set SYNC_ENCRYPTION_KEY env var.');
  }

  // Compute watch paths and scan interval
  const watchPaths = buildWatchPaths(defaults.tracks, os.homedir(), openCodeDir);
  const scanIntervalMs = parseDuration(defaults.polling.scanInterval || '2m');

  return { ...defaults, _watchPaths: watchPaths, _scanIntervalMs: scanIntervalMs } as SyncConfigInternal;
}

// Extend SyncConfig with runtime-only property
interface SyncConfigInternal extends SyncConfig {
  _watchPaths?: string[];
  _scanIntervalMs?: number;
}

export function getWatchPaths(config: SyncConfig): string[] {
  return (config as SyncConfigInternal)._watchPaths || [];
}

/**
 * Get the scan interval in milliseconds (pre-computed during config load).
 */
export function getScanIntervalMs(config: SyncConfig): number {
  return (config as SyncConfigInternal)._scanIntervalMs ?? 120_000;
}
