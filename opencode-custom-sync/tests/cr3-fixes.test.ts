/**
 * Tests for the CODE-REVIEW-3 fixes (CR-14, CR-16, CR-17, CR-18).
 * Real git on temp local repos — no network. CR-15 is covered in
 * deletions.test.ts (scanAreaFiles readErrors) and CR-16's unit half in
 * deletions.test.ts (applyJournal cap).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { git } from '../src/git.js';
import { ensureRepo, syncEngine } from '../src/sync-engine.js';
import { loadJournal, saveJournal } from '../src/deletions.js';
import type { SyncConfig, PendingDeletion } from '../src/types.js';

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

function baseConfig(repoDir: string, configDir: string, overrides?: Partial<SyncConfig>): SyncConfig {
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
    ...overrides,
  };
}

// ============================================================
// CR-14 — ensureRepo aligns the local branch with repo.branch
// ============================================================

describe('CR-14 — branch alignment in ensureRepo', () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = mktemp('cr14-repo');
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('renames a divergent branch (init.defaultBranch != repo.branch), keeping commits', () => {
    // Simulate a machine whose git default branch differs from the config
    gitOrThrow(repoDir, ['-c', 'init.defaultBranch=zzz-default', 'init']);
    gitOrThrow(repoDir, ['config', 'user.name', 'T']);
    gitOrThrow(repoDir, ['config', 'user.email', 't@t']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'x');
    gitOrThrow(repoDir, ['add', '-A']);
    gitOrThrow(repoDir, ['commit', '-qm', 'one']);
    const head = gitOrThrow(repoDir, ['rev-parse', 'HEAD']).trim();

    const missingRemote = path.join(repoDir, 'missing.git').replace(/\\/g, '/');
    ensureRepo(repoDir, missingRemote, '', 'main');

    expect(gitOrThrow(repoDir, ['branch', '--show-current']).trim()).toBe('main');
    expect(gitOrThrow(repoDir, ['rev-parse', 'HEAD']).trim()).toBe(head); // no history loss
  });

  it('aligns an unborn branch (no commits yet)', () => {
    gitOrThrow(repoDir, ['-c', 'init.defaultBranch=zzz-unborn', 'init']);
    const missingRemote = path.join(repoDir, 'missing.git').replace(/\\/g, '/');
    ensureRepo(repoDir, missingRemote, '', 'main');
    expect(gitOrThrow(repoDir, ['branch', '--show-current']).trim()).toBe('main');
  });

  it('does nothing when the branch already matches', () => {
    gitOrThrow(repoDir, ['-c', 'init.defaultBranch=main', 'init']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'x');
    gitOrThrow(repoDir, ['add', '-A']);
    gitOrThrow(repoDir, ['config', 'user.name', 'T']);
    gitOrThrow(repoDir, ['config', 'user.email', 't@t']);
    gitOrThrow(repoDir, ['commit', '-qm', 'one']);
    const missingRemote = path.join(repoDir, 'missing.git').replace(/\\/g, '/');
    ensureRepo(repoDir, missingRemote, '', 'main');
    expect(gitOrThrow(repoDir, ['branch', '--show-current']).trim()).toBe('main');
  });

  it('backward compatible: no branch argument → no alignment', () => {
    gitOrThrow(repoDir, ['-c', 'init.defaultBranch=zzz-keep', 'init']);
    const missingRemote = path.join(repoDir, 'missing.git').replace(/\\/g, '/');
    ensureRepo(repoDir, missingRemote, '');
    expect(gitOrThrow(repoDir, ['branch', '--show-current']).trim()).toBe('zzz-keep');
  });
});

// ============================================================
// CR-16 (engine level) — capped batch drains over cycles
// ============================================================

describe('CR-16 — syncEngine drains a capped deletion batch over cycles', () => {
  let repoDir: string;
  let configDir: string;
  let workspaceRoot: string;

  beforeEach(() => {
    repoDir = mktemp('cr16-repo');
    configDir = mktemp('cr16-cfg');
    workspaceRoot = mktemp('cr16-ws');
    gitOrThrow(repoDir, ['init']);
  });

  afterEach(() => {
    for (const d of [repoDir, configDir, workspaceRoot]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('applies maxPerCycle per cycle instead of deadlocking', async () => {
    const config = baseConfig(repoDir, configDir, {
      deletions: { enabled: true, maxPerCycle: 2 },
    });

    // 5 tombstones (all after PROCESS_START), files exist locally with old mtime
    const now = Date.now();
    saveJournal(repoDir, Array.from({ length: 5 }, (_, i) => ({
      area: 'workspace' as const,
      rel: `f${i}.txt`,
      deletedAt: now,
      machineId: 'm2',
    })));
    const past = new Date(now - 60_000);
    for (let i = 0; i < 5; i++) {
      const p = path.join(workspaceRoot, `f${i}.txt`);
      fs.writeFileSync(p, 'x');
      fs.utimesSync(p, past, past);
    }

    // Run in push mode (skipPull=true): the runtime/watcher path. This avoids
    // the full-mode manifest-diff (which would re-record + refresh these
    // tombstones) and repo→local (which could resurrect them) — both irrelevant
    // to what CR-16 is about: draining a capped batch across cycles.
    const run = () => syncEngine(repoDir, config, repoDir, configDir, workspaceRoot, true);

    // Cycle 1: applies the 2 oldest, caps, reports throttled + remaining
    const r1 = await run();
    expect(r1.deletionsThrottled).toBe(true);
    expect(fs.existsSync(path.join(workspaceRoot, 'f0.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspaceRoot, 'f1.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspaceRoot, 'f2.txt'))).toBe(true);
    expect(fs.existsSync(path.join(workspaceRoot, 'f4.txt'))).toBe(true);

    // Cycle 2: drains 2 more — the old behaviour applied NOTHING here
    const r2 = await run();
    expect(r2.deletionsThrottled).toBe(true);
    expect(fs.existsSync(path.join(workspaceRoot, 'f2.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspaceRoot, 'f3.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspaceRoot, 'f4.txt'))).toBe(true);

    // Cycle 3: the last one — no throttle (field stays undefined when unset)
    const r3 = await run();
    expect(r3.deletionsThrottled).not.toBe(true);
    expect(fs.existsSync(path.join(workspaceRoot, 'f4.txt'))).toBe(false);
    // journal keeps all 5 tombstones until pruned
    expect(loadJournal(repoDir)).toHaveLength(5);
  });
});

// ============================================================
// CR-17 — phantom deletions are not recorded
// ============================================================

describe('CR-17 — watcher phantom-deletion guard', () => {
  let repoDir: string;
  let configDir: string;
  let workspaceRoot: string;

  beforeEach(() => {
    repoDir = mktemp('cr17-repo');
    configDir = mktemp('cr17-cfg');
    workspaceRoot = mktemp('cr17-ws');
    gitOrThrow(repoDir, ['init']);
  });

  afterEach(() => {
    for (const d of [repoDir, configDir, workspaceRoot]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('records a KNOWN deletion but skips a file never synced here', async () => {
    const config = baseConfig(repoDir, configDir);

    // known.txt exists during cycle 1 → enters the manifest baseline
    const known = path.join(workspaceRoot, 'known.txt');
    fs.writeFileSync(known, 'content');
    await syncEngine(repoDir, config, repoDir, configDir, workspaceRoot);

    // User deletes known.txt; a phantom (created+deleted within one debounce
    // window) also arrives in the queue. Run in push mode so ONLY source 2
    // (watcher queue) records deletions — the manifest diff is full-mode only.
    fs.rmSync(known);
    const pending: PendingDeletion[] = [
      { path: known, at: Date.now() },
      { path: path.join(workspaceRoot, 'phantom.txt'), at: Date.now() },
    ];
    await syncEngine(repoDir, config, repoDir, configDir, workspaceRoot, true, pending);

    const journal = loadJournal(repoDir);
    expect(journal).toHaveLength(1);
    expect(journal[0].rel).toBe('known.txt');
    expect(journal.some((e) => e.rel === 'phantom.txt')).toBe(false);
  });
});

// ============================================================
// CR-18 — abandoned rebase is aborted before the cycle continues
// ============================================================

describe('CR-18 — abandoned rebase recovery', () => {
  let base: string;
  let remote: string;
  let machine: string;
  let configDir: string;
  let workspaceRoot: string;

  beforeEach(() => {
    base = mktemp('cr18');
    remote = path.join(base, 'remote.git');
    machine = path.join(base, 'machine');
    configDir = path.join(base, 'cfg');
    workspaceRoot = path.join(base, 'ws');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });

    // bare remote pinned to branch "main" regardless of init.defaultBranch
    gitOrThrow(base, ['init', '--bare', '-q', 'remote.git']);
    gitOrThrow(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    // seed: one commit on main
    const seed = path.join(base, 'seed');
    gitOrThrow(base, ['clone', '-q', remote.replace(/\\/g, '/'), seed]);
    gitOrThrow(seed, ['config', 'user.name', 'S']);
    gitOrThrow(seed, ['config', 'user.email', 's@s']);
    fs.writeFileSync(path.join(seed, 'a.txt'), 'remote version');
    gitOrThrow(seed, ['add', '-A']);
    gitOrThrow(seed, ['commit', '-qm', 'remote']);
    gitOrThrow(seed, ['branch', '-M', 'main']);
    gitOrThrow(seed, ['push', '-q', 'origin', 'main']);

    // machine clone: diverging local commit, then a REAL abandoned rebase
    gitOrThrow(base, ['clone', '-q', remote.replace(/\\/g, '/'), machine]);
    gitOrThrow(machine, ['config', 'user.name', 'M']);
    gitOrThrow(machine, ['config', 'user.email', 'm@m']);
    fs.writeFileSync(path.join(machine, 'a.txt'), 'local version');
    gitOrThrow(machine, ['add', '-A']);
    gitOrThrow(machine, ['commit', '-qm', 'local']);
    // remote advances with ANOTHER commit → the machine's rebase has to replay
    // across it → real conflict (a linear fast-forward would not conflict)
    fs.writeFileSync(path.join(seed, 'a.txt'), 'remote version 2');
    gitOrThrow(seed, ['commit', '-qam', 'remote 2']);
    gitOrThrow(seed, ['push', '-q', 'origin', 'main']);
    // pull --rebase → conflict → rebase stops mid-way; we "crash" (leave it)
    const pull = git(machine, ['pull', '--rebase', 'origin', 'main']);
    expect(pull.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(machine, '.git', 'rebase-merge'))).toBe(true);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('aborts the abandoned rebase and does not continue on a mid-rebase tree', async () => {
    const config = baseConfig(machine, configDir);
    config.repo = { url: remote.replace(/\\/g, '/'), branch: 'main' };
    config.autoPull = true; // the cycle must attempt the pull that conflicts

    const result = await syncEngine(machine, config, machine, configDir, workspaceRoot);

    // The rebase state is gone (aborted by step -0.5, then by the conflict path)
    expect(fs.existsSync(path.join(machine, '.git', 'rebase-merge'))).toBe(false);
    // The real conflict is reported — the cycle did NOT silently continue
    expect(result.success).toBe(false);
    expect(result.errors.some((e) => e.toLowerCase().includes('conflict'))).toBe(true);
    // Working tree restored to the pre-rebase local commit (abort worked)
    expect(fs.readFileSync(path.join(machine, 'a.txt'), 'utf8')).toBe('local version');
  });
});