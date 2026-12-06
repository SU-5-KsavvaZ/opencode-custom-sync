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
  deletions: DeletionsConfig;
  autoPull: boolean;
  autoPush: boolean;
}

/**
 * Deletion propagation (tombstone journal in the repo + git history as the only
 * copy of deleted content — there is no separate trash directory).
 */
export interface DeletionsConfig {
  /** Master switch. When false, deletions are neither recorded nor applied. */
  enabled: boolean;
  /** Safety valve: refuse to apply more than this many remote deletions in one
   *  cycle (protects against a tombstone storm after a long offline period). */
  maxPerCycle: number;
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
  /** Local deletions recorded as tombstones this cycle (watcher events + manifest diff) */
  deletionsRecorded?: number;
  /** Local files deleted because of tombstones from this or another machine */
  deletionsApplied?: number;
  /** Tombstones NOT applied because they were created while this machine was offline */
  deletionsSkippedOffline?: number;
  /** True when the maxPerCycle safety valve stopped a deletion batch */
  deletionsThrottled?: boolean;
}

/** A deletion reported by the watcher, queued for the next sync cycle.
 *  CR-5 (CODE-REVIEW-2): `at` is the time of the watcher EVENT, not of the
 *  sync cycle — it becomes the tombstone's `deletedAt`, so a file recreated
 *  or modified during the queue→sync window wins over the deletion. */
export interface PendingDeletion {
  path: string;
  at: number;
}

/** State file for tracking sync progress (per machine, never committed) */
export interface SyncState {
  version: number;
  lastSync: number;
  machineId: string;
  hashes: Record<string, string>;
  remoteCommit?: string;
  pendingChanges: string[];
  /** Tombstone keys already applied on THIS machine — prevents re-deleting a
   *  file the user recreated after the deletion was propagated. */
  appliedTombstones?: string[];
}

export const SYNC_STATE_VERSION = 3;
export const SYNC_STATE_FILE = '.sync-state.json';
