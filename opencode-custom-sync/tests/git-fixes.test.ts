/**
 * Tests for the CODE-REVIEW-2 fixes (CR-1…CR-7, CR-10, CR-12).
 * Uses real git on temp local repos — no network, no bare-machine assumptions.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { git } from '../src/git.js';
import { ensureRepo, syncEngine } from '../src/sync-engine.js';
import { ensureStateDir, getSyncStatus } from '../src/state.js';
import {
  recordDeletionByArea,
  applyJournal,
  loadJournal,
  saveJournal,
  findLastCommitWithFile,
  restoreFile,
  scanAreaFiles,
  resolveTombstoneConflict,
  type Tombstone,
  type SyncRoots,
} from '../src/deletions.js';
import { matchesExclude } from '../src/file-sync.js';
import type { SyncConfig } from '../src/types.js';

function mktemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-'));
}

function gitOrThrow(cwd: string, args: string[]): string {
  const res = git(cwd, args);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${res.exitCode}): ${res.stderr}`);
  }
  return res.stdout;
}

function initRepo(dir: string): void {
  gitOrThrow(dir, ['init']);
  gitOrThrow(dir, ['config', 'user.name', 'Test']);
  gitOrThrow(dir, ['config', 'user.email', 'test@test.local']);
}

function commitAll(dir: string, msg: string): void {
  gitOrThrow(dir, ['add', '-A']);
  gitOrThrow(dir, ['commit', '-qm', msg]);
}

function baseConfig(repoDir: string, configDir: string, sessionsDir: string, workspaceRoot: string): SyncConfig {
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

// ============================================================
// CR-1 / CR-2 — ensureRepo must initialize over a fake .git
// ============================================================

describe('CR-1/CR-2 — ensureRepo over a pre-existing fake .git', () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = mktemp('sync-cr1');
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('initializes the repo and applies identity even when .git/opencode-sync exists', () => {
    // Reproduce the production order: loadSyncState's ensureStateDir runs
    // BEFORE ensureRepo and creates .git/opencode-sync — a FAKE .git dir.
    ensureStateDir(repoDir);
    expect(fs.existsSync(path.join(repoDir, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, '.git', 'HEAD'))).toBe(false);

    // Local nonexistent path → `git fetch` fails fast (no DNS/network involved)
    const missingRemote = path.join(repoDir, 'missing-remote.git').replace(/\\/g, '/');
    ensureRepo(repoDir, missingRemote, '');

    // Now it is a REAL git repository:
    expect(git(repoDir, ['rev-parse', '--git-dir']).exitCode).toBe(0);
    const name = git(repoDir, ['config', 'user.name']);
    expect(name.exitCode).toBe(0);
    expect(name.stdout).toBe('OpenCode Sync');

    // And committing works (identity applied — CR-2):
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'x');
    commitAll(repoDir, 'test');
    expect(git(repoDir, ['rev-parse', 'HEAD']).exitCode).toBe(0);
  });

  it('is idempotent on an already-initialized repo', () => {
    initRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'x');
    commitAll(repoDir, 'one');
    const head1 = gitOrThrow(repoDir, ['rev-parse', 'HEAD']).trim();
    const missingRemote = path.join(repoDir, 'missing-remote.git').replace(/\\/g, '/');
    ensureRepo(repoDir, missingRemote, '');
    const head2 = gitOrThrow(repoDir, ['rev-parse', 'HEAD']).trim();
    expect(head2).toBe(head1); // no re-init, no history loss
  });
});

// ============================================================
// CR-3 / CR-11 — restore from git history
// ============================================================

describe('CR-3/CR-11 — sync_restore finds the commit that still had the file', () => {
  let repoDir: string;
  let workspaceRoot: string;
  let configDir: string;
  let roots: SyncRoots;

  beforeEach(() => {
    repoDir = mktemp('sync-cr3-repo');
    workspaceRoot = mktemp('sync-cr3-ws');
    configDir = mktemp('sync-cr3-cfg');
    roots = { configDir, workspaceRoot };
    initRepo(repoDir);
    // Simulate the tombstone flow: add → modify → delete (committed)
    fs.mkdirSync(path.join(repoDir, 'workspace'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'workspace', 'foo.ts'), 'v1\n');
    commitAll(repoDir, 'add foo.ts');
    fs.writeFileSync(path.join(repoDir, 'workspace', 'foo.ts'), 'v2\n');
    commitAll(repoDir, 'modify foo.ts');
    fs.unlinkSync(path.join(repoDir, 'workspace', 'foo.ts'));
    commitAll(repoDir, 'delete foo.ts (tombstone)');
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('returns the newest commit whose tree still contains the file', () => {
    const commit = findLastCommitWithFile(repoDir, 'workspace/foo.ts', git);
    expect(commit).not.toBeNull();
    const show = gitOrThrow(repoDir, ['show', commit as string]);
    // The returned commit must contain v2 (last version before deletion)
    expect(show).toContain('v2');
    // …and NOT be the deletion commit (that tree has no foo.ts)
    const ls = git(repoDir, ['cat-file', '-e', (commit as string) + ':workspace/foo.ts']);
    expect(ls.exitCode).toBe(0);
  });

  it('returns null when the path has no git history at all', () => {
    expect(findLastCommitWithFile(repoDir, 'workspace/never-existed.ts', git)).toBeNull();
  });

  it('restoreFile brings the file back locally and drops the tombstone', () => {
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'foo.ts', deletedAt: Date.now(), machineId: 'm1' },
    ]);
    const out = restoreFile(repoDir, 'workspace/foo.ts', roots, git);
    expect(out.ok).toBe(true);
    expect(fs.readFileSync(path.join(workspaceRoot, 'foo.ts'), 'utf8').trim()).toBe('v2');
    expect(loadJournal(repoDir)).toHaveLength(0);
  });

  it('restoreFile accepts a local path too', () => {
    const out = restoreFile(repoDir, path.join(workspaceRoot, 'foo.ts'), roots, git);
    expect(out.ok).toBe(true);
    expect(fs.existsSync(path.join(workspaceRoot, 'foo.ts'))).toBe(true);
  });

  it('CR-11: drops the tombstone even when the file already exists locally', () => {
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'foo.ts', deletedAt: Date.now(), machineId: 'm1' },
    ]);
    // User recreated the file before running restore
    fs.writeFileSync(path.join(workspaceRoot, 'foo.ts'), 'recreated');
    const out = restoreFile(repoDir, 'workspace/foo.ts', roots, git);
    expect(out.ok).toBe(true);
    expect(loadJournal(repoDir)).toHaveLength(0); // tombstone gone
    expect(fs.readFileSync(path.join(workspaceRoot, 'foo.ts'), 'utf8')).toBe('recreated');
  });
});

// ============================================================
// CR-4 — hasUnpushed counts only commits AHEAD of upstream
// ============================================================

describe('CR-4 — getSyncStatus.hasUnpushed', () => {
  let remoteDir: string;
  let cloneDir: string;
  let configDir: string;

  beforeEach(() => {
    remoteDir = mktemp('sync-cr4-remote');
    cloneDir = mktemp('sync-cr4-clone');
    configDir = mktemp('sync-cr4-cfg');
    gitOrThrow(remoteDir, ['init', '--bare']);
    gitOrThrow(cloneDir, ['clone', remoteDir, '.']);
    gitOrThrow(cloneDir, ['config', 'user.name', 'Test']);
    gitOrThrow(cloneDir, ['config', 'user.email', 'test@test.local']);
  });

  afterEach(() => {
    fs.rmSync(remoteDir, { recursive: true, force: true });
    fs.rmSync(cloneDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('is false after push and true after a new local commit', () => {
    fs.writeFileSync(path.join(cloneDir, 'a.txt'), 'a');
    commitAll(cloneDir, 'one');
    gitOrThrow(cloneDir, ['push', '-u', 'origin', 'HEAD']);

    const after = getSyncStatus(cloneDir, configDir);
    expect(after.hasUnpushed).toBe(false);

    fs.writeFileSync(path.join(cloneDir, 'b.txt'), 'b');
    commitAll(cloneDir, 'two');
    const ahead = getSyncStatus(cloneDir, configDir);
    expect(ahead.hasUnpushed).toBe(true);

    gitOrThrow(cloneDir, ['push']);
    expect(getSyncStatus(cloneDir, configDir).hasUnpushed).toBe(false);
  });

  it('is false when there is no upstream (nothing tracked anywhere)', () => {
    fs.writeFileSync(path.join(cloneDir, 'a.txt'), 'a');
    commitAll(cloneDir, 'one');
    // no push → no upstream → must NOT report "unpushed" (bug 6 fix kept)
    expect(getSyncStatus(cloneDir, configDir).hasUnpushed).toBe(false);
  });
});

// ============================================================
// CR-5 / CR-12 — event time wins; recreation cancels deletion
// ============================================================

describe('CR-5 — deletedAt is the event time; recreate guard protects', () => {
  let repoDir: string;
  let workspaceRoot: string;
  let roots: SyncRoots;

  beforeEach(() => {
    repoDir = mktemp('sync-cr5-repo');
    workspaceRoot = mktemp('sync-cr5-ws');
    roots = { configDir: repoDir, workspaceRoot };
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it('recordDeletionByArea stores the provided event time', () => {
    const entries: Tombstone[] = [];
    recordDeletionByArea(repoDir, 'm1', 'workspace', 'a.txt', entries, 12345);
    expect(entries).toHaveLength(1);
    expect(entries[0].deletedAt).toBe(12345);
  });

  it('re-recording the same path refreshes deletedAt/machineId (no duplicate)', () => {
    const entries: Tombstone[] = [
      { area: 'workspace', rel: 'a.txt', deletedAt: 100, machineId: 'old' },
    ];
    recordDeletionByArea(repoDir, 'm2', 'workspace', 'a.txt', entries, 200);
    expect(entries).toHaveLength(1);
    expect(entries[0].deletedAt).toBe(200);
    expect(entries[0].machineId).toBe('m2');
  });

  it('applyJournal keeps a file recreated AFTER the deletion (mtime > deletedAt)', () => {
    fs.writeFileSync(path.join(workspaceRoot, 'a.txt'), 'recreated'); // mtime = now
    saveJournal(repoDir, [
      { area: 'workspace', rel: 'a.txt', deletedAt: 1, machineId: 'm1' }, // ancient deletion
    ]);
    const state: { appliedTombstones: string[] } = { appliedTombstones: [] };
    const res = applyJournal(repoDir, state, roots, 100, 0);
    expect(res.deleted).toHaveLength(0);
    expect(fs.existsSync(path.join(workspaceRoot, 'a.txt'))).toBe(true);
  });

  it('applyJournal deletes a file older than the tombstone', () => {
    fs.writeFileSync(path.join(workspaceRoot, 'a.txt'), 'old');
    saveJournal(repoDir, [
      // deletedAt in the future ⇒ mtime(now) < deletedAt ⇒ delete
      { area: 'workspace', rel: 'a.txt', deletedAt: Date.now() + 60_000, machineId: 'm1' },
    ]);
    const state: { appliedTombstones: string[] } = { appliedTombstones: [] };
    const res = applyJournal(repoDir, state, roots, 100, 0);
    expect(res.deleted).toContain('a.txt');
    expect(fs.existsSync(path.join(workspaceRoot, 'a.txt'))).toBe(false);
  });
});

// ============================================================
// CR-12 (user requirement) — engine cancels deletions when the
// file exists again at record time; records event time otherwise
// ============================================================

describe('CR-12 — record-time existence check in syncEngine', () => {
  let repoDir: string;
  let workspaceRoot: string;
  let configDir: string;
  let sessionsDir: string;

  beforeEach(() => {
    repoDir = mktemp('sync-cr12-repo');
    workspaceRoot = mktemp('sync-cr12-ws');
    configDir = mktemp('sync-cr12-cfg');
    sessionsDir = mktemp('sync-cr12-sess');
    initRepo(repoDir);
  });

  afterEach(() => {
    for (const d of [repoDir, workspaceRoot, configDir, sessionsDir]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('CANCELS a queued deletion when the file exists again (recreated/modified)', async () => {
    const f = path.join(workspaceRoot, 'a.txt');
    fs.writeFileSync(f, 'recreated content');

    const queue = [{ path: f, at: Date.now() - 60_000 }]; // "deleted" a minute ago…
    const res = await syncEngine(repoDir, baseConfig(repoDir, configDir, sessionsDir, workspaceRoot),
      configDir, configDir, workspaceRoot, true, queue);

    expect(res.success).toBe(true);
    expect(loadJournal(repoDir)).toHaveLength(0); // …but the file is back → NO tombstone
    expect(queue).toHaveLength(0);                // queue drained
  });

  it('records a tombstone with the EVENT time when the file is really gone', async () => {
    const f = path.join(workspaceRoot, 'a.txt');
    fs.writeFileSync(f, 'x');

    // CR-17 (CODE-REVIEW-3): a deletion is only recorded for a file this
    // machine KNOWS (manifest/repo/journal). Run one full cycle with the file
    // present so it enters the manifest baseline, THEN delete it.
    const cfg = baseConfig(repoDir, configDir, sessionsDir, workspaceRoot);
    await syncEngine(repoDir, cfg, configDir, configDir, workspaceRoot);

    fs.unlinkSync(f); // really deleted

    const eventAt = Date.now() - 30_000;
    const queue = [{ path: f, at: eventAt }];
    const res = await syncEngine(repoDir, cfg, configDir, configDir, workspaceRoot, true, queue);

    expect(res.success).toBe(true);
    const journal = loadJournal(repoDir);
    expect(journal).toHaveLength(1);
    expect(journal[0].rel).toBe('a.txt');
    expect(journal[0].deletedAt).toBe(eventAt); // event time, not sync time
    expect(queue).toHaveLength(0);
  });
});

// ============================================================
// CR-6 — scanAreaFiles excludes nested excluded directories
// ============================================================

describe('CR-6 — scanAreaFiles basename directory exclusion', () => {
  let root: string;

  beforeEach(() => {
    root = mktemp('sync-cr6');
    fs.writeFileSync(path.join(root, 'keep.txt'), 'k');
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), 'x');
    fs.mkdirSync(path.join(root, 'src', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'node_modules', 'y.js'), 'y');
    fs.writeFileSync(path.join(root, 'src', 'keep2.txt'), 'k2');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('skips node_modules at ANY depth', () => {
    const files = scanAreaFiles(root, () => 'h', (rel) => matchesExclude(rel, ['node_modules/', '*.log']));
    expect(Object.keys(files).sort()).toEqual(['keep.txt', 'src/keep2.txt']);
  });
});

// ============================================================
// CR-7 — resolveTombstoneConflict unions both journal sides
// ============================================================

describe('CR-7 — tombstones.json rebase conflict auto-resolve', () => {
  let remoteDir: string;
  let dirA: string;
  let dirB: string;

  beforeEach(() => {
    remoteDir = mktemp('sync-cr7-remote');
    dirA = mktemp('sync-cr7-a');
    dirB = mktemp('sync-cr7-b');
    gitOrThrow(remoteDir, ['init', '--bare']);
    gitOrThrow(dirA, ['clone', remoteDir, '.']);
    gitOrThrow(dirA, ['config', 'user.name', 'Test']);
    gitOrThrow(dirA, ['config', 'user.email', 'test@test.local']);
    // Common base: empty journal committed by A and pushed
    writeJournal(dirA, []);
    commitAll(dirA, 'base journal');
    gitOrThrow(dirA, ['push', '-u', 'origin', 'HEAD']);
    gitOrThrow(dirB, ['clone', remoteDir, '.']);
    gitOrThrow(dirB, ['config', 'user.name', 'Test']);
    gitOrThrow(dirB, ['config', 'user.email', 'test@test.local']);
  });

  afterEach(() => {
    for (const d of [remoteDir, dirA, dirB]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function writeJournal(dir: string, entries: Tombstone[]): void {
    fs.writeFileSync(path.join(dir, 'tombstones.json'), JSON.stringify({ version: 1, entries }, null, 2));
  }

  function branchOf(dir: string): string {
    return gitOrThrow(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  }

  it('auto-resolves a tombstones-only conflict and keeps both sides', () => {
    const branch = branchOf(dirA);
    // A records a deletion locally (unpushed)
    writeJournal(dirA, [{ area: 'workspace', rel: 'from-a.txt', deletedAt: Date.now() - 5000, machineId: 'A' }]);
    commitAll(dirA, 'A: tombstone');
    // B records a different deletion and pushes
    writeJournal(dirB, [{ area: 'workspace', rel: 'from-b.txt', deletedAt: Date.now() - 3000, machineId: 'B' }]);
    commitAll(dirB, 'B: tombstone');
    gitOrThrow(dirB, ['push']);

    // A pulls → conflict on tombstones.json
    // (git 2.47+ prints "CONFLICT (content): ..." on STDOUT — CR-13)
    const pull = git(dirA, ['pull', '--rebase', 'origin', branch]);
    expect(pull.exitCode).not.toBe(0);
    expect(pull.stdout + pull.stderr).toContain('CONFLICT');

    // Auto-resolve
    const ok = resolveTombstoneConflict(dirA, git);
    expect(ok).toBe(true);

    // Rebase completed and both entries survived
    const journal = loadJournal(dirA);
    const rels = journal.map((e) => e.rel).sort();
    expect(rels).toEqual(['from-a.txt', 'from-b.txt']);

    // And A can push now (history is linear again)
    gitOrThrow(dirA, ['push']);
    const bJournal = JSON.parse(
      fs.readFileSync(path.join(dirB, 'tombstones.json'), 'utf8')
    );
    // (B still has its local version; the check below pulls to verify the union)
    gitOrThrow(dirB, ['pull', '--rebase']);
    const bFinal = loadJournal(dirB);
    expect(bFinal.map((e) => e.rel).sort()).toEqual(['from-a.txt', 'from-b.txt']);
    expect(bJournal).toBeTruthy();
  });

  it('refuses (and aborts) when another file conflicts too', () => {
    const branch = branchOf(dirA);
    writeJournal(dirA, [{ area: 'workspace', rel: 'from-a.txt', deletedAt: Date.now() - 5000, machineId: 'A' }]);
    fs.writeFileSync(path.join(dirA, 'other.txt'), 'A');
    commitAll(dirA, 'A: journal + other');

    writeJournal(dirB, [{ area: 'workspace', rel: 'from-b.txt', deletedAt: Date.now() - 3000, machineId: 'B' }]);
    fs.writeFileSync(path.join(dirB, 'other.txt'), 'B');
    commitAll(dirB, 'B: journal + other');
    gitOrThrow(dirB, ['push']);

    const pull = git(dirA, ['pull', '--rebase', 'origin', branch]);
    expect(pull.exitCode).not.toBe(0);

    const ok = resolveTombstoneConflict(dirA, git);
    expect(ok).toBe(false);
    // Rebase was aborted — repo is back to a clean state
    const status = git(dirA, ['status', '--porcelain']);
    expect(status.stdout).toBe('');
    expect(fs.existsSync(path.join(dirA, '.git', 'rebase-merge'))).toBe(false);
    expect(fs.existsSync(path.join(dirA, '.git', 'rebase-apply'))).toBe(false);
  });
});