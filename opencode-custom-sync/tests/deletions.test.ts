/**
 * Tests for the deletion-propagation module (tombstone journal, manifest,
 * restore). No network calls. Pure temp-dir tests.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import {
  classifyPath,
  tombstoneKey,
  loadJournal,
  saveJournal,
  recordDeletionByArea,
  recordDeletion,
  applyJournal,
  loadManifest,
  saveManifest,
  scanAreaFiles,
  manifestKey,
  resolveRestoreTarget,
  repoPathFor,
  localPathFor,
  journalPath,
  type SyncRoots,
} from '../src/deletions.js';
import { matchesExclude } from '../src/file-sync.js';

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
  base = mktemp('del-test');
  repoDir = path.join(base, 'repo');
  configDir = path.join(base, 'config');
  workspaceRoot = path.join(base, 'work');
  sessionsDir = path.join(base, 'sessions');
  for (const d of [repoDir, configDir, workspaceRoot, sessionsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  roots = { configDir, sessionsDir, workspaceRoot };
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

// ============================================================
// classifyPath — area resolution
// ============================================================

describe('classifyPath', () => {
  it('resolves plugin paths to the plugins area, not configs', () => {
    const cls = classifyPath(path.join(configDir, 'plugins', 'my-plugin.ts'), roots);
    expect(cls).toEqual({ area: 'plugins', rel: 'my-plugin.ts' });
  });

  it('resolves plain config files to the configs area', () => {
    const cls = classifyPath(path.join(configDir, 'sync.json'), roots);
    expect(cls).toEqual({ area: 'configs', rel: 'sync.json' });
  });

  it('resolves workspace files to the workspace area', () => {
    const cls = classifyPath(path.join(workspaceRoot, 'src', 'a.ts'), roots);
    expect(cls).toEqual({ area: 'workspace', rel: path.join('src', 'a.ts').replace(/\\/g, '/') });
  });

  it('resolves session files to the sessions area', () => {
    const cls = classifyPath(path.join(sessionsDir, 'plugin', 'dcp', 's1.json'), roots);
    expect(cls?.area).toBe('sessions');
  });

  it('returns null for paths outside every area', () => {
    expect(classifyPath(path.join(base, 'elsewhere', 'x.txt'), roots)).toBeNull();
  });
});

// ============================================================
// Journal persistence
// ============================================================

describe('tombstone journal', () => {
  it('round-trips entries and treats a missing file as empty', () => {
    expect(loadJournal(repoDir)).toEqual([]);
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'a.txt', deletedAt: Date.now(), machineId: 'm1' },
    ]);
    const loaded = loadJournal(repoDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].rel).toBe('a.txt');
  });

  it('survives a corrupt journal file', () => {
    fs.writeFileSync(journalPath(repoDir), '{ not json');
    expect(loadJournal(repoDir)).toEqual([]);
  });

  it('prunes entries older than the retention window', () => {
    const old = Date.now() - 60 * 24 * 60 * 60 * 1000; // 60 days
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'old.txt', deletedAt: old, machineId: 'm1' },
      { area: 'workspace', rel: 'new.txt', deletedAt: Date.now(), machineId: 'm1' },
    ]);
    const loaded = loadJournal(repoDir);
    expect(loaded.map((e) => e.rel)).toEqual(['new.txt']);
  });
});

// ============================================================
// recordDeletion*
// ============================================================

describe('recordDeletion', () => {
  it('removes the repo copy and appends a tombstone', () => {
    const repoCopy = path.join(repoDir, 'workspace', 'gone.txt');
    fs.mkdirSync(path.dirname(repoCopy), { recursive: true });
    fs.writeFileSync(repoCopy, 'content');

    const journal = loadJournal(repoDir);
    const rec = recordDeletionByArea(repoDir, 'm1', 'workspace', 'gone.txt', journal);
    expect(rec?.repoRemoved).toBe(true);
    expect(fs.existsSync(repoCopy)).toBe(false);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ area: 'workspace', rel: 'gone.txt', machineId: 'm1' });
  });

  it('deduplicates repeated reports of the same path', () => {
    const journal = loadJournal(repoDir);
    recordDeletionByArea(repoDir, 'm1', 'workspace', 'x.txt', journal);
    recordDeletionByArea(repoDir, 'm1', 'workspace', 'x.txt', journal);
    expect(journal).toHaveLength(1);
  });

  it('recordDeletion classifies an absolute local path', () => {
    const journal = loadJournal(repoDir);
    const rec = recordDeletion(repoDir, 'm1', path.join(configDir, 'plugins', 'old.ts'), roots, journal);
    expect(rec?.tombstone.area).toBe('plugins');
    expect(rec?.tombstone.rel).toBe('old.ts');
  });
});

// ============================================================
// applyJournal — offline gate, recreate guard, throttle
// ============================================================

describe('applyJournal', () => {
  function makeState() {
    return { appliedTombstones: [] as string[] };
  }

  it('applies tombstones created after startupTime', () => {
    const local = path.join(workspaceRoot, 'f.txt');
    fs.writeFileSync(local, 'x');
    // mtime older than deletedAt → deletable
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(local, past, past);

    const startup = Date.now() - 30_000;
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'f.txt', deletedAt: Date.now(), machineId: 'm2' },
    ]);

    const state = makeState();
    const res = applyJournal(repoDir, state, roots, 100, startup);
    expect(res.deleted).toEqual(['f.txt']);
    expect(fs.existsSync(local)).toBe(false);
    expect(state.appliedTombstones).toHaveLength(1);
  });

  it('does NOT apply tombstones created before startupTime (offline rule)', () => {
    const local = path.join(workspaceRoot, 'keep.txt');
    fs.writeFileSync(local, 'x');

    const startup = Date.now(); // tombstone is older than startup
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'keep.txt', deletedAt: Date.now() - 60_000, machineId: 'm2' },
    ]);

    const state = makeState();
    const res = applyJournal(repoDir, state, roots, 100, startup);
    expect(res.deleted).toHaveLength(0);
    expect(res.skippedOffline).toBe(1);
    expect(fs.existsSync(local)).toBe(true);
  });

  it('keeps a file the user recreated after the deletion', () => {
    const local = path.join(workspaceRoot, 'reborn.txt');
    const deletedAt = Date.now() - 60_000;
    fs.writeFileSync(local, 'recreated');
    // mtime is now → newer than deletedAt → recreate guard keeps it

    const state = makeState();
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'reborn.txt', deletedAt, machineId: 'm2' },
    ]);
    const res = applyJournal(repoDir, state, roots, 100, Date.now() - 120_000);
    expect(res.deleted).toHaveLength(0);
    expect(fs.existsSync(local)).toBe(true);
    // marker is still set — this machine has processed the tombstone
    expect(state.appliedTombstones).toHaveLength(1);
  });

  it('CR-16: caps a huge batch at maxPerCycle and keeps the rest pending', () => {
    const state = makeState();
    // 11 tombstones with distinct, ordered deletedAt values
    const base = Date.now() - 10_000;
    const entries = Array.from({ length: 11 }, (_, i) => ({
      area: 'workspace' as const,
      rel: `f${i}.txt`,
      deletedAt: base + i * 1000,
      machineId: 'm2',
    }));
    saveJournal(repoDir, entries);
    const res = applyJournal(repoDir, state, roots, 10, base - 1000);
    expect(res.throttled).toBe(true);
    // oldest 10 are applied (files do not exist locally → markers only),
    // the newest one stays pending for the next cycle
    expect(res.deleted).toHaveLength(0);
    expect(res.remaining).toBe(1);
    expect(state.appliedTombstones).toHaveLength(10);
    // second cycle drains the remainder
    const res2 = applyJournal(repoDir, state, roots, 10, base - 1000);
    expect(res2.throttled).toBe(false);
    expect(res2.remaining).toBe(0);
    expect(state.appliedTombstones).toHaveLength(11);
  });

  it('does not re-apply already-applied tombstones', () => {
    const local = path.join(workspaceRoot, 'once.txt');
    fs.writeFileSync(local, 'x');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(local, past, past);

    const entry = { area: 'workspace' as const, rel: 'once.txt', deletedAt: Date.now(), machineId: 'm2' };
    saveJournal(repoDir, [entry]);

    const state = makeState();
    const startup = Date.now() - 30_000;
    applyJournal(repoDir, state, roots, 100, startup);
    // recreate locally, run again — marker prevents re-delete bookkeeping
    fs.writeFileSync(local, 'x2');
    const res2 = applyJournal(repoDir, state, roots, 100, startup);
    expect(res2.deleted).toHaveLength(0);
    expect(res2.pendingCount).toBe(0);
  });
});

// ============================================================
// Manifest
// ============================================================

describe('manifest', () => {
  it('round-trips and returns null when absent', () => {
    expect(loadManifest(repoDir)).toBeNull();
    saveManifest(repoDir, { 'workspace:a.txt': 'abc' });
    const m = loadManifest(repoDir);
    expect(m?.files['workspace:a.txt']).toBe('abc');
  });

  it('scanAreaFiles hashes files and honours excludes', () => {
    fs.writeFileSync(path.join(workspaceRoot, 'a.txt'), 'hello');
    fs.mkdirSync(path.join(workspaceRoot, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, 'node_modules', 'b.txt'), 'x');

    const hashFile = (p: string): string =>
      crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    const files = scanAreaFiles(workspaceRoot, hashFile, (rel) => matchesExclude(rel, ['node_modules/']));
    expect(Object.keys(files)).toEqual(['a.txt']);
  });

  it('manifestKey matches the scanAreaFiles output shape', () => {
    expect(manifestKey('workspace', 'src/a.ts')).toBe('workspace:src/a.ts');
  });

  it('CR-15: scanAreaFiles reports unreadable files via readErrors instead of dropping them', () => {
    fs.writeFileSync(path.join(workspaceRoot, 'good.txt'), 'hello');
    fs.writeFileSync(path.join(workspaceRoot, 'bad.txt'), 'locked');

    const readErrors = new Set<string>();
    const files = scanAreaFiles(
      workspaceRoot,
      (p) => {
        if (p.endsWith('bad.txt')) throw new Error('simulated AV lock / offline placeholder');
        return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      },
      () => false,
      readErrors
    );

    // good file hashed normally; bad file absent from the result BUT reported
    expect(files['good.txt']).toBeDefined();
    expect(files['bad.txt']).toBeUndefined();
    expect(readErrors.has('bad.txt')).toBe(true);
    // without the out-param the old behaviour (silent drop) still holds
    const files2 = scanAreaFiles(workspaceRoot, () => { throw new Error('x'); }, () => false);
    expect(Object.keys(files2)).toHaveLength(0);
  });
});

// ============================================================
// Path mapping / restore target resolution
// ============================================================

describe('path mapping', () => {
  it('repoPathFor maps areas onto repo directories', () => {
    expect(repoPathFor('workspace', 'a.txt')).toBe(path.join('workspace', 'a.txt'));
    expect(repoPathFor('plugins', 'p.ts')).toBe(path.join('configs', 'plugins', 'p.ts'));
    expect(repoPathFor('configs', 'sync.json')).toBe(path.join('configs', 'sync.json'));
    expect(repoPathFor('sessions', 's.json')).toBe(path.join('sessions', 's.json'));
  });

  it('localPathFor maps areas back onto local roots', () => {
    expect(localPathFor('plugins', 'p.ts', roots)).toBe(path.join(configDir, 'plugins', 'p.ts'));
    expect(localPathFor('workspace', 'a.txt', roots)).toBe(path.join(workspaceRoot, 'a.txt'));
    expect(localPathFor('configs', 'sync.json', roots)).toBe(path.join(configDir, 'sync.json'));
  });

  it('resolveRestoreTarget accepts repo-relative and local paths', () => {
    expect(resolveRestoreTarget('workspace/foo.ts', roots)).toEqual({ area: 'workspace', rel: 'foo.ts' });
    expect(resolveRestoreTarget('configs/plugins/p.ts', roots)).toEqual({ area: 'plugins', rel: 'p.ts' });
    expect(resolveRestoreTarget('configs/sync.json', roots)).toEqual({ area: 'configs', rel: 'sync.json' });
    expect(resolveRestoreTarget('sessions/s.json', roots)).toEqual({ area: 'sessions', rel: 's.json' });
    const local = resolveRestoreTarget(path.join(workspaceRoot, 'bar.ts'), roots);
    expect(local).toEqual({ area: 'workspace', rel: 'bar.ts' });
    expect(resolveRestoreTarget('', roots)).toBeNull();
  });
});

// ============================================================
// tombstoneKey stability
// ============================================================

describe('tombstoneKey', () => {
  it('is stable and area/rel/time-specific', () => {
    const a = { area: 'workspace' as const, rel: 'x', deletedAt: 123, machineId: 'm' };
    const b = { area: 'workspace' as const, rel: 'x', deletedAt: 123, machineId: 'other' };
    expect(tombstoneKey(a)).toBe(tombstoneKey(b)); // machineId is not part of identity
    expect(tombstoneKey(a)).not.toBe(tombstoneKey({ ...a, deletedAt: 124 }));
  });
});