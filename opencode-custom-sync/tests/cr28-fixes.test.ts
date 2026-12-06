/**
 * CR-28 — config sync must never clobber the established config.
 *
 * Production incident (two-machine setup): a new machine with a fresh OpenCode
 * install pushed its 50-line default opencode.json over the main machine's
 * 534-line established config ("first sighting → local wins" in the CONFIG_FILES
 * three-way merge), and its sync.json workspaceRoot edit was on its way to being
 * pulled down by the main machine — which would have silently disabled the main
 * machine's workspace track after the next restart.
 *
 * Fixes under test (src/sync-engine.ts, CONFIG_FILES loop):
 *  - CR-28a: first sighting on a machine (no lastKnown hash) with an existing
 *     repo copy → the REPO version wins (local adopts it). Only a machine that
 *     KNOWS its local copy (lastKnown set) may push over the repo. A machine
 *     with no repo copy still publishes its local file (bootstrap direction).
 *  - CR-28b: sync.json is machine-local after bootstrap — it never travels once
 *     both sides exist (it carries per-machine workspaceRoot). Bootstrap
 *     (repo→local when local is missing) and first publish (repo has no copy
 *     yet) still apply.
 *
 * No network: nonexistent remote + autoPull/autoPush disabled; push-mode and
 * full-mode cycles run against a temp git repo only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { syncEngine } from '../src/sync-engine.js';
import { git } from '../src/git.js';
import { loadSyncState, saveSyncState } from '../src/state.js';
import type { SyncConfig } from '../src/types.js';

function mktemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-'));
}

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

let base: string;
let repoDir: string;
let configDir: string;
let workspaceRoot: string;

beforeEach(() => {
  base = mktemp('cr28-test');
  repoDir = path.join(base, 'repo');
  configDir = path.join(base, 'config');
  workspaceRoot = path.join(base, 'work');
  for (const d of [repoDir, configDir, workspaceRoot]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.mkdirSync(path.join(repoDir, 'configs'), { recursive: true });
  git(repoDir, ['init']);
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function baseConfig(): SyncConfig {
  return {
    repo: { url: path.join(repoDir, 'no-such-remote.git').replace(/\\/g, '/'), branch: 'main' },
    auth: { method: 'token', token: '' },
    encryption: { method: 'aes-256-gcm' },
    tracks: {
      configs: true,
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
// CR-28a — first sighting adopts the repo config, never clobbers it
// ============================================================

describe('CR-28a — first sighting: repo wins over a fresh-install default', () => {
  it('repo copy exists + fresh local default → local adopts the repo version', async () => {
    const established = '{"established":"main machine config"}';
    fs.writeFileSync(path.join(repoDir, 'configs', 'opencode.json'), established);
    // What OpenCode created on first run on the NEW machine
    fs.writeFileSync(path.join(configDir, 'opencode.json'), '{"default":"fresh install"}');

    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, true);

    expect(res.success).toBe(true);
    // local adopted the established config...
    expect(fs.readFileSync(path.join(configDir, 'opencode.json'), 'utf8')).toBe(established);
    // ...and the repo copy is untouched (no clobber)
    expect(fs.readFileSync(path.join(repoDir, 'configs', 'opencode.json'), 'utf8')).toBe(established);
  });

  it('no repo copy yet → local is published (first machine still bootstraps the repo)', async () => {
    const first = '{"first":"machine"}';
    fs.writeFileSync(path.join(configDir, 'opencode.json'), first);

    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, true);

    expect(res.success).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'configs', 'opencode.json'), 'utf8')).toBe(first);
  });

  it('known local edit (state present) still wins over the repo', async () => {
    // Realistic state: the repo holds what THIS machine pushed last cycle,
    // and state knows that same content.
    const oldLocal = '{"v":"old-local"}';
    fs.writeFileSync(path.join(repoDir, 'configs', 'opencode.json'), oldLocal);
    fs.writeFileSync(path.join(configDir, 'opencode.json'), oldLocal);
    const st = loadSyncState(repoDir, configDir);
    st.hashes['configs/opencode.json'] = sha(oldLocal);
    saveSyncState(repoDir, st);
    // User edited it
    const newLocal = '{"v":"new-local"}';
    fs.writeFileSync(path.join(configDir, 'opencode.json'), newLocal);

    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, true);

    expect(res.success).toBe(true);
    // The known edit is pushed — repo and local both hold the new version
    expect(fs.readFileSync(path.join(repoDir, 'configs', 'opencode.json'), 'utf8')).toBe(newLocal);
    expect(fs.readFileSync(path.join(configDir, 'opencode.json'), 'utf8')).toBe(newLocal);
  });
});

// ============================================================
// CR-28b — sync.json is machine-local after bootstrap
// ============================================================

describe('CR-28b — sync.json never travels once both sides exist', () => {
  it('both sides exist → neither side is overwritten (workspaceRoot stays per-machine)', async () => {
    const repoVersion = '{"workspaceRoot":"C:\\\\machineB"}';
    const localVersion = '{"workspaceRoot":"C:\\\\machineA"}';
    fs.writeFileSync(path.join(repoDir, 'configs', 'sync.json'), repoVersion);
    fs.writeFileSync(path.join(configDir, 'sync.json'), localVersion);
    // This machine KNOWS its local copy — the old three-way code would have
    // pulled the foreign repo version down over it here.
    const st = loadSyncState(repoDir, configDir);
    st.hashes['configs/sync.json'] = sha(localVersion);
    saveSyncState(repoDir, st);

    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, true);

    expect(res.success).toBe(true);
    expect(fs.readFileSync(path.join(configDir, 'sync.json'), 'utf8')).toBe(localVersion);
    expect(fs.readFileSync(path.join(repoDir, 'configs', 'sync.json'), 'utf8')).toBe(repoVersion);
  });

  it('local missing + repo copy exists (full mode) → bootstrapped from repo', async () => {
    const bootstrap = '{"repo":{"url":"x"},"tracks":{"configs":true}}';
    fs.writeFileSync(path.join(repoDir, 'configs', 'sync.json'), bootstrap);

    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, false);

    expect(res.success).toBe(true);
    expect(fs.readFileSync(path.join(configDir, 'sync.json'), 'utf8')).toBe(bootstrap);
  });

  it('repo has no sync.json yet → local is published once as bootstrap template', async () => {
    const localVersion = '{"workspaceRoot":"C:\\\\machineA"}';
    fs.writeFileSync(path.join(configDir, 'sync.json'), localVersion);

    const res = await syncEngine(repoDir, baseConfig(), repoDir, configDir, workspaceRoot, true);

    expect(res.success).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'configs', 'sync.json'), 'utf8')).toBe(localVersion);
  });
});
