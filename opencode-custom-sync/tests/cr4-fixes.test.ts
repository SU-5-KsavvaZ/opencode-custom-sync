/**
 * Tests for the CODE-REVIEW-4 fixes (CR-20, CR-21, CR-22, CR-23).
 * No network. Pure temp-dir tests + one engine-level push-mode test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// CR-21/CR-22/CR-25 need simulated fs failures (statSync / readdirSync /
// readFileSync). Node's fs namespace is immutable under vitest 1.x, so the
// whole module is mocked with a delegating wrapper; failure injection is
// enabled per-test via globalThis flags (see the tests that set them).
const cr4Flags = globalThis as unknown as {
  __cr4FailStat?: boolean;
  __cr4FailReaddir?: boolean;
  __cr4ReaddirTarget?: string;
  __cr4FailRead?: boolean;
  __cr4ReadTarget?: string;
};
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrapped: Record<string | symbol, unknown> = { ...actual };
  wrapped.statSync = ((p: unknown, o?: unknown) => {
    const f = globalThis as unknown as { __cr4FailStat?: boolean };
    if (f.__cr4FailStat && typeof p === 'string' && p.replace(/\\/g, '/').endsWith('placeholder.txt')) {
      throw Object.assign(new Error('simulated stat failure'), { code: 'EPERM' });
    }
    return (actual.statSync as (...a: unknown[]) => unknown)(p, o);
  }) as typeof actual.statSync;
  wrapped.readdirSync = ((p: unknown, o?: unknown) => {
    const f = globalThis as unknown as { __cr4FailReaddir?: boolean; __cr4ReaddirTarget?: string };
    if (
      f.__cr4FailReaddir && typeof p === 'string' && f.__cr4ReaddirTarget &&
      p.replace(/\\/g, '/').replace(/\/+$/, '') === f.__cr4ReaddirTarget.replace(/\\/g, '/').replace(/\/+$/, '')
    ) {
      throw Object.assign(new Error('simulated readdir failure'), { code: 'EPERM' });
    }
    return (actual.readdirSync as (...a: unknown[]) => unknown)(p, o);
  }) as typeof actual.readdirSync;
  wrapped.readFileSync = ((p: unknown, o?: unknown) => {
    const f = globalThis as unknown as { __cr4FailRead?: boolean; __cr4ReadTarget?: string };
    if (
      f.__cr4FailRead && typeof p === 'string' && f.__cr4ReadTarget &&
      p.replace(/\\/g, '/') === f.__cr4ReadTarget.replace(/\\/g, '/')
    ) {
      throw Object.assign(new Error('simulated read failure'), { code: 'EPERM' });
    }
    return (actual.readFileSync as (...a: unknown[]) => unknown)(p, o);
  }) as typeof actual.readFileSync;
  return wrapped as typeof actual;
});
import {
  recordDeletionByArea,
  recordDeletion,
  applyJournal,
  loadJournal,
  saveJournal,
  repoPathFor,
  type SyncRoots,
} from '../src/deletions.js';
import { startWatcher, type FileChange } from '../src/watcher.js';
import { syncEngine } from '../src/sync-engine.js';
import { git } from '../src/git.js';
import { saveSyncState, loadSyncState } from '../src/state.js';
import type { SyncConfig, PendingDeletion, SyncState } from '../src/types.js';

function mktemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-'));
}

let base: string;
let repoDir: string;
let configDir: string;
let workspaceRoot: string;
let sessionsDir: string;
let roots: SyncRoots;

beforeEach(() => {
  base = mktemp('cr4-test');
  repoDir = path.join(base, 'repo');
  configDir = path.join(base, 'config');
  workspaceRoot = path.join(base, 'work');
  sessionsDir = path.join(base, 'sessions');
  for (const d of [repoDir, configDir, workspaceRoot, sessionsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.mkdirSync(path.join(repoDir, 'workspace'), { recursive: true });
  roots = { configDir, sessionsDir, workspaceRoot };
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

// ============================================================
// CR-20 — recordDeletionByArea staleness check before repo removal
// ============================================================

describe('CR-20 — recordDeletionByArea verifies the local file is really gone', () => {
  it('returns null and keeps the repo copy when the local file EXISTS (recreated)', () => {
    const local = path.join(workspaceRoot, 'x.txt');
    fs.writeFileSync(local, 'recreated');
    // Repo copy exists — a wrong removal would propagate the deletion everywhere
    const rp = path.join(repoDir, repoPathFor('workspace', 'x.txt'));
    fs.writeFileSync(rp, 'repo copy');

    const journal: ReturnType<typeof loadJournal> = [];
    const rec = recordDeletionByArea(repoDir, 'm1', 'workspace', 'x.txt', journal, undefined, roots);

    expect(rec).toBeNull();
    expect(journal).toHaveLength(0);           // no tombstone recorded
    expect(fs.existsSync(rp)).toBe(true);      // repo copy untouched
    expect(fs.existsSync(local)).toBe(true);
  });

  it('records the tombstone and removes the repo copy when the local file is gone', () => {
    const rp = path.join(repoDir, repoPathFor('workspace', 'y.txt'));
    fs.writeFileSync(rp, 'repo copy');

    const journal: ReturnType<typeof loadJournal> = [];
    const rec = recordDeletionByArea(repoDir, 'm1', 'workspace', 'y.txt', journal, undefined, roots);

    expect(rec).not.toBeNull();
    expect(rec!.repoRemoved).toBe(true);
    expect(journal).toHaveLength(1);
    expect(fs.existsSync(rp)).toBe(false);
  });

  it('recordDeletion passes roots — recreated file is NOT recorded', () => {
    const local = path.join(workspaceRoot, 'z.txt');
    fs.writeFileSync(local, 'recreated');
    const rp = path.join(repoDir, repoPathFor('workspace', 'z.txt'));
    fs.writeFileSync(rp, 'repo copy');

    const journal: ReturnType<typeof loadJournal> = [];
    const rec = recordDeletion(repoDir, 'm1', local, roots, journal);

    expect(rec).toBeNull();
    expect(journal).toHaveLength(0);
    expect(fs.existsSync(rp)).toBe(true);
  });

  it('backward compatible: without roots the legacy behaviour applies', () => {
    const rp = path.join(repoDir, repoPathFor('workspace', 'w.txt'));
    fs.writeFileSync(rp, 'repo copy');

    const journal: ReturnType<typeof loadJournal> = [];
    const rec = recordDeletionByArea(repoDir, 'm1', 'workspace', 'w.txt', journal);

    expect(rec).not.toBeNull();
    expect(journal).toHaveLength(1);
    expect(fs.existsSync(rp)).toBe(false);
  });
});

// ============================================================
// CR-21 — applyJournal staleness check before the local unlink
// ============================================================

describe('CR-21 — applyJournal never deletes a file it could not verify', () => {
  it('keeps the file and sets NO marker when unlink fails (locked / directory)', () => {
    // A directory at the tombstoned path: existsSync=true, statSync works,
    // unlinkSync fails (EPERM/EISDIR) — the tombstone must stay pending.
    const local = path.join(workspaceRoot, 'locked');
    fs.mkdirSync(local);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(local, past, past);

    saveJournal(repoDir, [
      { area: 'workspace', rel: 'locked', deletedAt: Date.now(), machineId: 'm2' },
    ]);

    const state = { appliedTombstones: [] as string[] };
    const res = applyJournal(repoDir, state, roots, 100, Date.now() - 30_000);

    expect(res.deleted).toHaveLength(0);
    expect(fs.existsSync(local)).toBe(true);       // file kept
    expect(state.appliedTombstones).toHaveLength(0); // NO marker — retry next cycle
    expect(res.pendingCount).toBe(1);
  });

  it('keeps the file and sets NO marker when statSync fails (unreadable mtime)', () => {
    const local = path.join(workspaceRoot, 'placeholder.txt');
    fs.writeFileSync(local, 'one-drive placeholder');

    cr4Flags.__cr4FailStat = true;
    try {
      saveJournal(repoDir, [
        { area: 'workspace', rel: 'placeholder.txt', deletedAt: Date.now(), machineId: 'm2' },
      ]);

      const state = { appliedTombstones: [] as string[] };
      const res = applyJournal(repoDir, state, roots, 100, Date.now() - 30_000);

      expect(res.deleted).toHaveLength(0);
      expect(fs.existsSync(local)).toBe(true);         // file kept — old code DELETED it
      expect(state.appliedTombstones).toHaveLength(0); // no marker — retry when readable
    } finally {
      cr4Flags.__cr4FailStat = false;
    }
  });

  it('deletes normally when stat succeeds and mtime is older than deletedAt', () => {
    const local = path.join(workspaceRoot, 'stale.txt');
    fs.writeFileSync(local, 'x');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(local, past, past);

    saveJournal(repoDir, [
      { area: 'workspace', rel: 'stale.txt', deletedAt: Date.now(), machineId: 'm2' },
    ]);

    const state = { appliedTombstones: [] as string[] };
    const res = applyJournal(repoDir, state, roots, 100, Date.now() - 30_000);

    expect(res.deleted).toEqual(['stale.txt']);
    expect(fs.existsSync(local)).toBe(false);
    expect(state.appliedTombstones).toHaveLength(1);
  });
});

// ============================================================
// CR-22 — watcher periodic scan: unreadable directory ≠ deletions
// ============================================================

describe('CR-22 — scanForChanges does not mass-report deletions for an unreadable dir', () => {
  it('a file that exists but is missing from a failed scan produces NO delete event', async () => {
    const dir = mktemp('cr22-watch');
    const filePath = path.join(dir, 'session1.json');
    fs.writeFileSync(filePath, '{"a":1}');

    const events: FileChange[] = [];
    const stop = startWatcher([dir], (changes) => events.push(...changes), 50, 80);

    try {
      // Wait for the first scan to register the file (add event)
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !events.some((e) => e.eventType === 'add')) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(events.some((e) => e.eventType === 'add')).toBe(true);
      events.length = 0;

      // Simulate the directory becoming unreadable (OneDrive offline / AV lock)
      cr4Flags.__cr4ReaddirTarget = dir;
      cr4Flags.__cr4FailReaddir = true;

      // Give the periodic scan several chances to (wrongly) report deletions
      await new Promise((r) => setTimeout(r, 400));
      cr4Flags.__cr4FailReaddir = false;

      const deletes = events.filter((e) => e.eventType === 'delete');
      expect(deletes).toHaveLength(0); // CR-22: file exists → not a deletion
      expect(fs.existsSync(filePath)).toBe(true);

      // A REAL deletion must still be reported
      fs.unlinkSync(filePath);
      const deadline2 = Date.now() + 5_000;
      while (Date.now() < deadline2 && !events.some((e) => e.eventType === 'delete')) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(events.some((e) => e.eventType === 'delete' && e.filePath === filePath)).toBe(true);
    } finally {
      stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================
// CR-23 — pendingDeletions ARE processed in push mode (verification)
// ============================================================

describe('CR-23 — syncEngine processes the watcher deletion queue in push mode', () => {
  function baseConfig(): SyncConfig {
    return {
      repo: { url: path.join(repoDir, 'no-such-remote.git').replace(/\\/g, '/'), branch: 'main' },
      auth: { method: 'token', token: '' },
      encryption: { method: 'aes-256-gcm' },
      tracks: {
        configs: false,
        secrets: false,
        sessions: false,
        workspace: { include: ['./'], exclude: [] },
      },
      conflict: { strategy: 'merge', onUnresolvable: 'keep-local' },
      polling: { enabled: false },
      deletions: { enabled: true, maxPerCycle: 100 },
      autoPull: false,
      autoPush: false,
    };
  }

  it('records the tombstone, removes the repo copy and drains the queue (skipPull=true)', async () => {
    git(repoDir, ['init']);

    // Known file: repo copy exists, local copy deleted (watcher will report it)
    const local = path.join(workspaceRoot, 'known.txt');
    const rp = path.join(repoDir, repoPathFor('workspace', 'known.txt'));
    fs.writeFileSync(rp, 'repo copy');

    const queue: PendingDeletion[] = [{ path: local, at: Date.now() }];

    // Push mode: no pull, no repo→local — source 2 must still run
    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, true, queue);

    expect(res.success).toBe(true);
    const journal = loadJournal(repoDir);
    expect(journal).toHaveLength(1);
    expect(journal[0].rel.replace(/\\/g, '/')).toBe('known.txt');
    expect(fs.existsSync(rp)).toBe(false); // repo copy removed
    expect(queue).toHaveLength(0);         // queue drained only after recording
  });

  it('cancels a recreated file and still drains the queue', async () => {
    git(repoDir, ['init']);

    const local = path.join(workspaceRoot, 'reborn.txt');
    const rp = path.join(repoDir, repoPathFor('workspace', 'reborn.txt'));
    fs.writeFileSync(rp, 'repo copy');
    fs.writeFileSync(local, 'user recreated it'); // exists again at sync time

    const queue: PendingDeletion[] = [{ path: local, at: Date.now() }];

    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, true, queue);

    expect(res.success).toBe(true);
    expect(loadJournal(repoDir)).toHaveLength(0); // no tombstone
    expect(fs.existsSync(rp)).toBe(true);         // repo copy kept
    expect(queue).toHaveLength(0);                 // queue drained
  });
});

// ============================================================
// CR-24 — new machine + autoPush: the offline gate must NOT mass-delete
// ============================================================
// A brand-new machine clones the repo (journal full of tombstones created by
// OTHER machines weeks ago) and starts syncing with autoPush=true. Without a
// working offline gate the first cycle would apply every foreign tombstone —
// deleting all matching local files at once and propagating the mass deletion
// to every other machine. PROCESS_START (module import time) is the gate:
// foreign tombstones have deletedAt < PROCESS_START → reported, never applied.

describe('CR-24 — new machine: foreign tombstones are reported, not applied', () => {
  function newMachineConfig(): SyncConfig {
    return {
      repo: { url: path.join(repoDir, 'no-such-remote.git').replace(/\\/g, '/'), branch: 'main' },
      auth: { method: 'token', token: '' },
      encryption: { method: 'aes-256-gcm' },
      tracks: {
        configs: false,
        secrets: false,
        sessions: true,
        sessionsDir,
        workspace: { include: ['./'], exclude: [] },
      },
      conflict: { strategy: 'merge', onUnresolvable: 'keep-local' },
      polling: { enabled: false },
      deletions: { enabled: true, maxPerCycle: 100 },
      autoPull: false,
      autoPush: true, // the dangerous combination from the report
    };
  }

  it('keeps every local session when the journal holds old foreign tombstones', async () => {
    git(repoDir, ['init']);

    // Three session files downloaded on this (new) machine
    for (const name of ['s1.json', 's2.json', 's3.json']) {
      fs.writeFileSync(path.join(sessionsDir, name), '{"a":1}');
    }

    // Journal from OTHER machines: tombstones created an hour ago, i.e.
    // before PROCESS_START (module import time) — all "made while offline"
    const hourAgo = Date.now() - 3_600_000;
    saveJournal(repoDir, [
      { area: 'sessions', rel: 's1.json', deletedAt: hourAgo, machineId: 'machine-A' },
      { area: 'sessions', rel: 's2.json', deletedAt: hourAgo, machineId: 'machine-A' },
      { area: 'sessions', rel: 's3.json', deletedAt: hourAgo - 1000, machineId: 'machine-B' },
    ]);

    // Push mode (skipPull=true) — exactly what the watcher/autoPush path runs
    const res = await syncEngine(repoDir, newMachineConfig(), repoDir, configDir, workspaceRoot, true);

    // Offline gate: all three tombstones skipped, nothing deleted
    expect(res.deletionsSkippedOffline).toBe(3);
    expect(res.deletionsApplied ?? 0).toBe(0);
    for (const name of ['s1.json', 's2.json', 's3.json']) {
      expect(fs.existsSync(path.join(sessionsDir, name))).toBe(true);
    }

    // Tombstones stay pending (reported for sync_restore, never auto-applied)
    expect(loadJournal(repoDir)).toHaveLength(3);
  });
});

// ============================================================
// CR-25 — watcher periodic scan: unreadable file ≠ false change
// ============================================================
// fileHash(filePath, prevHash) returns prevHash on a read error, but the
// periodic scan used to call fileHash(filePath) WITHOUT prevHash — a
// temporarily unreadable file (OneDrive placeholder offline, AV lock) fired a
// false 'change' event and stored '' in hashIndex, poisoning it until the
// file became readable again (which then fired another 'change').

describe('CR-25 — scanForChanges keeps the known hash when a read fails', () => {
  it('an unreadable file produces no change event and poisons no hash', async () => {
    const dir = mktemp('cr25-watch');
    const filePath = path.join(dir, 'stable.json');
    fs.writeFileSync(filePath, '{"v":1}');

    const events: FileChange[] = [];
    // scanInterval 150ms; cooldown after an event is 3s (watcher internal)
    const stop = startWatcher([dir], (changes) => events.push(...changes), 50, 150);

    try {
      // Wait for the first scan to register the file (add event, hash H1)
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !events.some((e) => e.eventType === 'add')) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(events.some((e) => e.eventType === 'add')).toBe(true);
      events.length = 0;

      // File becomes temporarily unreadable (simulated OneDrive placeholder)
      cr4Flags.__cr4ReadTarget = filePath;
      cr4Flags.__cr4FailRead = true;

      // Wait past the 3s cooldown so several scans run while unreadable
      await new Promise((r) => setTimeout(r, 4_000));

      // No false 'change' while unreadable (fileHash returns prevHash)
      expect(events.filter((e) => e.filePath === filePath)).toHaveLength(0);

      // File readable again — hashIndex must still hold the REAL hash, so no
      // event fires (the old code stored '' and fired a false 'change' here).
      cr4Flags.__cr4FailRead = false;
      await new Promise((r) => setTimeout(r, 600));
      expect(events.filter((e) => e.filePath === filePath)).toHaveLength(0);

      // A REAL content change is still detected
      fs.writeFileSync(filePath, '{"v":2}');
      const deadline2 = Date.now() + 5_000;
      while (Date.now() < deadline2 && !events.some((e) => e.eventType === 'change')) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(events.some((e) => e.eventType === 'change' && e.filePath === filePath)).toBe(true);
    } finally {
      cr4Flags.__cr4FailRead = false;
      stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================
// CR-27 — collectChanges (fs.watch path): unreadable file ≠ false change
// ============================================================
// Same bug class as CR-25 on the fs.watch→debounce→collectChanges path:
// an existing-but-unreadable file hashed to '' → false 'change' event AND
// hashIndex.delete() → the next scan fired a spurious 'add' as well.

describe('CR-27 — collectChanges keeps the known hash when a read fails', () => {
  it('a modified-but-unreadable file fires no event and keeps its hash', async () => {
    const dir = mktemp('cr27-watch');
    const filePath = path.join(dir, 'session.json');
    fs.writeFileSync(filePath, '{"v":1}');

    const events: FileChange[] = [];
    // scanInterval 500ms so the periodic scan does NOT beat the fs.watch
    // debounce (50ms) to the modified file — isolates the collectChanges path
    const stop = startWatcher([dir], (changes) => events.push(...changes), 50, 500);

    try {
      // Wait for the first scan to register the file (add event, hash H1)
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !events.some((e) => e.eventType === 'add')) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(events.some((e) => e.eventType === 'add')).toBe(true);

      // Wait out the 3s cooldown the add event sets (fs.watch events are
      // ignored during cooldown)
      await new Promise((r) => setTimeout(r, 3_200));
      events.length = 0;

      // File becomes unreadable, THEN is modified — fs.watch fires, the
      // debounce runs collectChanges while the file cannot be read
      cr4Flags.__cr4ReadTarget = filePath;
      cr4Flags.__cr4FailRead = true;
      fs.writeFileSync(filePath, '{"v":2}');

      // Give both the debounce (50ms) and a periodic scan time to run
      await new Promise((r) => setTimeout(r, 800));

      // No false event of ANY kind while unreadable (CR-27)
      expect(events.filter((e) => e.filePath === filePath)).toHaveLength(0);

      // Readable again: hashIndex still holds H1, so the real change to v2
      // is reported as 'change' (the old code had deleted the entry and
      // would report 'add' instead).
      cr4Flags.__cr4FailRead = false;
      const deadline2 = Date.now() + 5_000;
      while (Date.now() < deadline2 && !events.some((e) => e.filePath === filePath)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(events.some((e) => e.filePath === filePath && e.eventType === 'change')).toBe(true);
      expect(events.some((e) => e.filePath === filePath && e.eventType === 'add')).toBe(false);
    } finally {
      cr4Flags.__cr4FailRead = false;
      stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================
// CR-26 — appliedTombstones cap aligned with the journal (2000)
// ============================================================
// The old 500-marker cap truncated markers of STILL-ALIVE tombstones, which
// were then re-processed (and re-reported as offline-skipped) every cycle for
// up to 30 days. The journal is hard-capped at 2000 entries (MAX_ENTRIES), so
// a 2000-marker cap can only drop markers of already-pruned tombstones.

describe('CR-26 — saveSyncState keeps markers for all live tombstones', () => {
  function mkState(count: number): SyncState {
    return {
      version: 3,
      lastSync: Date.now(),
      machineId: 'm1',
      hashes: {},
      remoteCommit: '',
      pendingChanges: [],
      appliedTombstones: Array.from({ length: count }, (_, i) => `workspace:f${i}@${1_000_000 + i}`),
    };
  }

  it('600 markers survive (the old 500 cap lost 100)', () => {
    git(repoDir, ['init']);
    saveSyncState(repoDir, mkState(600));
    const loaded = loadSyncState(repoDir, configDir);
    expect(loaded.appliedTombstones).toHaveLength(600);
    expect(loaded.appliedTombstones![0]).toBe('workspace:f0@1000000');
    expect(loaded.appliedTombstones![599]).toBe('workspace:f599@1000599');
  });

  it('2500 markers are capped at the 2000 most recent (journal size)', () => {
    git(repoDir, ['init']);
    saveSyncState(repoDir, mkState(2500));
    const loaded = loadSyncState(repoDir, configDir);
    expect(loaded.appliedTombstones).toHaveLength(2000);
    // the NEWEST markers are the ones kept
    expect(loaded.appliedTombstones![0]).toBe('workspace:f500@1000500');
    expect(loaded.appliedTombstones![1999]).toBe('workspace:f2499@1002499');
  });
});