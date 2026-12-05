// ============================================================
// Shared types for the sync plugin
// ============================================================

/** Configuration for the sync plugin */
export interface SyncConfig {
  repo: RepoConfig;
  auth: AuthConfig;
  encryption: EncryptionConfig;
  tracks: TracksConfig;
  conflict: ConflictConfig;
  polling: PollingConfig;
  autoPull: boolean;
  autoPush: boolean;
}

export interface RepoConfig {
  url: string;
  branch: string;
}

export interface AuthConfig {
  method: 'token' | 'basic';
  token?: string;
  username?: string;
  password?: string;
}

export interface EncryptionConfig {
  method: 'aes-256-gcm';
  key?: string;
}

export interface TracksConfig {
  configs: boolean;
  secrets: boolean;
  sessions: boolean;
  sessionsDir?: string;
  workspace?: WorkspaceTrack;
}

export interface WorkspaceTrack {
  include: string[];
  exclude: string[];
}

export interface ConflictConfig {
  strategy: 'merge' | 'last-write-wins';
  onUnresolvable: 'keep-local' | 'keep-remote' | 'skip';
}

export interface PollingConfig {
  enabled: boolean;
  /** Periodic scan interval for catching new files fs.watch misses on Windows.
   *  String ("30s", "2m", "1h") or number (milliseconds). Default: "2m" */
  scanInterval?: string | number;
}

/** Result of a sync operation */
export interface SyncResult {
  success: boolean;
  filesProcessed: number;
  filesUpdated: number;
  filesSkipped: number;
  filesConflict: number;
  errors: string[];
  timestamp: number;
}

/** State file for tracking sync progress */
export interface SyncState {
  version: number;
  lastSync: number;
  machineId: string;
  hashes: Record<string, string>;
  remoteCommit?: string;
  pendingChanges: string[];
}

export const SYNC_STATE_VERSION = 2;
export const SYNC_STATE_FILE = '.sync-state.json';
export const SYNC_CONFEXT_FILE = '.sync-conflict-';
