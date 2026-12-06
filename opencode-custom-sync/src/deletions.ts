// ============================================================
// Module: deletions.ts — tombstone journal for deletion propagation
// ============================================================
// Design (variant C — no trash directory):
//   * A deletion is recorded as a tombstone in `repoDir/tombstones.json`. That
//     file is committed like any other repo file, so every machine sees it.
//   * The deleted CONTENT lives only in git history — recovering a file is
//     `sync_restore`, which checks it out of the last commit that still had it.
//   * Each machine tracks which tombstones it already applied in its local
//     state (`.git/opencode-sync/.sync-state.json`, never committed). Without
//     that per-machine marker a file the user recreated afterwards would be
//     deleted again on the next cycle.
//   * Resurrection becomes impossible: the repo copy is removed together with
//     the tombstone, so the repo→local pass has nothing to restore.
// ============================================================

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Journal file name at the root of the sync repo (committed). */
export const TOMBSTONES_FILE = 'tombstones.json';

/** Sync areas — each maps a local directory to a directory inside the repo. */
export type SyncArea = 'workspace' | 'sessions' | 'configs' | 'plugins';

/** One recorded deletion. */
export interface Tombstone {
  area: SyncArea;
  /** Path relative to the area root, always with forward slashes. */
  rel: string;
  /** Epoch ms when the deletion was recorded. */
  deletedAt: number;
  machineId: string;
}

export interface TombstoneJournal {
  version: 1;
  entries: Tombstone[];
}

/** Local roots needed to map an absolute path onto an area. */
export interface SyncRoots {
  configDir: string;
  sessionsDir?: string;
  workspaceRoot?: string;
}

/** Hard cap on journal size — old entries are pruned (git history keeps everything). */
const MAX_ENTRIES = 2000;
/** Journal entries older than this are pruned. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Repo-relative directory that holds a given area. */
export function repoAreaDir(area: SyncArea): string {
  switch (area) {
    case 'workspace': return 'workspace';
    case 'sessions': return 'sessions';
    case 'configs': return 'configs';
    case 'plugins': return path.join('configs', 'plugins');
  }
}

/** Path of a tombstoned file inside the sync repo. */
export function repoPathFor(area: SyncArea, rel: string): string {
  return path.join(repoAreaDir(area), rel);
}

/** Absolute local path of a tombstoned file. Returns null when the root is unknown. */
export function localPathFor(area: SyncArea, rel: string, roots: SyncRoots): string | null {
  switch (area) {
    case 'workspace':
      return roots.workspaceRoot ? path.join(roots.workspaceRoot, rel) : null;
    case 'sessions':
      return roots.sessionsDir ? path.join(roots.sessionsDir, rel) : null;
    case 'configs':
      return path.join(roots.configDir, rel);
    case 'plugins':
      return path.join(roots.configDir, 'plugins', rel);
  }
}

/** Stable identity of a tombstone (used for per-machine "already applied" tracking). */
export function tombstoneKey(t: Tombstone): string {
  return `${t.area}:${t.rel}@${t.deletedAt}`;
}

function toRel(absPath: string, root: string): string | null {
  const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  const a = norm(absPath);
  const r = norm(root);
  if (a === r) return null;
  if (!a.toLowerCase().startsWith(r.toLowerCase() + '/')) return null;
  return a.slice(r.length + 1);
}

/**
 * Map an absolute local path onto (area, rel).
 * Longest/most specific roots are checked first so that a path under
 * configDir/plugins is not mistaken for a plain config file.
 */
export function classifyPath(absPath: string, roots: SyncRoots): { area: SyncArea; rel: string } | null {
  // Order matters: configDir/plugins must be tested before configDir, and the
  // workspace before the sessions dir (which may live inside the workspace).
  const candidates: Array<{ area: SyncArea; root?: string }> = [
    { area: 'plugins', root: path.join(roots.configDir, 'plugins') },
    { area: 'configs', root: roots.configDir },
    { area: 'workspace', root: roots.workspaceRoot },
    { area: 'sessions', root: roots.sessionsDir },
  ];
  for (const { area, root } of candidates) {
    if (!root) continue;
    const rel = toRel(absPath, root);
    if (rel !== null) return { area, rel };
  }
  return null;
}

export function journalPath(repoDir: string): string {
  return path.join(repoDir, TOMBSTONES_FILE);
}

/** Read the journal. A missing or unreadable journal is treated as empty. */
export function loadJournal(repoDir: string): Tombstone[] {
  try {
    const p = journalPath(repoDir);
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as TombstoneJournal;
    if (!parsed || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(
      (e) => e && typeof e.rel === 'string' && typeof e.area === 'string' && typeof e.deletedAt === 'number'
    );
  } catch {
    return [];
  }
}

/** Write the journal atomically, pruning old and excess entries. */
export function saveJournal(repoDir: string, entries: Tombstone[]): void {
  const cutoff = Date.now() - RETENTION_MS;
  const pruned = entries
    .filter((e) => e.deletedAt >= cutoff)
    .sort((a, b) => a.deletedAt - b.deletedAt)
    .slice(-MAX_ENTRIES);
  const journal: TombstoneJournal = { version: 1, entries: pruned };
  const tmp = journalPath(repoDir) + '.tmp.' + process.pid;
  try {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(journal, null, 2));
    fs.renameSync(tmp, journalPath(repoDir));
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/**
 * CR-7 (CODE-REVIEW-2): auto-resolve a rebase conflict that is confined to
 * `tombstones.json`. Two machines that recorded deletions before their first
 * pull both commit their own journal version → `pull --rebase` conflicts →
 * without this, sync deadlocks until manual resolution (push is rejected
 * non-fast-forward, full cycles abort).
 *
 * Strategy: union-merge the entries of both conflict stages (:2 ours / :3
 * theirs), dedupe by tombstoneKey, then the standard saveJournal pruning.
 * If ANY other file conflicts, or the merge fails, the rebase is aborted and
 * false is returned (the caller keeps its manual-resolution error path).
 */
export function resolveTombstoneConflict(
  repoDir: string,
  gitRun: (cwd: string, args: string[]) => { exitCode: number; stdout: string; stderr?: string }
): boolean {
  // Any failure leaves the repo mid-rebase — ALWAYS abort so the caller (or
  // the next cycle) starts from a clean tree. The function is self-contained:
  // on false the rebase is already over.
  const fail = (): boolean => {
    try { gitRun(repoDir, ['rebase', '--abort']); } catch { /* ignore */ }
    return false;
  };
  try {
    // 1. The conflict must be confined to tombstones.json — otherwise manual.
    const conflicts = gitRun(repoDir, ['diff', '--name-only', '--diff-filter=U']);
    if (conflicts.exitCode !== 0) return fail();
    const files = conflicts.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (files.length === 0) return fail();
    const foreign = files.filter((f) => f.replace(/\\/g, '/') !== TOMBSTONES_FILE);
    if (foreign.length > 0) return fail();

    // 2. Read both stages of the journal. Missing/corrupt side → contribute nothing.
    const readStage = (stage: number): Tombstone[] => {
      const res = gitRun(repoDir, ['show', ':' + stage + ':' + TOMBSTONES_FILE]);
      if (res.exitCode !== 0) return [];
      try {
        const parsed = JSON.parse(res.stdout) as TombstoneJournal;
        if (!parsed || !Array.isArray(parsed.entries)) return [];
        return parsed.entries.filter(
          (e) => e && typeof e.rel === 'string' && typeof e.area === 'string' && typeof e.deletedAt === 'number'
        );
      } catch {
        return [];
      }
    };
    const ours = readStage(2);
    const theirs = readStage(3);

    // 3. Union-merge, dedupe by identity, prune (saveJournal does the pruning).
    const byKey = new Map<string, Tombstone>();
    for (const e of ours) byKey.set(tombstoneKey(e), e);
    for (const e of theirs) byKey.set(tombstoneKey(e), e);
    saveJournal(repoDir, Array.from(byKey.values()));

    // 4. Stage the merged journal and continue the rebase non-interactively.
    const add = gitRun(repoDir, ['add', TOMBSTONES_FILE]);
    if (add.exitCode !== 0) return fail();
    const cont = gitRun(repoDir, ['-c', 'core.editor=true', 'rebase', '--continue']);
    if (cont.exitCode !== 0) {
      const err = (cont.stderr || '').toLowerCase();
      // The replayed commit became empty after the union-merge (its entries
      // already exist upstream) — dropping it is safe.
      if (err.includes('no changes') || err.includes('nothing to commit') || err.includes('empty')) {
        const skip = gitRun(repoDir, ['rebase', '--skip']);
        if (skip.exitCode !== 0) return fail();
        return true;
      }
      return fail();
    }
    return true;
  } catch {
    return fail();
  }
}

export interface RecordResult {
  tombstone: Tombstone;
  repoRemoved: boolean;
}

/** Record a deletion by (area, rel): append tombstone + remove the repo copy.
 *  CR-5 (CODE-REVIEW-2): `deletedAt` should be the time of the WATCHER EVENT,
 *  not of the sync cycle — otherwise a file the user recreated during the
 *  queue→sync window gets stamped with a later time and the recreate guard
 *  (mtime > deletedAt) fails to protect it. When the same path is re-recorded
 *  (delete → recreate → delete again), the existing entry is refreshed so the
 *  newest deletion time wins on every machine. */
export function recordDeletionByArea(
  repoDir: string,
  machineId: string,
  area: SyncArea,
  rel: string,
  existing: Tombstone[],
  deletedAt?: number,
  roots?: SyncRoots
): RecordResult | null {
  if (!rel) return null;

  // CR-20 (CODE-REVIEW-4): staleness check. The repo copy is removed
  // IMMEDIATELY below and the tombstone propagates to every machine — a wrong
  // removal is unrecoverable from the repo working tree (only git history
  // keeps it). If `roots` is known, verify the local file is REALLY gone at
  // record time: a file recreated between the watcher event and this cycle
  // cancels the deletion (no tombstone, repo copy untouched). Callers check
  // too, but this function must be safe on its own.
  if (roots) {
    const local = localPathFor(area, rel, roots);
    if (local) {
      try {
        if (fs.existsSync(local)) return null; // recreated — deletion is stale
      } catch { /* unreadable check — fall through to legacy behaviour */ }
    }
  }

  // Deduplicate: the same path may be reported twice before the next commit
  const already = existing.find((e) => e.area === area && e.rel === rel);
  const when = deletedAt ?? Date.now();
  let tombstone: Tombstone;
  if (already) {
    already.deletedAt = when;
    already.machineId = machineId;
    tombstone = already;
  } else {
    tombstone = {
      area,
      rel,
      deletedAt: when,
      machineId,
    };
    existing.push(tombstone);
  }

  let repoRemoved = false;
  const rp = path.join(repoDir, repoPathFor(area, rel));
  try {
    if (fs.existsSync(rp)) {
      fs.unlinkSync(rp);
      repoRemoved = true;
    }
  } catch { /* the file is gone either way; git records the deletion */ }

  return { tombstone, repoRemoved };
}

/**
 * Record a local deletion: drop the repo copy and append a tombstone.
 * The repo copy MUST be removed before the repo→local pass runs, otherwise
 * mergeCopyFile() would restore the file we just deleted.
 * Returns null when the path does not belong to any synced area.
 */
export function recordDeletion(
  repoDir: string,
  machineId: string,
  absPath: string,
  roots: SyncRoots,
  existing: Tombstone[],
  deletedAt?: number
): RecordResult | null {
  const cls = classifyPath(absPath, roots);
  if (!cls) return null;
  // CR-20: pass roots so the staleness check runs inside recordDeletionByArea
  return recordDeletionByArea(repoDir, machineId, cls.area, cls.rel, existing, deletedAt, roots);
}

export interface ApplyResult {
  /** Local files deleted because of a tombstone. */
  deleted: string[];
  /** True when the batch was capped at maxPerCycle (the rest stays pending). */
  throttled: boolean;
  /** Tombstones not yet applied on this machine (incl. offline-skipped). */
  pendingCount: number;
  /** Tombstones created before this machine started — per the user's rule
   *  ("deletions made while a machine was offline do not take effect") they
   *  are reported but never applied automatically. */
  skippedOffline: number;
  /** CR-16 (CODE-REVIEW-3): tombstones left pending because the batch was
   *  capped at maxPerCycle — they are applied on the next cycle. */
  remaining: number;
}

/**
 * Apply tombstones this machine has not applied yet, with two guards:
 *  1. Offline gate — only tombstones created at/after `startupTime` are applied.
 *     A deletion that happened while this machine was off is reported, not applied.
 *  2. Recreate guard — if the local file exists again with an mtime newer than
 *     the deletion, the user recreated it on purpose; keep it.
 * Per-machine markers live in `state.appliedTombstones` (local, not committed).
 */
export function applyJournal(
  repoDir: string,
  state: { appliedTombstones?: string[] },
  roots: SyncRoots,
  maxPerCycle: number,
  startupTime: number
): ApplyResult {
  const result: ApplyResult = { deleted: [], throttled: false, pendingCount: 0, skippedOffline: 0, remaining: 0 };
  const applied = new Set(state.appliedTombstones ?? []);
  const pendingAll = loadJournal(repoDir)
    .filter((e) => !applied.has(tombstoneKey(e)))
    // CR-16: oldest first, so a capped batch drains the oldest tombstones.
    .sort((a, b) => a.deletedAt - b.deletedAt);
  result.pendingCount = pendingAll.length;
  if (pendingAll.length === 0) return result;

  const pending = pendingAll.filter((e) => e.deletedAt >= startupTime);
  result.skippedOffline = pendingAll.length - pending.length;
  if (pending.length === 0) return result;

  // CR-16 (CODE-REVIEW-3): safety valve caps the batch at maxPerCycle, but
  // the excess stays PENDING and is applied on the next cycle (oldest first,
  // which is the natural order of pendingAll). The old "stop everything"
  // behaviour deadlocked deletions for up to 30 days when a single directory
  // with >maxPerCycle files was removed — one tombstone storm blocked all
  // future deletions, including small legitimate ones.
  // Storm protection is still provided by the offline gate above: a burst of
  // tombstones created while this machine was offline is reported, not applied.
  let batch = pending;
  if (pending.length > maxPerCycle) {
    result.throttled = true;
    batch = pending.slice(0, maxPerCycle);
    result.remaining = pending.length - maxPerCycle;
  }

  for (const entry of batch) {
    const local = localPathFor(entry.area, entry.rel, roots);
    if (!local) {
      // Root unknown for this area — nothing to delete, mark done.
      applied.add(tombstoneKey(entry));
      continue;
    }

    // CR-21 (CODE-REVIEW-4): staleness check BEFORE the local unlink. The old
    // code set the applied marker unconditionally and treated an unreadable
    // mtime as "old" (mtime=0 → unlink) — a file whose stat failed (OneDrive
    // placeholder offline, AV lock, permissions) was deleted WITHOUT the
    // recreate guard ever running, and the marker made the deletion permanent.
    // Now the marker is only set once a DEFINITE outcome is reached:
    //   * file already gone        → marker (nothing to delete)
    //   * mtime > deletedAt        → marker (recreated on purpose — keep)
    //   * unlink succeeded         → marker (deleted)
    //   * stat/unlink failed       → NO marker: the file is kept and the
    //                                tombstone stays pending for the next cycle.
    let exists = false;
    try { exists = fs.existsSync(local); } catch { continue; } // unknown state — keep
    if (!exists) {
      applied.add(tombstoneKey(entry));
      continue;
    }

    // Recreate guard: file reappeared after the deletion → keep it.
    // A stat failure means the guard CANNOT run — keep the file, retry later.
    let mtime: number;
    try { mtime = fs.statSync(local).mtimeMs; } catch { continue; }
    if (mtime > entry.deletedAt) {
      applied.add(tombstoneKey(entry));
      continue;
    }

    try {
      fs.unlinkSync(local);
      applied.add(tombstoneKey(entry));
      result.deleted.push(entry.rel);
    } catch { /* locked or vanished — no marker; next cycle re-checks */ }
  }

  state.appliedTombstones = Array.from(applied);
  return result;
}

/**
 * Find the newest commit that still CONTAINED a path, so it can be restored.
 * CR-3 (CODE-REVIEW-2): `git log -1 -- <path>` returns the last commit that
 * TOUCHED the path — in the normal tombstone flow that is the DELETION commit,
 * whose tree has no such path, and `git checkout <it> -- <path>` then fails
 * with "pathspec did not match". Walk the log newest-first and return the
 * first commit where the path actually exists (`git cat-file -e` exit 0).
 * Returns null when git has no record of the path.
 */
export function findLastCommitWithFile(repoDir: string, repoRelPath: string, gitRun: (cwd: string, args: string[]) => { exitCode: number; stdout: string }): string | null {
  const p = repoRelPath.replace(/\\/g, '/');
  const res = gitRun(repoDir, ['log', '--all', '-30', '--format=%H', '--', p]);
  if (res.exitCode !== 0 || !res.stdout.trim()) return null;
  for (const raw of res.stdout.trim().split('\n')) {
    const commit = raw.trim();
    if (!commit) continue;
    const exists = gitRun(repoDir, ['cat-file', '-e', commit + ':' + p]);
    if (exists.exitCode === 0) return commit;
  }
  return null;
}

// ============================================================
// Persistent manifest — detects deletions made while OpenCode was off
// ============================================================
// The watcher only sees deletions that happen while it runs. A manifest of
// local files (path→sha256) persisted in .git/opencode-sync/ lets a FULL sync
// cycle diff disk against the last known state and record tombstones for files
// that disappeared offline. Stored inside .git/ → never committed.

export interface Manifest {
  version: 1;
  /** key = "<area>:<rel>" → sha256 of file content */
  files: Record<string, string>;
}

const MANIFEST_FILE = 'manifest.json';

export function manifestPath(repoDir: string): string {
  const gitStateDir = path.join(repoDir, '.git', 'opencode-sync');
  if (fs.existsSync(gitStateDir)) return path.join(gitStateDir, MANIFEST_FILE);
  return path.join(repoDir, MANIFEST_FILE);
}

/** Load the manifest; null when absent or corrupt (first run → build baseline). */
export function loadManifest(repoDir: string): Manifest | null {
  try {
    const p = manifestPath(repoDir);
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Manifest;
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Save the manifest atomically. */
export function saveManifest(repoDir: string, files: Record<string, string>): void {
  const manifest: Manifest = { version: 1, files };
  const tmp = manifestPath(repoDir) + '.tmp.' + process.pid;
  try {
    fs.mkdirSync(path.dirname(manifestPath(repoDir)), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(manifest));
    fs.renameSync(tmp, manifestPath(repoDir));
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function manifestKey(area: SyncArea, rel: string): string {
  return `${area}:${rel}`;
}

/**
 * Scan a local directory recursively and return "<rel>" → sha256 for every
 * file that passes the exclude patterns. Used for workspace and plugins areas.
 *
 * CR-15 (CODE-REVIEW-3): when `readErrors` is provided, relative paths whose
 * content could not be read (OneDrive placeholder offline, antivirus lock,
 * permissions) are recorded there instead of being silently dropped. The
 * manifest diff MUST treat such keys as "unknown", not "deleted" — otherwise
 * a transient read failure propagates a deletion to every other machine.
 */
export function scanAreaFiles(
  root: string,
  hashFile: (absPath: string) => string,
  isExcluded: (rel: string) => boolean,
  readErrors?: Set<string>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!root || !fs.existsSync(root)) return out;

  function scan(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // inaccessible directory
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        // CR-6 (CODE-REVIEW-2): check the directory by its BASENAME too (same
        // semantics as workspace-sync.listFiles) — otherwise nested excluded
        // directories (e.g. src/node_modules/) are traversed and hashed every
        // cycle, wasting time and producing phantom tombstones for files that
        // are never synced.
        if (isExcluded(rel + '/') || isExcluded(entry.name + '/')) continue;
        scan(full);
      } else if (entry.isFile()) {
        if (isExcluded(rel)) continue;
        try {
          out[rel] = hashFile(full);
        } catch {
          // CR-15: unreadable file — report it, do NOT treat as deleted.
          if (readErrors) readErrors.add(rel);
        }
      }
    }
  }

  scan(root);
  return out;
}

// ============================================================
// Restore — git history is the only copy of deleted content
// ============================================================

export interface RestoreOutcome {
  ok: boolean;
  message: string;
}

/**
 * Resolve a user-supplied path (local absolute/relative path OR repo-relative
 * path like "workspace/foo.ts") onto (area, rel).
 */
export function resolveRestoreTarget(
  input: string,
  roots: SyncRoots
): { area: SyncArea; rel: string } | null {
  const trimmed = input.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed) return null;

  // Repo-relative forms first (unambiguous)
  if (trimmed.startsWith('workspace/')) return { area: 'workspace', rel: trimmed.slice('workspace/'.length) };
  if (trimmed.startsWith('configs/plugins/')) return { area: 'plugins', rel: trimmed.slice('configs/plugins/'.length) };
  if (trimmed.startsWith('configs/')) return { area: 'configs', rel: trimmed.slice('configs/'.length) };
  if (trimmed.startsWith('sessions/')) return { area: 'sessions', rel: trimmed.slice('sessions/'.length) };

  // Local path forms
  const abs = path.isAbsolute(input) ? input : path.resolve(input);
  return classifyPath(abs, roots);
}

/**
 * Restore a deleted file: check it out of the last commit that had it, copy it
 * back to the local location, and drop its tombstones from the journal.
 * The restored file is committed by the next sync cycle (or immediately when
 * `commit` is provided).
 */
export function restoreFile(
  repoDir: string,
  input: string,
  roots: SyncRoots,
  gitRun: (cwd: string, args: string[]) => { exitCode: number; stdout: string; stderr?: string }
): RestoreOutcome {
  const target = resolveRestoreTarget(input, roots);
  if (!target) {
    return { ok: false, message: `Cannot resolve path to a synced area: ${input}` };
  }

  const repoRel = repoPathFor(target.area, target.rel).replace(/\\/g, '/');
  const commit = findLastCommitWithFile(repoDir, repoRel, gitRun);
  if (!commit) {
    return { ok: false, message: `Git history has no record of "${repoRel}" — nothing to restore` };
  }

  // 1. Restore inside the repo working tree
  const checkout = gitRun(repoDir, ['checkout', commit, '--', repoRel]);
  if (checkout.exitCode !== 0) {
    return { ok: false, message: `git checkout failed for ${repoRel}: ${(checkout.stderr || '').trim() || 'exit ' + checkout.exitCode}` };
  }

  // 2. Drop tombstones for this path — the deletion is undone.
  // CR-11 (CODE-REVIEW-2): this MUST run before any early return below —
  // otherwise a leftover tombstone deletes the restored file again on other
  // machines (they have not applied it yet).
  try {
    const journal = loadJournal(repoDir);
    const kept = journal.filter((e) => !(e.area === target.area && e.rel === target.rel));
    if (kept.length !== journal.length) saveJournal(repoDir, kept);
  } catch { /* journal cleanup is best-effort */ }

  // 3. Copy repo copy back to the local location
  const local = localPathFor(target.area, target.rel, roots);
  if (!local) {
    return { ok: true, message: `Restored in repo (${repoRel}); local area root unknown — copy manually if needed` };
  }
  const repoCopy = path.join(repoDir, repoRel);
  try {
    if (fs.existsSync(local)) {
      return { ok: true, message: `File already exists locally (${local}); repo copy restored at ${repoRel}` };
    }
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.copyFileSync(repoCopy, local);
  } catch (err) {
    return { ok: false, message: `Restored in repo but local copy failed: ${(err as Error).message}` };
  }

  return { ok: true, message: `Restored ${target.rel} from ${commit.slice(0, 8)} — local: ${local}` };
}